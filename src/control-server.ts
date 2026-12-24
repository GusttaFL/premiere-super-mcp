import { timingSafeEqual } from "node:crypto";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import type { BridgeOptions } from "premiere-pro-mcp/dist/bridge/file-bridge.js";
import type { UxpWebSocketBridge } from "premiere-pro-mcp/dist/bridge/uxp-websocket-bridge.js";
import { listClientProfiles } from "./client-profiles.js";
import { probePremiereCapabilities } from "./premiere-helpers.js";
import { LocalWorkerQueueManager } from "./queue-manager.js";
import {
  ensureWorkspacePaths,
  HardwareProfileName,
  loadOrCreateBridgeConfig,
  sanitizeProfileId,
  updateBridgeConfig,
} from "./workspace.js";

const LOOPBACK = "127.0.0.1";

function isValidLoopbackHost(req: IncomingMessage, expectedPort: number): boolean {
  const host = req.headers.host;
  if (typeof host !== "string" || !host) return false;
  const normalized = host.trim().toLowerCase();
  return normalized === `127.0.0.1:${expectedPort}` || normalized === `localhost:${expectedPort}`;
}

function isNonBrowserRequest(req: IncomingMessage): boolean {
  // Block any web page / sandboxed iframe request carrying browser Origin or Sec-Fetch-* metadata.
  // The CEP panel talks over Node's http module (no Origin, no Sec-Fetch-* headers).
  const origin = req.headers.origin;
  if (origin !== undefined) {
    return false;
  }
  const secFetchSite = req.headers["sec-fetch-site"];
  if (secFetchSite !== undefined && secFetchSite !== "none") {
    return false;
  }
  return true;
}

function verifyControlToken(provided: string | string[] | undefined, expected: string): boolean {
  if (typeof provided !== "string" || !expected) return false;
  const a = Buffer.from(provided.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function rejectEarly(req: IncomingMessage, res: ServerResponse, status: number, errorMsg: string): void {
  req.resume();
  writeJson(res, status, { ok: false, error: errorMsg });
}

class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(message = "Payload exceeds 64 KiB limit") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown, closeConnection = false): void {
  if (res.headersSent) return;
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (closeConnection || status === 413) {
    headers["Connection"] = "close";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function parseErrorStatus(err: unknown): number {
  return err instanceof PayloadTooLargeError ? 413 : 400;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const MAX_BYTES = 64 * 1024;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let rejected = false;

    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.byteLength;
      if (rejected) return;
      if (totalBytes > MAX_BYTES) {
        rejected = true;
        chunks.length = 0;
        // Keep draining briefly instead of destroying the socket immediately so HTTP 413 is delivered cleanly
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(new Error("JSON body must be an object"));
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("Malformed JSON body"));
      }
    });
    req.on("error", (err) => {
      if (!rejected) {
        rejected = true;
        reject(err);
      }
    });
  });
}

export function openFolderInExplorer(folderPath: string): void {
  if (process.platform === "win32") {
    const child = spawn("explorer.exe", [folderPath], { detached: true, stdio: "ignore" });
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [folderPath], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn("xdg-open", [folderPath], { detached: true, stdio: "ignore" });
    child.unref();
  }
}

/**
 * Starts a strictly loopback-only (127.0.0.1) authenticated control endpoint for the local CEP panel.
 *
 * Security invariants:
 * - Binds strictly to 127.0.0.1.
 * - Enforces exact Host header (127.0.0.1:<port> or localhost:<port>) to defeat DNS rebinding.
 * - Emits NO CORS headers and rejects any request carrying browser Origin / cross-site Sec-Fetch headers.
 * - Requires timing-safe X-Super-Control-Token authentication on ALL routes (GET and POST).
 * - Never exposes the secret token over HTTP (manual copy from local CEP panel only).
 * - Wraps the entire request lifecycle in try/catch so malformed inputs never crash the process.
 */
export async function startLocalPanelControlServer(opts: {
  port: number;
  queue: LocalWorkerQueueManager;
  bridgeOptions: BridgeOptions;
  uxpBridge?: UxpWebSocketBridge;
}): Promise<Server | null> {
  const server = createServer(async (req, res) => {
    try {
      if (!isValidLoopbackHost(req, opts.port)) {
        rejectEarly(req, res, 403, "Forbidden Host header");
        return;
      }

      if (req.method === "OPTIONS" || !isNonBrowserRequest(req)) {
        rejectEarly(req, res, 403, "Browser origins and CORS preflights are forbidden");
        return;
      }

      const paths = ensureWorkspacePaths();
      const cfg = loadOrCreateBridgeConfig(paths);

      if (!verifyControlToken(req.headers["x-super-control-token"], cfg.uxpToken)) {
        rejectEarly(req, res, 401, "Missing or invalid X-Super-Control-Token");
        return;
      }

      const url = new URL(req.url ?? "/", `http://${LOOPBACK}:${opts.port}`);

      if (req.method === "GET" && url.pathname === "/status") {
        const queueStatus = opts.queue.getStatus();
        const profiles = listClientProfiles();
        const uxpState = opts.uxpBridge?.getState();
        writeJson(res, 200, {
          ok: true,
          uxpPort: cfg.uxpPort,
          uxpConnected: Boolean(uxpState?.connected),
          uxpHostVersion: uxpState?.connected ? (uxpState.capabilities.hostVersion ?? null) : null,
          hardwareProfile: cfg.hardwareProfile,
          activeClientProfile: profiles.activeProfileId,
          profiles: profiles.profiles.map((p) => ({ id: p.id, name: p.name })),
          queue: queueStatus,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/config") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (parseErr) {
          writeJson(res, parseErrorStatus(parseErr), { ok: false, error: (parseErr as Error).message });
          return;
        }

        const validHw: HardwareProfileName[] = ["auto", "rtx_8gb", "low_vram", "cpu_only"];
        const patch: Partial<{ hardwareProfile: HardwareProfileName; activeClientProfile: string | null }> = {};

        if (body.hardwareProfile !== undefined) {
          if (typeof body.hardwareProfile !== "string" || !validHw.includes(body.hardwareProfile as HardwareProfileName)) {
            writeJson(res, 400, { ok: false, error: "Invalid hardwareProfile" });
            return;
          }
          patch.hardwareProfile = body.hardwareProfile as HardwareProfileName;
        }

        if (body.activeClientProfile !== undefined) {
          if (body.activeClientProfile === null || body.activeClientProfile === "") {
            patch.activeClientProfile = null;
          } else if (typeof body.activeClientProfile === "string") {
            try {
              patch.activeClientProfile = sanitizeProfileId(body.activeClientProfile);
            } catch (idErr) {
              writeJson(res, 400, { ok: false, error: (idErr as Error).message });
              return;
            }
          } else {
            writeJson(res, 400, { ok: false, error: "Invalid activeClientProfile type" });
            return;
          }
        }

        const updated = updateBridgeConfig(patch, paths);
        writeJson(res, 200, {
          ok: true,
          hardwareProfile: updated.hardwareProfile,
          activeClientProfile: updated.activeClientProfile,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/cancel-job") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (parseErr) {
          writeJson(res, parseErrorStatus(parseErr), { ok: false, error: (parseErr as Error).message });
          return;
        }
        const cancelled = typeof body.jobId === "string" ? opts.queue.cancel(body.jobId) : false;
        writeJson(res, 200, { ok: true, cancelled });
        return;
      }

      if (req.method === "POST" && url.pathname === "/open-folder") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (parseErr) {
          writeJson(res, parseErrorStatus(parseErr), { ok: false, error: (parseErr as Error).message });
          return;
        }
        const targetMap: Record<string, string> = {
          root: paths.root,
          profiles: paths.profiles,
          masks: paths.masksOut,
          captions: paths.captionsOut,
          transcripts: paths.transcriptsOut,
          models: paths.models,
        };
        const key = typeof body.folder === "string" && Object.hasOwn(targetMap, body.folder) ? body.folder : "root";
        openFolderInExplorer(targetMap[key]);
        writeJson(res, 200, { ok: true, opened: key });
        return;
      }

      if (req.method === "GET" && url.pathname === "/capabilities") {
        const caps = await probePremiereCapabilities(opts.bridgeOptions, opts.uxpBridge);
        writeJson(res, 200, { ok: true, capabilities: caps });
        return;
      }

      writeJson(res, 404, { ok: false, error: "Not found" });
    } catch {
      writeJson(res, 500, { ok: false, error: "Internal control server error" });
    }
  });

  return new Promise((resolve) => {
    server.once("error", () => {
      resolve(null);
    });
    server.listen(opts.port, LOOPBACK, () => {
      resolve(server);
    });
  });
}
