#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { cleanupTempDirAtStartup } from "premiere-pro-mcp/dist/bridge/file-bridge.js";
import { UxpWebSocketBridge } from "premiere-pro-mcp/dist/bridge/uxp-websocket-bridge.js";
import { createServer } from "premiere-pro-mcp/dist/server.js";
import { startLocalPanelControlServer } from "./control-server.js";
import { probeLiveHardware, LocalWorkerQueueManager, resolveWorkerPythonPath } from "./queue-manager.js";
import { registerSuperTools } from "./super-tools.js";
import { ensureWorkspacePaths, loadOrCreateBridgeConfig, REPO_ROOT } from "./workspace.js";

// Safe default: unsafe-script (arbitrary ExtendScript execution) is OFF by default to prevent prompt injection
// from untrusted transcripts/captions. Set SUPER_ENABLE_UNSAFE_SCRIPT=1 to explicitly unlock it.
const unsafeScriptOptIn = /^(1|true|yes|on)$/i.test(process.env.SUPER_ENABLE_UNSAFE_SCRIPT?.trim() ?? "");

if (!process.env.PREMIERE_MCP_CAPABILITIES) {
  process.env.PREMIERE_MCP_CAPABILITIES = unsafeScriptOptIn
    ? "inspect,edit,export,filesystem,unsafe-script"
    : "inspect,edit,export,filesystem";
}
if (!process.env.PREMIERE_MCP_SCHEMA_PROFILE) {
  process.env.PREMIERE_MCP_SCHEMA_PROFILE = "compact";
}

const cliArgs = process.argv.slice(2);

async function runDoctor(): Promise<void> {
  const paths = ensureWorkspacePaths();
  const cfg = loadOrCreateBridgeConfig(paths);
  const hw = probeLiveHardware();
  const py = resolveWorkerPythonPath();
  const pyCheck = spawnSync(py, ["--version"], { encoding: "utf8", windowsHide: true });

  console.log(
    JSON.stringify(
      {
        ok: true,
        name: "premiere-super-mcp",
        version: "1.0.1",
        authorities: process.env.PREMIERE_MCP_CAPABILITIES?.split(","),
        unsafeScriptEnabled: Boolean(process.env.PREMIERE_MCP_CAPABILITIES?.includes("unsafe-script")),
        schemaProfile: process.env.PREMIERE_MCP_SCHEMA_PROFILE,
        workspaceRoot: paths.root,
        uxpPort: cfg.uxpPort,
        controlPort: cfg.controlPort,
        pythonWorker: {
          executable: py,
          version: pyCheck.stdout?.trim() || pyCheck.stderr?.trim() || "unavailable",
        },
        hardware: hw,
      },
      null,
      2,
    ),
  );
}

if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
  console.log(`
premiere-super-mcp v1.0.1 — Unified Premiere Pro 26.5 + 27.0 (Standby) + Local GPU/CPU MCP

Usage:
  premiere-super-mcp                   Start unified MCP server over stdio
  premiere-super-mcp --doctor          Run privacy-safe local hardware & environment check
  premiere-super-mcp --install-plugins Install compact CEP & UXP plugins for Premiere Pro
  premiere-super-mcp --version         Print version

Environment:
  SUPER_ENABLE_UNSAFE_SCRIPT=1         Opt-in to unlock execute_extendscript / evaluate_expression (default: off)
`);
  process.exit(0);
}

if (cliArgs.includes("--version") || cliArgs.includes("-v")) {
  console.log("1.0.1");
  process.exit(0);
}

if (cliArgs.includes("--doctor")) {
  await runDoctor();
  process.exit(0);
}

if (cliArgs.includes("--install-plugins")) {
  const installerScript = path.join(REPO_ROOT, "scripts", "install-plugins.mjs");
  const res = spawnSync(process.execPath, [installerScript], { stdio: "inherit" });
  process.exit(res.status ?? 0);
}

// Main stdio MCP Server startup
async function main(): Promise<void> {
  const paths = ensureWorkspacePaths();
  const cfg = loadOrCreateBridgeConfig(paths);

  process.env.PREMIERE_UXP_TOKEN = cfg.uxpToken;
  process.env.PREMIERE_UXP_PORT = String(cfg.uxpPort);

  const bridgeOptions = {
    tempDir: cfg.cepTempDir,
    timeoutMs: Number(process.env.PREMIERE_TIMEOUT_MS ?? 45_000) || 45_000,
  };

  cleanupTempDirAtStartup(bridgeOptions);

  const uxpBridge = new UxpWebSocketBridge({
    token: cfg.uxpToken,
    port: cfg.uxpPort,
    tempDir: cfg.cepTempDir,
    requestTimeoutMs: 120_000,
  });

  await uxpBridge.start().catch(() => undefined);

  const queue = new LocalWorkerQueueManager();

  await startLocalPanelControlServer({
    port: cfg.controlPort,
    queue,
    bridgeOptions,
    uxpBridge,
  });

  const server = createServer(bridgeOptions, {
    uxpBridge,
    schemaProfile: "compact",
    bridgeMode: "auto",
  });

  registerSuperTools(server, {
    bridgeOptions,
    uxpBridge,
    queue,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[premiere-super-mcp] Fatal startup error: ${(err as Error).stack || err}\n`);
  process.exit(1);
});
