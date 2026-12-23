import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { ensureWorkspacePaths, loadOrCreateBridgeConfig, updateBridgeConfig, writeJsonAtomic } from "./workspace.js";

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

function sanitizeProfileId(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleaned || cleaned.length > 80) {
    throw new Error("Profile id must contain 1-80 alphanumeric, hyphen, or underscore characters.");
  }
  return cleaned;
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
        profiles.push(parsed as ClientStyleProfile);
      }
    } catch {
      // Skip malformed JSON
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
  const wanted = profileId ? sanitizeProfileId(profileId) : cfg.activeClientProfile;
  if (!wanted) return null;
  const filePath = path.join(paths.profiles, `${wanted}.json`);
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as ClientStyleProfile;
  } catch {
    return null;
  }
}

export function saveClientProfile(profile: ClientStyleProfile, setActive = true): ClientStyleProfile {
  const paths = ensureWorkspacePaths();
  const id = sanitizeProfileId(profile.id || profile.name || "cliente");
  const normalized: ClientStyleProfile = {
    ...profile,
    id,
    name: profile.name?.trim() || id,
  };
  const filePath = path.join(paths.profiles, `${id}.json`);
  writeJsonAtomic(filePath, normalized);
  if (setActive) {
    updateBridgeConfig({ activeClientProfile: id }, paths);
  }
  return normalized;
}

export function deleteClientProfile(profileId: string): boolean {
  const paths = ensureWorkspacePaths();
  const id = sanitizeProfileId(profileId);
  const filePath = path.join(paths.profiles, `${id}.json`);
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  const cfg = loadOrCreateBridgeConfig(paths);
  if (cfg.activeClientProfile === id) {
    updateBridgeConfig({ activeClientProfile: null }, paths);
  }
  return true;
}
