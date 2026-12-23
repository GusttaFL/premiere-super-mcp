import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, copyFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function networkPathsAllowed(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.SUPER_ALLOW_NETWORK_PATHS?.trim() ?? "");
}

/**
 * Validates that a media or project path points to an existing local regular file,
 * blocking URLs, FFmpeg pseudo-protocols (concat:, subfile:, http:, etc.), CLI flag
 * injection, and UNC network shares (unless SUPER_ALLOW_NETWORK_PATHS=1).
 */
export function validateSafeLocalMediaPath(rawPath: string): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed || trimmed.length > 4096) {
    throw new Error("Caminho de arquivo inválido ou vazio.");
  }
  if (/[\0\r\n]/.test(trimmed) || trimmed.startsWith("-")) {
    throw new Error("Caminho de arquivo recusado: caracteres de controle ou prefixo inválido.");
  }
  // Any 2+ letter scheme: (http:, https:, rtsp:, file:, concat:, subfile:, pipe:, tcp:, etc.)
  // Single-letter Windows drive prefixes like C:\ or D:/ are allowed.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed) || trimmed.includes("://")) {
    throw new Error("URLs e protocolos externos não são permitidos em caminhos de mídia; informe um arquivo local.");
  }
  if ((trimmed.startsWith("\\\\") || trimmed.startsWith("//")) && !networkPathsAllowed()) {
    throw new Error(
      "Caminhos de rede UNC (\\\\servidor\\pasta) estão bloqueados por padrão. Defina SUPER_ALLOW_NETWORK_PATHS=1 caso edite projetos direto da rede.",
    );
  }
  const resolved = path.resolve(trimmed);
  if ((resolved.startsWith("\\\\") || resolved.startsWith("//")) && !networkPathsAllowed()) {
    throw new Error(
      "Caminhos de rede UNC estão bloqueados por padrão. Defina SUPER_ALLOW_NETWORK_PATHS=1 caso edite projetos direto da rede.",
    );
  }
  if (!existsSync(resolved)) {
    throw new Error(`Arquivo local não encontrado: ${resolved}`);
  }
  const st = statSync(resolved);
  if (!st.isFile()) {
    throw new Error("O caminho informado não é um arquivo regular.");
  }
  return resolved;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, "..");

export type HardwareProfileName = "auto" | "rtx_8gb" | "low_vram" | "cpu_only";

export interface BridgeRuntimeConfig {
  schemaVersion: 1;
  uxpPort: number;
  controlPort: number;
  uxpToken: string;
  cepTempDir: string;
  workspaceDir: string;
  hardwareProfile: HardwareProfileName;
  activeClientProfile: string | null;
  defaultLanguage: string;
  whisperModel: string;
  updatedAt: string;
}

export interface WorkspacePaths {
  root: string;
  profiles: string;
  masksOut: string;
  captionsOut: string;
  transcriptsOut: string;
  audioOut: string;
  models: string;
  runtime: string;
  bridgeConfigFile: string;
  queueStateFile: string;
  cepTempDir: string;
}

export function sanitizeProfileId(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(trimmed)) {
    const cleaned = trimmed.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!cleaned || cleaned.length > 80 || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
      throw new Error("Profile id must contain 1-80 safe characters (letters, digits, hyphen, underscore) without path separators.");
    }
    return cleaned;
  }
  return trimmed.toLowerCase();
}

function trySanitizeOptionalProfileId(value: unknown, fallback: string | null): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string") return fallback;
  try {
    return sanitizeProfileId(value);
  } catch {
    return fallback;
  }
}

export function resolveWorkspaceRoot(): string {
  const envPath = process.env.PREMIERE_SUPER_WORKSPACE?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.join(os.homedir(), "Documents", "PremiereSuperMCP");
}

export function ensureWorkspacePaths(): WorkspacePaths {
  const root = resolveWorkspaceRoot();
  const profiles = path.join(root, "profiles");
  const masksOut = path.join(root, "outputs", "masks");
  const captionsOut = path.join(root, "outputs", "captions");
  const transcriptsOut = path.join(root, "outputs", "transcripts");
  const audioOut = path.join(root, "outputs", "audio");
  const models = path.join(root, "models");
  const runtime = path.join(root, ".runtime");
  const cepTempDir = process.env.PREMIERE_TEMP_DIR?.trim()
    ? path.resolve(process.env.PREMIERE_TEMP_DIR.trim())
    : path.join(os.tmpdir(), "premiere-mcp-bridge");

  for (const dir of [root, profiles, masksOut, captionsOut, transcriptsOut, audioOut, models, runtime]) {
    mkdirSync(dir, { recursive: true });
  }

  seedExampleProfiles(profiles);

  return {
    root,
    profiles,
    masksOut,
    captionsOut,
    transcriptsOut,
    audioOut,
    models,
    runtime,
    bridgeConfigFile: path.join(runtime, "bridge-config.json"),
    queueStateFile: path.join(runtime, "queue-state.json"),
    cepTempDir,
  };
}

function seedExampleProfiles(targetProfilesDir: string): void {
  const repoProfilesDir = path.join(REPO_ROOT, "profiles");
  if (!existsSync(repoProfilesDir)) return;
  try {
    for (const file of readdirSync(repoProfilesDir)) {
      if (!file.endsWith(".json")) continue;
      const dest = path.join(targetProfilesDir, file);
      if (!existsSync(dest)) {
        copyFileSync(path.join(repoProfilesDir, file), dest);
      }
    }
  } catch {
    // Non-fatal if read-only
  }
}

export function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, filePath);
}

export function loadOrCreateBridgeConfig(paths = ensureWorkspacePaths()): BridgeRuntimeConfig {
  const fileExisted = existsSync(paths.bridgeConfigFile);
  let existing: Partial<BridgeRuntimeConfig> = {};
  if (fileExisted) {
    try {
      existing = JSON.parse(readFileSync(paths.bridgeConfigFile, "utf8"));
    } catch {
      existing = {};
    }
  }

  const envToken = process.env.PREMIERE_UXP_TOKEN?.trim();
  const token = envToken && envToken.length >= 16
    ? envToken
    : typeof existing.uxpToken === "string" && existing.uxpToken.length >= 16
      ? existing.uxpToken
      : randomBytes(24).toString("hex");

  const envPort = Number(process.env.PREMIERE_UXP_PORT ?? "");
  const hasEnvPort = Number.isInteger(envPort) && envPort > 0 && envPort <= 65535;
  const uxpPort = hasEnvPort
    ? envPort
    : typeof existing.uxpPort === "number" && existing.uxpPort > 0
      ? existing.uxpPort
      : 7777;

  const controlPort = hasEnvPort
    ? uxpPort + 1
    : typeof existing.controlPort === "number" && existing.controlPort > 0
      ? existing.controlPort
      : uxpPort + 1;

  const envHw = process.env.SUPER_HARDWARE_PROFILE?.trim() as HardwareProfileName | undefined;
  const validHw: HardwareProfileName[] = ["auto", "rtx_8gb", "low_vram", "cpu_only"];
  const hardwareProfile: HardwareProfileName = envHw && validHw.includes(envHw)
    ? envHw
    : existing.hardwareProfile && validHw.includes(existing.hardwareProfile)
      ? existing.hardwareProfile
      : "auto";

  const activeClientProfile =
    existing.activeClientProfile === undefined
      ? "example-reels-dinamico"
      : trySanitizeOptionalProfileId(existing.activeClientProfile, null);

  const persistedUxpPort = hasEnvPort
    ? (typeof existing.uxpPort === "number" && existing.uxpPort > 0 ? existing.uxpPort : 7777)
    : uxpPort;
  const persistedControlPort = hasEnvPort
    ? (typeof existing.controlPort === "number" && existing.controlPort > 0 ? existing.controlPort : 7778)
    : controlPort;

  const defaultLanguage = process.env.SUPER_DEFAULT_LANGUAGE?.trim() || existing.defaultLanguage || "pt-BR";
  const whisperModel = process.env.SUPER_WHISPER_MODEL?.trim() || existing.whisperModel || "auto";

  const changed =
    !fileExisted ||
    existing.schemaVersion !== 1 ||
    existing.uxpPort !== persistedUxpPort ||
    existing.controlPort !== persistedControlPort ||
    existing.uxpToken !== token ||
    existing.cepTempDir !== paths.cepTempDir ||
    existing.workspaceDir !== paths.root ||
    existing.hardwareProfile !== hardwareProfile ||
    existing.activeClientProfile !== activeClientProfile ||
    existing.defaultLanguage !== defaultLanguage ||
    existing.whisperModel !== whisperModel;

  const updatedAt = changed
    ? new Date().toISOString()
    : (typeof existing.updatedAt === "string" && existing.updatedAt ? existing.updatedAt : new Date().toISOString());

  const config: BridgeRuntimeConfig = {
    schemaVersion: 1,
    uxpPort,
    controlPort,
    uxpToken: token,
    cepTempDir: paths.cepTempDir,
    workspaceDir: paths.root,
    hardwareProfile,
    activeClientProfile,
    defaultLanguage,
    whisperModel,
    updatedAt,
  };

  if (changed) {
    const persistedConfig: BridgeRuntimeConfig = {
      ...config,
      uxpPort: persistedUxpPort,
      controlPort: persistedControlPort,
    };
    writeJsonAtomic(paths.bridgeConfigFile, persistedConfig);
  }
  return config;
}

export function updateBridgeConfig(
  patch: Partial<Pick<BridgeRuntimeConfig, "hardwareProfile" | "activeClientProfile" | "defaultLanguage" | "whisperModel">>,
  paths = ensureWorkspacePaths(),
): BridgeRuntimeConfig {
  const current = loadOrCreateBridgeConfig(paths);
  const sanitizedPatch = { ...patch };
  if ("activeClientProfile" in sanitizedPatch) {
    if (sanitizedPatch.activeClientProfile === null || sanitizedPatch.activeClientProfile === "") {
      sanitizedPatch.activeClientProfile = null;
    } else if (typeof sanitizedPatch.activeClientProfile === "string") {
      sanitizedPatch.activeClientProfile = sanitizeProfileId(sanitizedPatch.activeClientProfile);
    }
  }
  const updated: BridgeRuntimeConfig = {
    ...current,
    ...sanitizedPatch,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(paths.bridgeConfigFile, updated);
  return updated;
}
