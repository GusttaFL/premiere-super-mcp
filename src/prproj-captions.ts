import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export const PREMIERE_TICKS_PER_SECOND = 254_016_000_000;

export interface ParsedCaptionCue {
  trackIndex: number;
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface PrprojCaptionReadResult {
  source: "prproj_xml";
  trackCount: number;
  cues: ParsedCaptionCue[];
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function extractPossibleCaptionText(payload: string): string | null {
  const decoded = decodeXmlEntities(payload).trim();
  if (!decoded) return null;

  // Premiere 25+/26+/27+ often stores caption text inside JSON blobs or XML <Text>/<CaptionText> nodes
  if (decoded.startsWith("{") || decoded.includes('"mText"') || decoded.includes('"text"')) {
    try {
      const json = JSON.parse(decoded);
      if (typeof json.mText === "string" && json.mText.trim()) return json.mText.trim();
      if (typeof json.text === "string" && json.text.trim()) return json.text.trim();
      if (Array.isArray(json.mTextRuns)) {
        const joined = json.mTextRuns.map((r: { mText?: string; text?: string }) => r.mText ?? r.text ?? "").join("");
        if (joined.trim()) return joined.trim();
      }
    } catch {
      const mTextMatch = /"(?:mText|text)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(decoded);
      if (mTextMatch) {
        try {
          return JSON.parse(`"${mTextMatch[1]}"`).trim();
        } catch {
          return mTextMatch[1].trim();
        }
      }
    }
  }

  // Strip residual XML tags if nested
  const plain = decoded.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return plain || null;
}

/**
 * Reads caption tracks & cues directly from a saved Premiere .prproj file (gzipped XML).
 * Safe & read-only: never modifies the .prproj on disk.
 */
export function readCaptionsFromSavedPrproj(prprojPath: string): PrprojCaptionReadResult | null {
  if (!prprojPath || !existsSync(prprojPath)) return null;
  const rawBuf = readFileSync(prprojPath);
  let xml: string;
  try {
    xml = rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
      ? gunzipSync(rawBuf).toString("utf8")
      : rawBuf.toString("utf8");
  } catch {
    return null;
  }

  const cues: ParsedCaptionCue[] = [];
  // Match CaptionTrackItem / DataTrackItem blocks containing Start, End, and Caption/Text data
  const itemRegex = /<(?:CaptionTrackItem|DataClipTrackItem|CaptionClip)[^>]*>([\s\S]*?)<\/(?:CaptionTrackItem|DataClipTrackItem|CaptionClip)>/g;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml)) !== null) {
    const body = match[1];
    const startMatch = /<Start>(\d+)<\/Start>/.exec(body);
    const endMatch = /<End>(\d+)<\/End>/.exec(body);
    if (!startMatch || !endMatch) continue;
    const startTicks = Number(startMatch[1]);
    const endTicks = Number(endMatch[1]);
    if (!Number.isFinite(startTicks) || !Number.isFinite(endTicks) || endTicks <= startTicks) continue;

    const textNodeMatch = /<(?:CaptionText|Text|DisplayText|TRString)[^>]*>([\s\S]*?)<\/(?:CaptionText|Text|DisplayText|TRString)>/.exec(body);
    const text = textNodeMatch ? extractPossibleCaptionText(textNodeMatch[1]) : null;
    if (!text) continue;

    cues.push({
      trackIndex: 0,
      startSeconds: Math.round((startTicks / PREMIERE_TICKS_PER_SECOND) * 1000) / 1000,
      endSeconds: Math.round((endTicks / PREMIERE_TICKS_PER_SECOND) * 1000) / 1000,
      text,
    });
  }

  cues.sort((a, b) => a.startSeconds - b.startSeconds);
  const trackMatches = xml.match(/<CaptionTrack\b/g);
  return {
    source: "prproj_xml",
    trackCount: trackMatches ? trackMatches.length : cues.length > 0 ? 1 : 0,
    cues,
  };
}

export function formatCuesToSrt(cues: ParsedCaptionCue[]): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  const fmt = (sec: number) => {
    const totalMs = Math.max(0, Math.round(sec * 1000));
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const s = totalSec % 60;
    const totalMin = Math.floor(totalSec / 60);
    const m = totalMin % 60;
    const h = Math.floor(totalMin / 60);
    return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
  };
  return cues
    .map((cue, idx) => `${idx + 1}\n${fmt(cue.startSeconds)} --> ${fmt(cue.endSeconds)}\n${cue.text}\n`)
    .join("\n");
}
