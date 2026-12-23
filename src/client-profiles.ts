import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { ensureWorkspacePaths, loadOrCreateBridgeConfig, sanitizeProfileId, updateBridgeConfig, writeJsonAtomic } from "./workspace.js";

export interface ClientStyleProfile {
  id: string;
  name: string;
  description?: string;
  format?: {
    aspect?: "9:16" | "16:9" | "1:1" | "4:5";
    width?: number;
    height?: number;
    fps?: number;
  };
  captions?: {
    mode?: "native" | "mogrt27" | "native_or_mogrt27";
    language?: string;
    wordsPerCue?: number;
    maxCharsPerLine?: number;
    maxLines?: number;
    uppercase?: boolean;
    removeFillers?: boolean;
    typography?: {
      fontFamily?: string;
      fontStyle?: string;
      fontSize?: number;
      fillColor?: string;
      highlightColor?: string;
      strokeColor?: string;
      strokeWidth?: number;
      safeZoneY?: number;
    };
  };
  editing?: {
    silenceCut?: {
      enabled?: boolean;
      noiseDb?: number;
      minSilenceSeconds?: number;
      paddingSeconds?: number;
    };
    punchInZoom?: {
      enabled?: boolean;
      everySeconds?: number;
      scaleFrom?: number;
      scaleTo?: number;
    };
    autoReframeFaceTrack?: boolean;
  };
  audio?: {
    targetLufs?: number;
    musicDuckingDb?: number;
  };
  export?: {
    presetPath?: string;
  };
}

function resolveContainedProfileFile(profilesDir: string, rawId: string): { id: string; filePath: string } {
  const id = sanitizeProfileId(rawId);
  const root = path.resolve(profilesDir);
  const filePath = path.resolve(root, `${id}.json`);
  if (path.dirname(filePath) !== root || path.basename(filePath) !== `${id}.json`) {
    throw new Error("Invalid profile path containment.");
  }
  return { id, filePath };
}

export function listClientProfiles(): { activeProfileId: string | null; profiles: ClientStyleProfile[] } {
  const paths = ensureWorkspacePaths();
  const cfg = loadOrCreateBridgeConfig(paths);
  const files = existsSync(paths.profiles) ? readdirSync(paths.profiles).filter((f) => f.endsWith(".json")).sort() : [];
  const profiles: ClientStyleProfile[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(paths.profiles, file), "utf8"));
      if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
        const cleanId = sanitizeProfileId(parsed.id);
        profiles.push({ ...(parsed as ClientStyleProfile), id: cleanId });
      }
    } catch {
      // Skip malformed or invalid-ID JSON
    }
  }
  return {
    activeProfileId: cfg.activeClientProfile,
    profiles,
  };
}

export function getClientProfile(profileId?: string | null): ClientStyleProfile | null {
  const paths = ensureWorkspacePaths();
  const cfg = loadOrCreateBridgeConfig(paths);
  const candidate = profileId ?? cfg.activeClientProfile;
  if (!candidate) return null;
  let resolved: { id: string; filePath: string };
  try {
    resolved = resolveContainedProfileFile(paths.profiles, candidate);
  } catch {
    return null;
  }
  if (!existsSync(resolved.filePath)) return null;
  try {
    return JSON.parse(readFileSync(resolved.filePath, "utf8")) as ClientStyleProfile;
  } catch {
    return null;
  }
}

export function saveClientProfile(profile: ClientStyleProfile, setActive = true): ClientStyleProfile {
  const paths = ensureWorkspacePaths();
  const { id, filePath } = resolveContainedProfileFile(paths.profiles, profile.id || profile.name || "cliente");
  const normalized: ClientStyleProfile = {
    ...profile,
    id,
    name: profile.name?.trim() || id,
  };
  writeJsonAtomic(filePath, normalized);
  if (setActive) {
    updateBridgeConfig({ activeClientProfile: id }, paths);
  }
  return normalized;
}

export function deleteClientProfile(profileId: string): boolean {
  const paths = ensureWorkspacePaths();
  const { id, filePath } = resolveContainedProfileFile(paths.profiles, profileId);
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  const cfg = loadOrCreateBridgeConfig(paths);
  if (cfg.activeClientProfile === id) {
    updateBridgeConfig({ activeClientProfile: null }, paths);
  }
  return true;
}
