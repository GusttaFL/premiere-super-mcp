import { cpSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

function enableWindowsCepDebugMode() {
  for (const ver of ["9", "10", "11", "12", "13"]) {
    spawnSync(
      "reg.exe",
      ["add", `HKCU\\Software\\Adobe\\CSXS.${ver}`, "/v", "PlayerDebugMode", "/t", "REG_SZ", "/d", "1", "/f"],
      { stdio: "ignore", windowsHide: true },
    );
  }
}

function resolveCepExtensionsDir() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Adobe", "CEP", "extensions");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Adobe", "CEP", "extensions");
  }
  throw new Error(`Unsupported OS for Adobe CEP installation: ${process.platform}`);
}

function main() {
  const cepSrc = path.join(repoRoot, "cep-panel");
  if (!existsSync(cepSrc)) {
    console.error("CEP source folder not found:", cepSrc);
    process.exit(1);
  }

  if (process.platform === "win32") {
    enableWindowsCepDebugMode();
  }

  const cepRoot = resolveCepExtensionsDir();
  const cepDest = path.join(cepRoot, "PremiereSuperMCP");
  mkdirSync(cepDest, { recursive: true });
  cpSync(cepSrc, cepDest, { recursive: true, force: true });

  console.log("[OK] Painel CEP compacto instalado em:", cepDest);
  console.log("     No Premiere Pro: Janela (Window) > Extensões (Extensions) > Premiere Super MCP");
  console.log("[OK] Plugin UXP (26.5 + 27.0 Standby) pronto em:", path.join(repoRoot, "uxp-plugin"));
  console.log("     Para carregar via UXP Developer Tool: adicione uxp-plugin/manifest.json");
}

main();
