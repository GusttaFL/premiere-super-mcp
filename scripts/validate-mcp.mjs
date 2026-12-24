import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { readCaptionsFromSavedPrproj } from "../dist/prproj-captions.js";
import { LocalWorkerQueueManager } from "../dist/queue-manager.js";
import { dbToPremiereLevel } from "../dist/super-tools.js";
import { loadOrCreateBridgeConfig, validateSafeLocalMediaPath } from "../dist/workspace.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverEntry = path.resolve(__dirname, "..", "dist", "index.js");

function rawHttpRequest({ port, method = "GET", pathName = "/status", headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: pathName,
        headers,
        timeout: 3000,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode, body: raw, headers: res.headers }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function resolveBridgeConfigPath() {
  const ws = process.env.PREMIERE_SUPER_WORKSPACE?.trim()
    ? path.resolve(process.env.PREMIERE_SUPER_WORKSPACE.trim())
    : path.join(os.homedir(), "Documents", "PremiereSuperMCP");
  return path.join(ws, ".runtime", "bridge-config.json");
}

function runValidation() {
  return new Promise((resolve, reject) => {
    const testUxpPort = 17777;
    const testControlPort = 17778;
    const child = spawn(process.execPath, [serverEntry], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, PREMIERE_UXP_PORT: String(testUxpPort), SUPER_ENABLE_UNSAFE_SCRIPT: "0" },
    });

    let buf = "";
    const responses = new Map();

    const sendRpc = (msg) => {
      child.stdin.write(JSON.stringify(msg) + "\n", "utf8");
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id !== undefined) {
            responses.set(parsed.id, parsed);
          }
        } catch {}
      }
    });

    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("MCP stdio validation timed out"));
    }, 20_000);

    (async () => {
      sendRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "super-mcp-validator", version: "1.0.1" },
        },
      });

      while (!responses.has(1)) await new Promise((r) => setTimeout(r, 60));
      sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

      while (!responses.has(2)) await new Promise((r) => setTimeout(r, 60));
      const tools = responses.get(2)?.result?.tools ?? [];
      const superTools = tools.filter((t) => t.name.startsWith("super_")).map((t) => t.name);
      const hasUnsafe = tools.some((t) => t.name === "execute_extendscript");
      const hasUxp = tools.some((t) => t.name.endsWith("_uxp"));

      // Live security exploit checks against 127.0.0.1:<testControlPort>
      const cfg = JSON.parse(readFileSync(resolveBridgeConfigPath(), "utf8"));
      const port = testControlPort;
      const token = cfg.uxpToken;

      // 1. Sandboxed iframe Origin: null token theft on /pair-uxp -> must fail (403/404, never 200)
      const t1 = await rawHttpRequest({
        port,
        pathName: "/pair-uxp",
        headers: { Host: `127.0.0.1:${port}`, Origin: "null" },
      });

      // 2. DNS Rebinding Host header -> must be 403
      const t2 = await rawHttpRequest({
        port,
        pathName: "/status",
        headers: { Host: `evil.attacker.test:${port}`, "X-Super-Control-Token": token },
      });

      // 3. Browser Origin header even with valid token -> must be 403
      const t3 = await rawHttpRequest({
        port,
        pathName: "/status",
        headers: { Host: `127.0.0.1:${port}`, Origin: "https://evil.example", "X-Super-Control-Token": token },
      });

      // 4. Unauthenticated POST /config, /cancel-job, /open-folder -> must be 401
      const t4a = await rawHttpRequest({
        port,
        method: "POST",
        pathName: "/config",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
        body: '{"hardwareProfile":"cpu_only"}',
      });
      const t4b = await rawHttpRequest({
        port,
        method: "POST",
        pathName: "/open-folder",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
        body: '{"folder":"root"}',
      });

      // 5. Malformed JSON POST /config with valid token -> must return 400 and NOT crash server
      const t5 = await rawHttpRequest({
        port,
        method: "POST",
        pathName: "/config",
        headers: {
          Host: `127.0.0.1:${port}`,
          "Content-Type": "application/json",
          "X-Super-Control-Token": token,
        },
        body: "{malformed_json",
      });

      // 6. Path traversal activeClientProfile with valid token -> must return 400
      const t6 = await rawHttpRequest({
        port,
        method: "POST",
        pathName: "/config",
        headers: {
          Host: `127.0.0.1:${port}`,
          "Content-Type": "application/json",
          "X-Super-Control-Token": token,
        },
        body: JSON.stringify({ activeClientProfile: "../../Windows/win" }),
      });

      // 7. Oversized JSON POST /config (>64 KiB) with valid token -> must return HTTP 413 (not ECONNRESET)
      const tOversized = await rawHttpRequest({
        port,
        method: "POST",
        pathName: "/config",
        headers: {
          Host: `127.0.0.1:${port}`,
          "Content-Type": "application/json",
          "X-Super-Control-Token": token,
        },
        body: JSON.stringify({ pad: "A".repeat(80 * 1024) }),
      });

      // 8. Legitimate authenticated CEP request after malformed/oversized JSON -> must return 200 (server alive!)
      const t7 = await rawHttpRequest({
        port,
        method: "GET",
        pathName: "/status",
        headers: { Host: `127.0.0.1:${port}`, "X-Super-Control-Token": token },
      });

      clearTimeout(timeout);
      child.kill();

      // 8. Node + Python worker URL & UNC path rejection
      let nodeUrlBlocked = false;
      let nodeUncBlocked = false;
      try { validateSafeLocalMediaPath("https://evil.example/leak.mp4"); } catch { nodeUrlBlocked = true; }
      try { validateSafeLocalMediaPath("\\\\192.0.2.1\\share\\clip.mp4"); } catch { nodeUncBlocked = true; }

      const pyExe = process.platform === "win32"
        ? path.resolve(__dirname, "..", "local-worker", ".venv", "Scripts", "python.exe")
        : path.resolve(__dirname, "..", "local-worker", ".venv", "bin", "python");
      const workerPy = path.resolve(__dirname, "..", "local-worker", "worker.py");
      const pyUrlTest = spawnSync(
        pyExe,
        [workerPy],
        {
          input: JSON.stringify({
            jobId: "sec_url",
            task: "beat_detect",
            workspaceDir: path.dirname( path.dirname(resolveBridgeConfigPath()) ),
            profileSettings: {},
            args: { mediaPath: "http://127.0.0.1:9/exfil.mp4" },
          }),
          encoding: "utf8",
          windowsHide: true,
        },
      );
      const pyUrlBlocked = pyUrlTest.status !== 0 && /URLs e protocolos externos/.test(pyUrlTest.stdout);

      // 9. .prproj gzip decompression bomb check (20 MiB zero buffer vs 16 MiB cap)
      const bombPath = path.join(os.tmpdir(), `supermcp_bomb_${process.pid}.prproj`);
      const prevMax = process.env.SUPER_MAX_PRPROJ_XML_MB;
      process.env.SUPER_MAX_PRPROJ_XML_MB = "16";
      let gzipBombBlocked = false;
      try {
        writeFileSync(bombPath, gzipSync(Buffer.alloc(20 * 1024 * 1024, 0x41)));
        try {
          readCaptionsFromSavedPrproj(bombPath);
        } catch (bombErr) {
          gzipBombBlocked = /excedeu o limite/.test(String(bombErr.message || bombErr));
        }
      } finally {
        if (prevMax === undefined) delete process.env.SUPER_MAX_PRPROJ_XML_MB;
        else process.env.SUPER_MAX_PRPROJ_XML_MB = prevMax;
        try { unlinkSync(bombPath); } catch {}
      }

      const securityChecks = {
        sandboxedIframePairBlocked: t1.status === 403,
        dnsRebindingBlocked: t2.status === 403,
        browserOriginBlocked: t3.status === 403,
        unauthPostConfigBlocked: t4a.status === 401,
        unauthPostOpenFolderBlocked: t4b.status === 401,
        malformedJsonHandledGracefully: t5.status === 400,
        oversizedBodyReturns413: tOversized.status === 413,
        pathTraversalProfileRejected: t6.status === 400,
        legitimateCepStatusAlive: t7.status === 200,
        ffmpegUrlBlockedNodeAndPython: nodeUrlBlocked && pyUrlBlocked,
        uncNetworkPathBlockedByDefault: nodeUncBlocked,
        prprojGzipBombBlocked: gzipBombBlocked,
      };

      // 10. Premiere dB -> Volume Level scaling (0 dB ~= 0.17782794, +15 dB = 1.0, <= -96 dB = 0)
      const vol0 = dbToPremiereLevel(0);
      const premiereVolumeScaleCorrect =
        Math.abs(vol0 - Math.pow(10, -15 / 20)) < 1e-6 &&
        dbToPremiereLevel(15) === 1 &&
        dbToPremiereLevel(-96) === 0;

      // 11. loadOrCreateBridgeConfig skips redundant disk rewrite when unchanged
      const cfgPath = resolveBridgeConfigPath();
      loadOrCreateBridgeConfig();
      const mtimeBefore = statSync(cfgPath).mtimeMs;
      await new Promise((r) => setTimeout(r, 40));
      loadOrCreateBridgeConfig();
      const mtimeAfter = statSync(cfgPath).mtimeMs;
      const bridgeConfigNoRedundantRewrite = mtimeBefore === mtimeAfter;

      // 12. LocalWorkerQueueManager surfaces real structured Python error when worker exits code 1
      let pythonErrorSurfaced = false;
      const q = new LocalWorkerQueueManager();
      try {
        await q.enqueue("cpu", "unknown_task_test", {});
      } catch (err) {
        pythonErrorSurfaced = /Tarefa local desconhecida/.test(String(err?.message || err));
      }

      // 13. UXP plugin has zero raw NUL bytes in timeline-source-label-workflows.cjs and all *.cjs pass node --check
      const uxpDir = path.resolve(__dirname, "..", "uxp-plugin");
      const labelWfBuf = readFileSync(path.join(uxpDir, "timeline-source-label-workflows.cjs"));
      const noRawNulByte = labelWfBuf.indexOf(0) === -1;
      const uxpSyntaxOk = readdirSync(uxpDir)
        .filter((f) => f.endsWith(".cjs"))
        .every((f) => spawnSync(process.execPath, ["--check", path.join(uxpDir, f)], { windowsHide: true }).status === 0);

      // 14. Python worker & model downloader compile cleanly
      const pyCompileOk =
        spawnSync(pyExe, ["-m", "py_compile", workerPy, path.resolve(__dirname, "..", "local-worker", "download_models.py")], {
          windowsHide: true,
        }).status === 0;

      // 15. CEP panel main.js passes node --check
      const cepSyntaxOk =
        spawnSync(process.execPath, ["--check", path.resolve(__dirname, "..", "cep-panel", "main.js")], {
          windowsHide: true,
        }).status === 0;

      // 16. Rotated vertical video (-90°) probe returns swapped portrait dimensions (w < h)
      let rotatedPortraitDetected = false;
      const rotMp4 = path.join(os.tmpdir(), `supermcp_rot_${process.pid}.mp4`);
      try {
        const ffGen = spawnSync(
          "ffmpeg",
          ["-y", "-hide_banner", "-loglevel", "error", "-display_rotation", "90", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-t", "0.5", "-pix_fmt", "yuv420p", "-c:v", "libx264", rotMp4],
          { windowsHide: true },
        );
        if (ffGen.status === 0) {
          const workerDir = path.resolve(__dirname, "..", "local-worker").replace(/\\/g, "/");
          const safeRot = rotMp4.replace(/\\/g, "/");
          const probePy = spawnSync(
            pyExe,
            ["-c", `import sys, json; sys.path.insert(0, '${workerDir}'); import worker; print(json.dumps(worker.probe_video_stream('${safeRot}')))`],
            { encoding: "utf8", windowsHide: true },
          );
          if (probePy.status === 0) {
            const [pw, ph] = JSON.parse(probePy.stdout.trim());
            rotatedPortraitDetected = pw === 360 && ph === 640;
          }
        }
      } finally {
        try { unlinkSync(rotMp4); } catch {}
      }

      const functionalChecks = {
        premiereVolumeScaleCorrect,
        bridgeConfigNoRedundantRewrite,
        pythonErrorSurfaced,
        noRawNulByte,
        uxpSyntaxOk,
        pyCompileOk,
        cepSyntaxOk,
        rotatedPortraitDetected,
      };

      const allSecurityPassed = Object.values(securityChecks).every(Boolean);
      const allFunctionalPassed = Object.values(functionalChecks).every(Boolean);

      resolve({
        ok: allSecurityPassed && allFunctionalPassed && !hasUnsafe && superTools.length === 11,
        totalToolsRegistered: tools.length,
        unsafeScriptDisabledByDefault: !hasUnsafe,
        uxpToolsRegistered: hasUxp,
        superToolsCount: superTools.length,
        securityChecks,
        functionalChecks,
      });
    })().catch((e) => {
      clearTimeout(timeout);
      child.kill();
      reject(e);
    });
  });
}

runValidation()
  .then((res) => {
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) {
      process.exit(1);
    }
  })
  .catch((err) => {
    console.error("Validation failed:", err);
    process.exit(1);
  });
