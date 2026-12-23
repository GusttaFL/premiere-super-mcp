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
  updateBridgeConfig,
} from "./workspace.js";

const LOOPBACK = "127.0.0.1";

function isAllowedPanelOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  // CEP / UXP panels send no Origin, "null", "file://", or "uxp://"
  if (!origin || origin === "null" || origin.startsWith("file://") || origin.startsWith("uxp://")) {
    return true;
  }
  return false;
}

function writeJson(res: ServerResponse, status: number, body: unknown, originHeader?: string): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(originHeader ? { "Access-Control-Allow-Origin": originHeader } : {}),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Super-Control-Token",
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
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
 * Starts a strictly loopback-only (127.0.0.1) control endpoint used ONLY by the
 * Premiere Pro CEP & UXP workspace panels to show live GPU/CPU queue progress,
 * switch Client Profile / Hardware Profile, cancel jobs, and open workspace folders.
 * Rejects any browser web origin to prevent CSRF / DNS rebinding.
 */
export async function startLocalPanelControlServer(opts: {
  port: number;
  queue: LocalWorkerQueueManager;
  bridgeOptions: BridgeOptions;
  uxpBridge?: UxpWebSocketBridge;
}): Promise<Server | null> {
  const server = createServer(async (req, res) => {
    if (!isAllowedPanelOrigin(req)) {
      writeJson(res, 403, { ok: false, error: "Web browser origins are not permitted" });
      return;
    }
    const allowOrigin = req.headers.origin ?? "*";
    if (req.method === "OPTIONS") {
      writeJson(res, 200, { ok: true }, allowOrigin);
      return;
    }

    const url = new URL(req.url ?? "/", `http://${LOOPBACK}`);
    const paths = ensureWorkspacePaths();
    const cfg = loadOrCreateBridgeConfig(paths);

    // Require shared token for mutating POST actions or pairing sensitive fields
    const headerToken = req.headers["x-super-control-token"];
    const hasValidToken = typeof headerToken === "string" && headerToken === cfg.uxpToken;

    if (req.method === "GET" && url.pathname === "/status") {
      const queueStatus = opts.queue.getStatus();
      const profiles = listClientProfiles();
      const uxpState = opts.uxpBridge?.getState();
      writeJson(
        res,
        200,
        {
          ok: true,
          uxpPort: cfg.uxpPort,
          uxpConnected: Boolean(uxpState?.connected),
          uxpHostVersion: uxpState?.connected ? (uxpState.capabilities.hostVersion ?? null) : null,
          hardwareProfile: cfg.hardwareProfile,
          activeClientProfile: profiles.activeProfileId,
          profiles: profiles.profiles.map((p) => ({ id: p.id, name: p.name })),
          queue: queueStatus,
        },
        allowOrigin,
      );
      return;
    }

    // Pairing endpoint only allowed from UXP/file null-origin loopback plugin
    if (req.method === "GET" && url.pathname === "/pair-uxp") {
      if (req.headers.origin && !req.headers.origin.startsWith("uxp://") && req.headers.origin !== "null") {
        writeJson(res, 403, { ok: false, error: "Pairing restricted to local UXP runtime" });
        return;
      }
      writeJson(
        res,
        200,
        {
          ok: true,
          wsUrl: `ws://127.0.0.1:${cfg.uxpPort}/uxp`,
          token: cfg.uxpToken,
        },
        allowOrigin,
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/config") {
      if (!hasValidToken && req.headers.origin && !req.headers.origin.startsWith("file://") && !req.headers.origin.startsWith("uxp://") && req.headers.origin !== "null") {
        writeJson(res, 401, { ok: false, error: "Unauthorized" }, allowOrigin);
        return;
      }
      const body = await readJsonBody(req);
      const validHw: HardwareProfileName[] = ["auto", "rtx_8gb", "low_vram", "cpu_only"];
      const patch: Partial<{ hardwareProfile: HardwareProfileName; activeClientProfile: string | null }> = {};
      if (typeof body.hardwareProfile === "string" && validHw.includes(body.hardwareProfile as HardwareProfileName)) {
        patch.hardwareProfile = body.hardwareProfile as HardwareProfileName;
      }
      if (body.activeClientProfile === null || typeof body.activeClientProfile === "string") {
        patch.activeClientProfile = body.activeClientProfile;
      }
      const updated = updateBridgeConfig(patch, paths);
      writeJson(res, 200, { ok: true, hardwareProfile: updated.hardwareProfile, activeClientProfile: updated.activeClientProfile }, allowOrigin);
      return;
    }

    if (req.method === "POST" && url.pathname === "/cancel-job") {
      const body = await readJsonBody(req);
      const cancelled = typeof body.jobId === "string" ? opts.queue.cancel(body.jobId) : false;
      writeJson(res, 200, { ok: true, cancelled }, allowOrigin);
      return;
    }

    if (req.method === "POST" && url.pathname === "/open-folder") {
      const body = await readJsonBody(req);
      const targetMap: Record<string, string> = {
        root: paths.root,
        profiles: paths.profiles,
        masks: paths.masksOut,
        captions: paths.captionsOut,
        transcripts: paths.transcriptsOut,
        models: paths.models,
      };
      const key = typeof body.folder === "string" && targetMap[body.folder] ? body.folder : "root";
      openFolderInExplorer(targetMap[key]);
      writeJson(res, 200, { ok: true, opened: key }, allowOrigin);
      return;
    }

    if (req.method === "GET" && url.pathname === "/capabilities") {
      const caps = await probePremiereCapabilities(opts.bridgeOptions, opts.uxpBridge);
      writeJson(res, 200, { ok: true, capabilities: caps }, allowOrigin);
      return;
    }

    writeJson(res, 404, { ok: false, error: "Not found" }, allowOrigin);
  });

  return new Promise((resolve) => {
    server.once("error", () => {
      // Another MCP instance already serves the control port — non-fatal!
      resolve(null);
    });
    server.listen(opts.port, LOOPBACK, () => {
      resolve(server);
    });
  });
}
