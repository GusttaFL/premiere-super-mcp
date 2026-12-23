import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverEntry = path.resolve(__dirname, "..", "dist", "index.js");

function runValidation() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverEntry], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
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
    }, 15_000);

    (async () => {
      sendRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "super-mcp-validator", version: "1.0.0" },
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

      sendRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "super_client_profile", arguments: { action: "list" } },
      });
      while (!responses.has(3)) await new Promise((r) => setTimeout(r, 60));

      clearTimeout(timeout);
      child.kill();

      resolve({
        ok: true,
        totalToolsRegistered: tools.length,
        unsafeScriptUnlocked: hasUnsafe,
        uxpToolsRegistered: hasUxp,
        superToolsCount: superTools.length,
        superTools,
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
    if (res.superToolsCount < 11 || !res.unsafeScriptUnlocked) {
      process.exit(1);
    }
  })
  .catch((err) => {
    console.error("Validation failed:", err);
    process.exit(1);
  });
