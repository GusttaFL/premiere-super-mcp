import { McpServer } from "@modelcontextprotocol/server";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { BridgeOptions, sendCommand } from "premiere-pro-mcp/dist/bridge/file-bridge.js";
import { buildScript, escapeForExtendScript } from "premiere-pro-mcp/dist/bridge/script-builder.js";
import type { UxpWebSocketBridge } from "premiere-pro-mcp/dist/bridge/uxp-websocket-bridge.js";
import { z } from "zod";
import {
  ClientStyleProfile,
  deleteClientProfile,
  getClientProfile,
  listClientProfiles,
  saveClientProfile,
} from "./client-profiles.js";
import {
  applyReframeKeyframesToClip,
  importMatteAndApplyTrackMatteKey,
  probePremiereCapabilities,
  resolveTimelineClipInfo,
} from "./premiere-helpers.js";
import { formatCuesToSrt, ParsedCaptionCue, readCaptionsFromSavedPrproj } from "./prproj-captions.js";
import { LocalWorkerQueueManager } from "./queue-manager.js";
import {
  ensureWorkspacePaths,
  HardwareProfileName,
  loadOrCreateBridgeConfig,
  updateBridgeConfig,
  validateSafeLocalMediaPath,
} from "./workspace.js";

export interface SuperToolsContext {
  bridgeOptions: BridgeOptions;
  uxpBridge?: UxpWebSocketBridge;
  queue: LocalWorkerQueueManager;
}

function jsonReply(payload: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Premiere Pro ExtendScript maps Audio Volume -> Level non-linearly:
 * +15 dB = 1.0, 0 dB = 10^(-15/20) ~= 0.17782794, silence (<= -96 dB) = 0.
 */
export function dbToPremiereLevel(db: number): number {
  if (!Number.isFinite(db) || db <= -96) return 0;
  const clampedDb = Math.min(15, db);
  return Math.pow(10, (clampedDb - 15) / 20);
}

interface WordToken {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

const PT_EN_FILLERS = new Set([
  "hum",
  "hm",
  "hmm",
  "ha",
  "hã",
  "ahn",
  "eh",
  "éh",
  "um",
  "uh",
  "erm",
  "er",
]);

function normalizePremiereTranscriptJson(rawJson: string): WordToken[] {
  const doc = JSON.parse(rawJson);
  const words: WordToken[] = [];

  if (Array.isArray(doc?.words)) {
    for (const w of doc.words) {
      if (typeof w?.text === "string" && Number.isFinite(Number(w.start)) && Number.isFinite(Number(w.end))) {
        words.push({
          text: w.text.trim(),
          start: Number(w.start),
          end: Number(w.end),
          speaker: typeof w.speaker === "string" ? w.speaker : undefined,
        });
      }
    }
    if (words.length > 0) return words;
  }

  // Premiere native Transcript.exportToJSON structure: { segments: [{ speaker, start, duration, words: [{ text, start, duration }] }] }
  if (Array.isArray(doc?.segments)) {
    for (const seg of doc.segments) {
      const speaker = typeof seg?.speaker === "string" ? seg.speaker : undefined;
      if (Array.isArray(seg?.words)) {
        for (const w of seg.words) {
          const text = String(w?.text ?? w?.word ?? "").trim();
          const start = Number(w?.start ?? w?.startTime ?? 0);
          const end = w?.end !== undefined ? Number(w.end) : start + Number(w?.duration ?? 0.2);
          if (text && Number.isFinite(start) && Number.isFinite(end)) {
            words.push({ text, start, end: Math.max(start + 0.04, end), speaker });
          }
        }
      } else if (typeof seg?.text === "string") {
        const start = Number(seg?.start ?? 0);
        const end = seg?.end !== undefined ? Number(seg.end) : start + Number(seg?.duration ?? 1);
        const parts = seg.text.trim().split(/\s+/).filter(Boolean);
        const step = parts.length > 0 ? Math.max(0.05, (end - start) / parts.length) : 0.2;
        parts.forEach((p: string, idx: number) => {
          words.push({
            text: p,
            start: start + idx * step,
            end: start + (idx + 1) * step,
            speaker,
          });
        });
      }
    }
  }
  return words;
}

function buildCuesFromWords(
  words: WordToken[],
  opts: {
    wordsPerCue: number;
    maxCharsPerLine: number;
    maxLines: number;
    uppercase: boolean;
    removeFillers: boolean;
    timelineOffsetSeconds: number;
    sourceInSeconds: number;
    sourceOutSeconds: number;
  },
): ParsedCaptionCue[] {
  const filtered = words.filter((w) => {
    if (w.end <= opts.sourceInSeconds || w.start >= opts.sourceOutSeconds) return false;
    if (opts.removeFillers) {
      const clean = w.text.toLowerCase().replace(/[.,!?;:]+/g, "");
      if (PT_EN_FILLERS.has(clean)) return false;
    }
    return Boolean(w.text.trim());
  });

  const maxTotalChars = opts.maxCharsPerLine * opts.maxLines;
  const cues: ParsedCaptionCue[] = [];
  let bucket: WordToken[] = [];

  const flush = () => {
    if (bucket.length === 0) return;
    const rawStart = Math.max(opts.sourceInSeconds, bucket[0].start);
    const rawEnd = Math.min(opts.sourceOutSeconds, Math.max(rawStart + 0.35, bucket[bucket.length - 1].end));
    const startSeconds = Math.max(0, opts.timelineOffsetSeconds + (rawStart - opts.sourceInSeconds));
    const endSeconds = Math.max(startSeconds + 0.3, opts.timelineOffsetSeconds + (rawEnd - opts.sourceInSeconds));

    let rawText = bucket.map((b) => b.text).join(" ");
    if (opts.uppercase) rawText = rawText.toUpperCase();

    // Wrap lines cleanly if maxLines > 1
    if (opts.maxLines > 1 && rawText.length > opts.maxCharsPerLine) {
      const mid = Math.floor(rawText.length / 2);
      const leftSpace = rawText.lastIndexOf(" ", mid);
      const rightSpace = rawText.indexOf(" ", mid);
      const splitIdx = leftSpace > 0 ? leftSpace : rightSpace;
      if (splitIdx > 0) {
        rawText = `${rawText.slice(0, splitIdx)}\n${rawText.slice(splitIdx + 1)}`;
      }
    }

    cues.push({
      trackIndex: 0,
      startSeconds: Math.round(startSeconds * 1000) / 1000,
      endSeconds: Math.round(endSeconds * 1000) / 1000,
      text: rawText,
    });
    bucket = [];
  };

  for (const w of filtered) {
    const candidateText = [...bucket.map((b) => b.text), w.text].join(" ");
    const pauseGap = bucket.length > 0 ? w.start - bucket[bucket.length - 1].end : 0;
    const prevEndedSentence = bucket.length > 0 && /[.!?]$/.test(bucket[bucket.length - 1].text);

    if (
      bucket.length >= opts.wordsPerCue ||
      (bucket.length > 0 && candidateText.length > maxTotalChars) ||
      pauseGap > 0.65 ||
      prevEndedSentence
    ) {
      flush();
    }
    bucket.push(w);
  }
  flush();
  return cues;
}

export function registerSuperTools(server: McpServer, ctx: SuperToolsContext): void {
  // 1. super_status
  server.registerTool(
    "super_status",
    {
      title: "Super MCP Status & Hardware",
      description:
        "Fast full diagnostic: Premiere CEP & UXP connection, Premiere 26.5 active vs 27.0 Standby feature matrix, live RTX GPU free VRAM/RAM, local GPU/CPU job queues, workspace folders, and active Client Style Profile.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const paths = ensureWorkspacePaths();
        const cfg = loadOrCreateBridgeConfig(paths);
        const [premiere, queueStatus] = await Promise.all([
          probePremiereCapabilities(ctx.bridgeOptions, ctx.uxpBridge),
          Promise.resolve(ctx.queue.getStatus()),
        ]);
        const activeProfile = getClientProfile(cfg.activeClientProfile);

        return jsonReply({
          ok: true,
          premiere,
          localEngine: queueStatus,
          activeClientProfile: activeProfile
            ? { id: activeProfile.id, name: activeProfile.name }
            : null,
          workspaceFolders: {
            root: paths.root,
            profiles: paths.profiles,
            masks: paths.masksOut,
            captions: paths.captionsOut,
            transcripts: paths.transcriptsOut,
          },
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 2. super_transcribe
  server.registerTool(
    "super_transcribe",
    {
      title: "Hybrid Native / Local Whisper Transcription",
      description:
        "Transcribes a Premiere timeline clip (or media file) prioritizing speed and zero token usage: automatically uses Premiere 26.5+ Native Speech-to-Text (UXP offline, 0 extra VRAM) when connected, or falls back to local faster-whisper (CUDA/CPU auto-adapted). Optionally writes the transcript back into Premiere's Text panel.",
      inputSchema: z.object({
        engine: z.enum(["auto", "premiere_native", "local_whisper"]).default("auto"),
        language: z.string().optional().describe("Language code, e.g. pt-BR, en-US, es-ES"),
        node_id: z.string().optional(),
        clip_name: z.string().optional(),
        video_track_index: z.number().int().min(0).optional(),
        clip_index: z.number().int().min(0).optional(),
        media_path: z.string().optional().describe("Optional direct media path if not targeting a timeline clip"),
        whisper_model: z.enum(["auto", "tiny", "base", "small", "medium", "large-v3-turbo"]).default("auto"),
        trimmed_range_only: z.boolean().default(false).describe("If true on local_whisper, transcribes only the used timeline in..out trim"),
      }),
    },
    async (args) => {
      try {
        const paths = ensureWorkspacePaths();
        const cfg = loadOrCreateBridgeConfig(paths);
        const activeProfile = getClientProfile(cfg.activeClientProfile);
        const language = args.language || activeProfile?.captions?.language || cfg.defaultLanguage || "pt-BR";

        const clip = args.media_path
          ? null
          : await resolveTimelineClipInfo(ctx.bridgeOptions, {
              nodeId: args.node_id,
              clipName: args.clip_name,
              videoTrackIndex: args.video_track_index,
              clipIndex: args.clip_index,
            });
        const targetMediaPath = validateSafeLocalMediaPath(args.media_path ?? clip!.mediaPath);

        // Route 1: Premiere 26.5+ Native Speech-to-Text via UXP
        if (args.engine !== "local_whisper" && ctx.uxpBridge && !args.trimmed_range_only) {
          await ctx.uxpBridge.claim(1500).catch(() => false);
          if (ctx.uxpBridge.getState().connected) {
            try {
              const uxpRes = (await ctx.uxpBridge.request(
                "super.transcript.transcribeNative",
                {
                  mediaPath: targetMediaPath,
                  projectItemId: clip?.projectItemId,
                  language,
                },
                { minimumTimeoutMs: 180_000 },
              )) as { ok?: boolean; transcriptJson?: string; reused?: boolean };

              if (uxpRes && typeof uxpRes.transcriptJson === "string") {
                const words = normalizePremiereTranscriptJson(uxpRes.transcriptJson);
                const outFile = path.join(paths.transcriptsOut, `native_${Date.now()}.json`);
                writeFileSync(outFile, JSON.stringify({ engine: "premiere_native", language, words }, null, 2), "utf8");
                return jsonReply({
                  ok: true,
                  engineUsed: "premiere_native_uxp",
                  reusedExistingTranscript: Boolean(uxpRes.reused),
                  language,
                  wordCount: words.length,
                  transcriptPath: outFile,
                  previewText: words.slice(0, 80).map((w) => w.text).join(" "),
                });
              }
            } catch (nativeErr) {
              if (args.engine === "premiere_native") {
                throw nativeErr;
              }
              // Auto mode seamlessly falls back to local faster-whisper
            }
          } else if (args.engine === "premiere_native") {
            throw new Error("Painel UXP não conectado no Premiere. Abra Window > UXP Plugins > Premiere Super MCP UXP ou use engine='auto'.");
          }
        }

        // Route 2: Local faster-whisper via GPU/CPU Queue
        const startSec = args.trimmed_range_only && clip ? clip.sourceInSeconds : undefined;
        const endSec = args.trimmed_range_only && clip ? clip.sourceOutSeconds : undefined;

        const whisperRes = await ctx.queue.enqueue<{
          transcriptPath: string;
          language: string;
          wordCount: number;
          previewText: string;
          deviceUsed: string;
          modelUsed: string;
        }>("gpu", "whisper_transcribe", {
          mediaPath: targetMediaPath,
          language,
          whisperModel: args.whisper_model === "auto" ? cfg.whisperModel : args.whisper_model,
          startSeconds: startSec,
          endSeconds: endSec,
        });

        return jsonReply({
          ok: true,
          engineUsed: "local_faster_whisper",
          ...whisperRes,
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 3. super_captions
  server.registerTool(
    "super_captions",
    {
      title: "Automatic Native & Graphic Captions (Read & Create)",
      description:
        "End-to-end native caption management: (1) 'create_native' transcribes speech (Premiere 26.5 Native STT or Local Whisper), formats cues to the active Client Style Profile, writes SRT, and creates a Premiere native CaptionTrack; (2) 'read' reads existing native sequence captions via UXP + saved .prproj XML parser; (3) 'create_mogrt_styled' builds graphic captions using Premiere 27.0 MogrtText typography (when unlocked) or 26.5 MOGRT fallback.",
      inputSchema: z.object({
        action: z.enum(["create_native", "read", "create_mogrt_styled"]).default("create_native"),
        profile_id: z.string().optional().describe("Client style profile ID (defaults to active profile)"),
        language: z.string().optional(),
        engine: z.enum(["auto", "premiere_native", "local_whisper"]).default("auto"),
        node_id: z.string().optional(),
        clip_name: z.string().optional(),
        video_track_index: z.number().int().min(0).optional(),
        clip_index: z.number().int().min(0).optional(),
        words_per_cue: z.number().int().min(1).max(15).optional(),
        max_chars_per_line: z.number().int().min(8).max(80).optional(),
        max_lines: z.number().int().min(1).max(3).optional(),
        uppercase: z.boolean().optional(),
        remove_fillers: z.boolean().optional(),
        save_project_before_read: z.boolean().default(true).describe("For action='read', saves the project first so .prproj XML reflects latest caption edits"),
      }),
    },
    async (args) => {
      try {
        const paths = ensureWorkspacePaths();
        const cfg = loadOrCreateBridgeConfig(paths);
        const profile: ClientStyleProfile | null = getClientProfile(args.profile_id ?? cfg.activeClientProfile);

        if (args.action === "read") {
          // Save project if requested so .prproj XML has the latest caption text
          const projRes = await sendCommand(
            buildScript(`
              if (!app.project) return __error("Nenhum projeto aberto.");
              if (${args.save_project_before_read ? "true" : "false"} && app.project.path) {
                try { app.project.save(); } catch (e) {}
              }
              var seq = app.project.activeSequence;
              return __result({
                projectPath: app.project.path ? String(app.project.path) : null,
                sequenceName: seq ? String(seq.name) : null
              });
            `),
            ctx.bridgeOptions,
          );
          const pData = (projRes.data ?? {}) as { projectPath?: string | null; sequenceName?: string | null };

          let uxpCaptionMeta: unknown = null;
          if (ctx.uxpBridge && ctx.uxpBridge.getState().connected) {
            uxpCaptionMeta = await ctx.uxpBridge.request("captions.inspect", {}).catch(() => null);
          }

          const prprojRead = pData.projectPath ? readCaptionsFromSavedPrproj(pData.projectPath) : null;
          let srtExportPath: string | null = null;
          if (prprojRead && prprojRead.cues.length > 0) {
            srtExportPath = path.join(paths.captionsOut, `read_${Date.now()}.srt`);
            writeFileSync(srtExportPath, formatCuesToSrt(prprojRead.cues), "utf8");
          }

          return jsonReply({
            ok: true,
            action: "read",
            sequenceName: pData.sequenceName,
            uxpTrackMetadata: uxpCaptionMeta,
            cueCount: prprojRead?.cues.length ?? 0,
            cuesPreview: prprojRead?.cues.slice(0, 50) ?? [],
            exportedSrtPath: srtExportPath,
          });
        }

        // Action: create_native or create_mogrt_styled
        const clip = await resolveTimelineClipInfo(ctx.bridgeOptions, {
          nodeId: args.node_id,
          clipName: args.clip_name,
          videoTrackIndex: args.video_track_index,
          clipIndex: args.clip_index,
        });

        const safeClipMediaPath = validateSafeLocalMediaPath(clip.mediaPath);
        const language = args.language ?? profile?.captions?.language ?? cfg.defaultLanguage ?? "pt-BR";
        let words: WordToken[] = [];
        let sttSource = "local_faster_whisper";

        if (args.engine !== "local_whisper" && ctx.uxpBridge) {
          await ctx.uxpBridge.claim(1500).catch(() => false);
          if (ctx.uxpBridge.getState().connected) {
            const nativeRes = (await ctx.uxpBridge
              .request(
                "super.transcript.transcribeNative",
                { mediaPath: safeClipMediaPath, projectItemId: clip.projectItemId, language },
                { minimumTimeoutMs: 180_000 },
              )
              .catch(() => null)) as { transcriptJson?: string } | null;
            if (nativeRes?.transcriptJson) {
              words = normalizePremiereTranscriptJson(nativeRes.transcriptJson);
              sttSource = "premiere_native_uxp";
            }
          }
        }

        if (words.length === 0) {
          const localRes = await ctx.queue.enqueue<{ words: WordToken[] }>("gpu", "whisper_transcribe", {
            mediaPath: safeClipMediaPath,
            language,
            whisperModel: cfg.whisperModel,
            startSeconds: clip.sourceInSeconds,
            endSeconds: clip.sourceOutSeconds,
            returnWordsInline: true,
          });
          words = localRes.words ?? [];
        }

        if (words.length === 0) {
          return jsonReply({ ok: false, error: "Nenhuma fala detectada no clipe para gerar legendas." }, true);
        }

        const cues = buildCuesFromWords(words, {
          wordsPerCue: args.words_per_cue ?? profile?.captions?.wordsPerCue ?? 4,
          maxCharsPerLine: args.max_chars_per_line ?? profile?.captions?.maxCharsPerLine ?? 28,
          maxLines: args.max_lines ?? profile?.captions?.maxLines ?? 1,
          uppercase: args.uppercase ?? profile?.captions?.uppercase ?? false,
          removeFillers: args.remove_fillers ?? profile?.captions?.removeFillers ?? true,
          timelineOffsetSeconds: clip.timelineStartSeconds,
          sourceInSeconds: clip.sourceInSeconds,
          sourceOutSeconds: clip.sourceOutSeconds,
        });

        const srtPath = path.join(
          paths.captionsOut,
          `${clip.sequenceName.replace(/[^a-zA-Z0-9_-]+/g, "_")}_${Date.now()}.srt`,
        );
        writeFileSync(srtPath, formatCuesToSrt(cues), "utf8");

        if (args.action === "create_mogrt_styled" && ctx.uxpBridge && ctx.uxpBridge.getState().connected) {
          const caps = await probePremiereCapabilities(ctx.bridgeOptions, ctx.uxpBridge);
          if (caps.uxp.standby27_0.mogrtTextTypography) {
            const mogrtRes = await ctx.uxpBridge.request("super.mogrt27.style", {
              cues,
              typography: profile?.captions?.typography ?? {},
            });
            return jsonReply({
              ok: true,
              action: "create_mogrt_styled_27",
              sttSource,
              cueCount: cues.length,
              srtPath,
              mogrtResult: mogrtRes,
            });
          }
        }

        // Import SRT and create Native Premiere CaptionTrack
        const srtEsc = escapeForExtendScript(srtPath);
        const importTrackRes = await sendCommand(
          buildScript(`
            var seq = app.project.activeSequence;
            if (!seq) return __error("Nenhuma sequência ativa.");
            var root = app.project.rootItem;
            var capBin = null;
            for (var i = 0; i < root.children.numItems; i++) {
              if (root.children[i].type === ProjectItemType.BIN && String(root.children[i].name) === "SuperMCP Captions") {
                capBin = root.children[i];
                break;
              }
            }
            if (!capBin) capBin = root.createBin("SuperMCP Captions");

            var before = {};
            for (var b = 0; b < capBin.children.numItems; b++) before[String(capBin.children[b].nodeId)] = true;
            app.project.importFiles(["${srtEsc}"], true, capBin, false);

            var srtItem = null;
            for (var m = 0; m < capBin.children.numItems; m++) {
              if (!before[String(capBin.children[m].nodeId)]) { srtItem = capBin.children[m]; break; }
            }
            if (!srtItem) return __error("Falha ao importar o SRT gerado.");

            var created = seq.createCaptionTrack(srtItem, 0, Sequence.CAPTION_FORMAT_SUBTITLE);
            return __result({
              created: !!created,
              importedSrtItem: String(srtItem.name)
            });
          `),
          ctx.bridgeOptions,
        );

        if (!importTrackRes.success) {
          throw new Error(importTrackRes.error || "Falha ao criar a CaptionTrack nativa no Premiere.");
        }

        return jsonReply({
          ok: true,
          action: "create_native",
          sttSource,
          profileApplied: profile?.id ?? null,
          cueCount: cues.length,
          srtPath,
          premiereTrack: importTrackRes.data,
          standby27Note:
            args.action === "create_mogrt_styled"
              ? "MogrtText Typography está em Standby (desbloqueia automaticamente no Premiere 27.0); criada CaptionTrack nativa compatível com 26.5."
              : undefined,
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 4. super_ai_mask
  server.registerTool(
    "super_ai_mask",
    {
      title: "Local GPU/CPU AI Video Masking + Track Matte Key",
      description:
        "Creates an AI-tracked video mask locally (0 cloud tokens, 0 idle VRAM) for a Premiere timeline clip, processing ONLY the used clip trim (in..out). Modes: 'human_matting' (temporal Robust Video Matting for people/hair without flicker) or 'object_mask' (IS-Net / U2Net general foreground object isolation with optional region hint). Automatically imports the Alpha Matte onto the track above and configures Premiere's Track Matte Key.",
      inputSchema: z.object({
        mode: z.enum(["human_matting", "object_mask"]).default("human_matting"),
        node_id: z.string().optional(),
        clip_name: z.string().optional(),
        video_track_index: z.number().int().min(0).optional(),
        clip_index: z.number().int().min(0).optional(),
        region_hint: z
          .enum(["full", "center", "left", "right"])
          .default("full")
          .describe("Optional spatial focus region so only the subject on the left/right/center is masked"),
        feather_px: z.number().min(0).max(60).default(2).describe("Soft edge feather radius in pixels"),
        expand_contract_px: z.number().min(-30).max(30).default(0).describe("Negative chokes/erodes mask; positive expands mask"),
        invert: z.boolean().default(false).describe("Invert mask (e.g., isolate background instead of subject)"),
        apply_to_timeline: z.boolean().default(true).describe("Automatically import matte and wire Track Matte Key"),
      }),
    },
    async (args) => {
      try {
        const clip = await resolveTimelineClipInfo(ctx.bridgeOptions, {
          nodeId: args.node_id,
          clipName: args.clip_name,
          videoTrackIndex: args.video_track_index,
          clipIndex: args.clip_index,
        });

        const maskJob = await ctx.queue.enqueue<{
          mattePath: string;
          width?: number;
          height?: number;
          framesProcessed: number;
          fps: number;
          providerUsed: string;
          encoderUsed: string;
          elapsedSeconds: number;
        }>("gpu", "ai_mask", {
          mode: args.mode,
          mediaPath: validateSafeLocalMediaPath(clip.mediaPath),
          startSeconds: clip.sourceInSeconds,
          endSeconds: clip.sourceOutSeconds,
          regionHint: args.region_hint,
          featherPx: args.feather_px,
          expandContractPx: args.expand_contract_px,
          fps: clip.sequenceFps,
        });

        let timelineApplication: Record<string, unknown> | null = null;
        if (args.apply_to_timeline) {
          timelineApplication = await importMatteAndApplyTrackMatteKey(
            ctx.bridgeOptions,
            clip,
            maskJob.mattePath,
            args.invert,
            { width: maskJob.width, height: maskJob.height },
          );
        }

        return jsonReply({
          ok: true,
          clip: {
            name: clip.name,
            trimmedDurationSeconds: Math.round(clip.durationSeconds * 100) / 100,
          },
          maskGeneration: maskJob,
          timelineApplication,
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 5. super_auto_reframe
  server.registerTool(
    "super_auto_reframe",
    {
      title: "AI Speaker Face-Tracking 9:16 Auto-Reframe",
      description:
        "Tracks faces/speakers locally across the clip's used range (parallel CPU/ONNX YuNet + Savitzky-Golay camera smoothing with deadzone so the camera never jitters) and writes Motion Position & Scale keyframes directly onto the Premiere clip to keep the speaker centered in 9:16 vertical or 4:5 sequences.",
      inputSchema: z.object({
        node_id: z.string().optional(),
        clip_name: z.string().optional(),
        video_track_index: z.number().int().min(0).optional(),
        clip_index: z.number().int().min(0).optional(),
        target_aspect: z.enum(["9:16", "4:5", "1:1"]).default("9:16"),
        sample_fps: z.number().min(1).max(15).default(4).describe("Tracking samples per second"),
        headroom_bias: z.number().min(-0.2).max(0.2).default(-0.04).describe("Vertical framing adjustment"),
      }),
    },
    async (args) => {
      try {
        const clip = await resolveTimelineClipInfo(ctx.bridgeOptions, {
          nodeId: args.node_id,
          clipName: args.clip_name,
          videoTrackIndex: args.video_track_index,
          clipIndex: args.clip_index,
        });

        const reframeJob = await ctx.queue.enqueue<{
          keyframes: Array<{ timeOffsetSeconds: number; normX: number; normY: number; scale: number }>;
          facesDetectedRatio: number;
          recommendedScale: number;
        }>("cpu", "face_reframe", {
          mediaPath: validateSafeLocalMediaPath(clip.mediaPath),
          startSeconds: clip.sourceInSeconds,
          endSeconds: clip.sourceOutSeconds,
          seqWidth: clip.frameWidth,
          seqHeight: clip.frameHeight,
          targetAspect: args.target_aspect,
          sampleFps: args.sample_fps,
          headroomBias: args.headroom_bias,
        });

        const applied = await applyReframeKeyframesToClip(ctx.bridgeOptions, clip, reframeJob.keyframes);

        return jsonReply({
          ok: true,
          facesDetectedRatio: reframeJob.facesDetectedRatio,
          recommendedScale: reframeJob.recommendedScale,
          ...applied,
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 6. super_autocut
  server.registerTool(
    "super_autocut",
    {
      title: "Automatic Silence & Pause Timeline Cutter",
      description:
        "Analyzes silent pauses locally via FFmpeg (parallel CPU queue, honoring active Client Style Profile settings) and executes real ripple cuts directly on the Premiere sequence (cloning a [backup] sequence first by default).",
      inputSchema: z.object({
        node_id: z.string().optional(),
        clip_name: z.string().optional(),
        video_track_index: z.number().int().min(0).optional(),
        clip_index: z.number().int().min(0).optional(),
        noise_db: z.number().min(-70).max(-10).optional().describe("Silence threshold in dB (e.g. -35)"),
        min_silence_seconds: z.number().min(0.15).max(10).optional().describe("Minimum pause length to cut"),
        padding_seconds: z.number().min(0).max(1).optional().describe("Natural breathing room kept around speech"),
        create_backup_sequence: z.boolean().default(true),
        dry_run: z.boolean().default(false).describe("If true, only previews the cuts and time saved without cutting"),
      }),
    },
    async (args) => {
      try {
        const cfg = loadOrCreateBridgeConfig();
        const profile = getClientProfile(cfg.activeClientProfile);
        const clip = await resolveTimelineClipInfo(ctx.bridgeOptions, {
          nodeId: args.node_id,
          clipName: args.clip_name,
          videoTrackIndex: args.video_track_index,
          clipIndex: args.clip_index,
        });

        const noiseDb = args.noise_db ?? profile?.editing?.silenceCut?.noiseDb ?? -35;
        const minSilence = args.min_silence_seconds ?? profile?.editing?.silenceCut?.minSilenceSeconds ?? 0.4;
        const padding = args.padding_seconds ?? profile?.editing?.silenceCut?.paddingSeconds ?? 0.08;

        const silenceJob = await ctx.queue.enqueue<{
          keepSegments: Array<{ sourceIn: number; sourceOut: number }>;
          removedRangesCount: number;
          timeSavedSeconds: number;
        }>("cpu", "silence_cut_segments", {
          mediaPath: validateSafeLocalMediaPath(clip.mediaPath),
          startSeconds: clip.sourceInSeconds,
          endSeconds: clip.sourceOutSeconds,
          noiseDb,
          minSilenceSeconds: minSilence,
          paddingSeconds: padding,
          fps: clip.sequenceFps,
        });

        if (args.dry_run || silenceJob.removedRangesCount === 0 || silenceJob.keepSegments.length === 0) {
          return jsonReply({
            ok: true,
            applied: false,
            dryRun: args.dry_run,
            clipName: clip.name,
            ...silenceJob,
          });
        }

        // Rebuild clean tightly-cut sequence or replace clip cleanly on a cloned/active sequence
        const segmentsJson = JSON.stringify(silenceJob.keepSegments);
        const itemEsc = escapeForExtendScript(clip.projectItemId);
        const clipNodeEsc = escapeForExtendScript(clip.nodeId);
        const cutRes = await sendCommand(
          buildScript(`
            var seq = app.project.activeSequence;
            if (!seq) return __error("Nenhuma sequência ativa.");
            var backupName = null;
            if (${args.create_backup_sequence ? "true" : "false"}) {
              var beforeSeqs = {};
              for (var s = 0; s < app.project.sequences.numSequences; s++) {
                var sObj = app.project.sequences[s];
                var sKey = String((sObj && sObj.sequenceID) ? sObj.sequenceID : (sObj ? sObj.name : s));
                beforeSeqs[sKey] = true;
              }
              var okClone = seq.clone();
              if (okClone) {
                var clonedSeq = null;
                for (var s2 = 0; s2 < app.project.sequences.numSequences; s2++) {
                  var candSeq = app.project.sequences[s2];
                  var candKey = String((candSeq && candSeq.sequenceID) ? candSeq.sequenceID : (candSeq ? candSeq.name : s2));
                  if (!beforeSeqs[candKey]) {
                    clonedSeq = candSeq;
                    break;
                  }
                }
                if (clonedSeq) {
                  backupName = String(seq.name) + " [Backup pre-AutoCut]";
                  clonedSeq.name = backupName;
                }
              }
            }

            var item = __findProjectItem("${itemEsc}");
            if (!item) return __error("ProjectItem original não encontrado para montagem dos cortes.");

            // Remove original clip range (located by nodeId) & assemble kept source sub-ranges contiguously
            var vTrack = seq.videoTracks[${clip.videoTrackIndex}];
            var origClip = null;
            for (var vc = 0; vc < vTrack.clips.numItems; vc++) {
              if (String(vTrack.clips[vc].nodeId) === "${clipNodeEsc}") {
                origClip = vTrack.clips[vc];
                break;
              }
            }
            if (!origClip) return __error("Clipe original não encontrado na faixa de vídeo para aplicar Auto-Cut.");
            origClip.remove(false, true);

            // Scan ALL audio tracks so linked audio on A2/A3/etc. is removed without touching external audio on A1
            var linkedAudioTrackIdx = -1;
            for (var at = 0; at < seq.audioTracks.numTracks; at++) {
              var aTrack = seq.audioTracks[at];
              if (!aTrack) continue;
              for (var a = aTrack.clips.numItems - 1; a >= 0; a--) {
                var ac = aTrack.clips[a];
                if (
                  ac &&
                  ac.projectItem &&
                  String(ac.projectItem.nodeId) === "${itemEsc}" &&
                  Math.abs(__ticksToSeconds(ac.start.ticks) - ${clip.timelineStartSeconds}) < 0.05
                ) {
                  if (linkedAudioTrackIdx < 0) linkedAudioTrackIdx = at;
                  try { ac.remove(false, true); } catch (e) {}
                }
              }
            }

            // Preserve & restore audio track targeting so overwriteClip does not clobber external audio tracks
            var savedAudioTargets = [];
            var canTarget = seq.audioTracks.numTracks > 0 && typeof seq.audioTracks[0].isTargeted === "function" && typeof seq.audioTracks[0].setTargeted === "function";
            if (canTarget) {
              for (var t = 0; t < seq.audioTracks.numTracks; t++) {
                try { savedAudioTargets.push(!!seq.audioTracks[t].isTargeted()); } catch (te) { savedAudioTargets.push(true); }
                try { seq.audioTracks[t].setTargeted(t === linkedAudioTrackIdx, true); } catch (te2) {}
              }
            }

            var segs = ${segmentsJson};
            var cursor = ${clip.timelineStartSeconds};
            var placed = 0;
            try {
              for (var i = 0; i < segs.length; i++) {
                var sIn = segs[i].sourceIn;
                var sOut = segs[i].sourceOut;
                if (sOut - sIn < 0.08) continue;
                // Set Out before In when advancing forward to prevent clamping against the previous segment's Out point
                item.setOutPoint(sOut, 4);
                item.setInPoint(sIn, 4);
                vTrack.overwriteClip(item, cursor);
                cursor += (sOut - sIn);
                placed++;
              }
            } finally {
              try { item.clearInPoint(); item.clearOutPoint(); } catch (ce) {}
              if (canTarget) {
                for (var t2 = 0; t2 < savedAudioTargets.length; t2++) {
                  try { seq.audioTracks[t2].setTargeted(savedAudioTargets[t2], true); } catch (te3) {}
                }
              }
            }

            return __result({
              backupSequenceCreated: backupName,
              linkedAudioTrackIndex: linkedAudioTrackIdx,
              segmentsPlaced: placed,
              newEndSeconds: Math.round(cursor * 1000) / 1000
            });
          `),
          { ...ctx.bridgeOptions, timeoutMs: 60_000 },
        );

        if (!cutRes.success) {
          throw new Error(cutRes.error || "Falha ao aplicar cortes automáticos na timeline.");
        }

        return jsonReply({
          ok: true,
          applied: true,
          removedPauses: silenceJob.removedRangesCount,
          timeSavedSeconds: silenceJob.timeSavedSeconds,
          ...(cutRes.data as Record<string, unknown>),
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 7. super_audio_polish
  server.registerTool(
    "super_audio_polish",
    {
      title: "Local LUFS Loudness & Automatic Music Ducking",
      description:
        "Measures dialogue loudness (EBU R128 LUFS) and speech activity locally via FFmpeg (parallel CPU queue), adjusts dialogue gain to target LUFS, and optionally writes automatic ducking keyframes onto a background music track.",
      inputSchema: z.object({
        dialogue_audio_track_index: z.number().int().min(0).default(0),
        dialogue_clip_index: z.number().int().min(0).default(0),
        music_audio_track_index: z.number().int().min(0).optional().describe("Optional music track index to apply ducking keyframes"),
        target_lufs: z.number().min(-30).max(-8).optional(),
        ducking_db: z.number().min(-36).max(-3).optional(),
      }),
    },
    async (args) => {
      try {
        const cfg = loadOrCreateBridgeConfig();
        const profile = getClientProfile(cfg.activeClientProfile);
        const targetLufs = args.target_lufs ?? profile?.audio?.targetLufs ?? -14;
        const duckingDb = args.ducking_db ?? profile?.audio?.musicDuckingDb ?? -16;

        const clipProbe = await sendCommand(
          buildScript(`
            var seq = app.project.activeSequence;
            if (!seq) return __error("Nenhuma sequência ativa.");
            if (${args.dialogue_audio_track_index} >= seq.audioTracks.numTracks) return __error("Faixa de áudio de diálogo inválida.");
            var tr = seq.audioTracks[${args.dialogue_audio_track_index}];
            if (${args.dialogue_clip_index} >= tr.clips.numItems) return __error("Índice de clipe de diálogo inválido.");
            var cl = tr.clips[${args.dialogue_clip_index}];
            var mediaPath = cl.projectItem ? String(cl.projectItem.getMediaPath()) : "";
            return __result({
              mediaPath: mediaPath,
              sourceIn: __ticksToSeconds(cl.inPoint.ticks),
              sourceOut: __ticksToSeconds(cl.outPoint.ticks),
              timelineStart: __ticksToSeconds(cl.start.ticks)
            });
          `),
          ctx.bridgeOptions,
        );
        if (!clipProbe.success || !clipProbe.data) {
          throw new Error(clipProbe.error || "Não foi possível ler o clipe de diálogo.");
        }
        const dClip = clipProbe.data as { mediaPath: string; sourceIn: number; sourceOut: number; timelineStart: number };
        if (!dClip.mediaPath) {
          throw new Error("Clipe de diálogo não possui arquivo físico em disco.");
        }

        const audioJob = await ctx.queue.enqueue<{
          integratedLufs: number;
          recommendedGainDb: number;
          speechIntervals: Array<{ start: number; end: number }>;
        }>("cpu", "audio_lufs_and_envelope", {
          mediaPath: validateSafeLocalMediaPath(dClip.mediaPath),
          startSeconds: dClip.sourceIn,
          endSeconds: dClip.sourceOut,
          targetLufs,
        });

        // Apply gain adjustment + optional music ducking keyframes
        const intervalsJson = JSON.stringify(audioJob.speechIntervals);
        const musicTrack = args.music_audio_track_index !== undefined ? args.music_audio_track_index : -1;
        // Premiere Volume Level maps +15 dB = 1.0 and 0 dB = 10^(-15/20) ~= 0.17782794
        const dialogueLevel = dbToPremiereLevel(audioJob.recommendedGainDb);
        const musicBaseLevel = dbToPremiereLevel(0);
        const musicDuckLevel = dbToPremiereLevel(duckingDb);

        const applyRes = await sendCommand(
          buildScript(`
            function __findMainVolumeLevelProp(clip) {
              if (!clip || !clip.components) return null;
              for (var i = 0; i < clip.components.numItems; i++) {
                var comp = clip.components[i];
                var mn = String(comp.matchName || "").toLowerCase();
                var dn = String(comp.displayName || "").toLowerCase();
                // Explicitly exclude "Channel Volume" (which only adjusts L/R separately on stereo clips!)
                if (dn.indexOf("channel") !== -1 || dn.indexOf("canal") !== -1 || mn.indexOf("channel") !== -1) continue;
                var isMainVolume = (dn === "volume" || dn === "volumen" || mn.indexOf("internal volume") === 0 || mn === "audiovolume" || mn === "ae.adbe volume");
                if (!isMainVolume) continue;
                for (var p = 0; p < comp.properties.numItems; p++) {
                  var prop = comp.properties[p];
                  var pn = String(prop.displayName || "").toLowerCase();
                  if (pn === "level" || pn === "nível" || pn === "nivel") return prop;
                }
                if (comp.properties.numItems > 1) return comp.properties[1];
              }
              return null;
            }
            function __makeTime(sec) {
              var t = new Time();
              t.seconds = sec;
              return t;
            }
            function __setAudioKey(prop, sec, val) {
              var t = __makeTime(sec);
              try { prop.addKey(t); } catch (ae) {}
              try { prop.setValueAtKey(t, val, 1); }
              catch (se) { prop.setValueAtTime(t, val, 1); }
            }

            var seq = app.project.activeSequence;
            if (!seq) return __error("Nenhuma sequência ativa.");
            if (${args.dialogue_audio_track_index} >= seq.audioTracks.numTracks) return __error("Faixa de áudio de diálogo inválida.");
            var dTrack = seq.audioTracks[${args.dialogue_audio_track_index}];
            if (!dTrack || ${args.dialogue_clip_index} >= dTrack.clips.numItems) return __error("Clipe de diálogo não encontrado.");
            var dClip = dTrack.clips[${args.dialogue_clip_index}];
            if (!dClip) return __error("Clipe de diálogo inválido.");
            var gainApplied = false;
            var dLvl = __findMainVolumeLevelProp(dClip);
            if (dLvl) {
              dLvl.setValue(${dialogueLevel}, true);
              gainApplied = true;
            }

            var duckKeyframes = 0;
            if (${musicTrack} >= 0 && ${musicTrack} < seq.audioTracks.numTracks) {
              var mTrack = seq.audioTracks[${musicTrack}];
              var intervals = ${intervalsJson};
              for (var c = 0; c < mTrack.clips.numItems; c++) {
                var mc = mTrack.clips[c];
                var mStart = __ticksToSeconds(mc.start.ticks);
                var mEnd = __ticksToSeconds(mc.end.ticks);
                var mDur = Math.max(0, mEnd - mStart);
                var mIn = __ticksToSeconds(mc.inPoint.ticks);
                var lvl = __findMainVolumeLevelProp(mc);
                if (!lvl) continue;
                lvl.setTimeVarying(true);
                for (var s = 0; s < intervals.length; s++) {
                  var tlA = ${dClip.timelineStart} + (intervals[s].start - ${dClip.sourceIn});
                  var tlB = ${dClip.timelineStart} + (intervals[s].end - ${dClip.sourceIn});
                  if (tlB <= mStart || tlA >= mEnd) continue;
                  var relStart = Math.max(0, tlA - mStart);
                  var relEnd = Math.min(mDur, tlB - mStart);
                  if (relEnd - relStart < 0.02) continue;
                  var k1 = mIn + Math.max(0, relStart - 0.18);
                  var k2 = mIn + relStart;
                  var k3 = mIn + relEnd;
                  var k4 = mIn + Math.min(mDur, relEnd + 0.25);
                  try {
                    if (k2 - k1 >= 0.02) { __setAudioKey(lvl, k1, ${musicBaseLevel}); duckKeyframes++; }
                    __setAudioKey(lvl, k2, ${musicDuckLevel}); duckKeyframes++;
                    if (k3 - k2 >= 0.02) { __setAudioKey(lvl, k3, ${musicDuckLevel}); duckKeyframes++; }
                    if (k4 - k3 >= 0.02) { __setAudioKey(lvl, k4, ${musicBaseLevel}); duckKeyframes++; }
                  } catch (ke) {}
                }
              }
            }
            return __result({ dialogueGainApplied: gainApplied, musicDuckKeyframesWritten: duckKeyframes });
          `),
          ctx.bridgeOptions,
        );

        if (!applyRes.success) {
          throw new Error(applyRes.error || "Falha ao aplicar ganho/ducking no Premiere.");
        }

        return jsonReply({
          ok: true,
          measuredLufs: audioJob.integratedLufs,
          targetLufs,
          appliedGainDb: audioJob.recommendedGainDb,
          speechSegments: audioJob.speechIntervals.length,
          premiereResult: applyRes.data ?? null,
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 8. super_beat_sync
  server.registerTool(
    "super_beat_sync",
    {
      title: "Local Musical Beat Detection & Sequence Markers",
      description:
        "Detects musical beats and BPM locally on the CPU queue and places beat markers onto the active Premiere sequence so cuts/montages lock tightly to the rhythm.",
      inputSchema: z.object({
        audio_track_index: z.number().int().min(0).default(0),
        clip_index: z.number().int().min(0).default(0),
        every_nth_beat: z.number().int().min(1).max(16).default(1).describe("Use 2 or 4 to mark only strong bar beats"),
        write_sequence_markers: z.boolean().default(true),
      }),
    },
    async (args) => {
      try {
        const probe = await sendCommand(
          buildScript(`
            var seq = app.project.activeSequence;
            if (!seq) return __error("Nenhuma sequência ativa.");
            if (${args.audio_track_index} >= seq.audioTracks.numTracks) return __error("Faixa de áudio inválida.");
            var tr = seq.audioTracks[${args.audio_track_index}];
            if (!tr || ${args.clip_index} >= tr.clips.numItems) return __error("Clipe de música não encontrado na faixa indicada.");
            var cl = tr.clips[${args.clip_index}];
            if (!cl || !cl.projectItem) return __error("Clipe de música sem arquivo de mídia associado.");
            return __result({
              mediaPath: String(cl.projectItem.getMediaPath()),
              sourceIn: __ticksToSeconds(cl.inPoint.ticks),
              sourceOut: __ticksToSeconds(cl.outPoint.ticks),
              timelineStart: __ticksToSeconds(cl.start.ticks)
            });
          `),
          ctx.bridgeOptions,
        );
        if (!probe.success || !probe.data) throw new Error(probe.error || "Falha ao ler clipe de áudio.");
        const mClip = probe.data as { mediaPath: string; sourceIn: number; sourceOut: number; timelineStart: number };

        const beatJob = await ctx.queue.enqueue<{ bpm: number; beatOffsetsSeconds: number[] }>("cpu", "beat_detect", {
          mediaPath: validateSafeLocalMediaPath(mClip.mediaPath),
          startSeconds: mClip.sourceIn,
          endSeconds: mClip.sourceOut,
        });

        const selectedBeats = beatJob.beatOffsetsSeconds
          .filter((_, idx) => idx % args.every_nth_beat === 0)
          .slice(0, 250)
          .map((offset) => Math.round((mClip.timelineStart + offset) * 1000) / 1000);

        let markersAdded = 0;
        if (args.write_sequence_markers && selectedBeats.length > 0) {
          const beatsJson = JSON.stringify(selectedBeats);
          const mkRes = await sendCommand(
            buildScript(`
              var seq = app.project.activeSequence;
              if (!seq) return __error("Nenhuma sequência ativa.");
              var beats = ${beatsJson};
              var count = 0;
              for (var i = 0; i < beats.length; i++) {
                var m = seq.markers.createMarker(beats[i]);
                if (m) { m.name = "Beat " + (i + 1); count++; }
              }
              return __result({ markersCreated: count });
            `),
            ctx.bridgeOptions,
          );
          if (!mkRes.success) {
            throw new Error(mkRes.error || "Falha ao gravar marcadores de batida.");
          }
          markersAdded = Number((mkRes.data as { markersCreated?: number })?.markersCreated ?? 0);
        }

        return jsonReply({
          ok: true,
          estimatedBpm: beatJob.bpm,
          totalBeatsDetected: beatJob.beatOffsetsSeconds.length,
          selectedTimelineBeats: selectedBeats,
          markersWrittenToSequence: markersAdded,
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 9. super_client_profile
  server.registerTool(
    "super_client_profile",
    {
      title: "Client Style Profiles Manager",
      description:
        "Manages reusable per-client editing presets (caption style, words per cue, colors, silence-cut thresholds, zoom cadence, LUFS & ducking) stored locally outside Git in Documents/PremiereSuperMCP/profiles/ — eliminating repeated prompt tokens.",
      inputSchema: z.object({
        action: z.enum(["list", "get", "set_active", "save", "delete"]),
        profile_id: z.string().optional(),
        profile: z.record(z.string(), z.unknown()).optional().describe("Full ClientStyleProfile JSON when action='save'"),
      }),
    },
    async (args) => {
      try {
        if (args.action === "list") {
          return jsonReply({ ok: true, ...listClientProfiles() });
        }
        if (args.action === "get") {
          const p = getClientProfile(args.profile_id);
          return jsonReply({ ok: Boolean(p), profile: p });
        }
        if (args.action === "set_active") {
          if (!args.profile_id) throw new Error("Passe profile_id para ativar um perfil.");
          const p = getClientProfile(args.profile_id);
          if (!p) throw new Error(`Perfil '${args.profile_id}' não encontrado em Documents/PremiereSuperMCP/profiles.`);
          updateBridgeConfig({ activeClientProfile: p.id });
          return jsonReply({ ok: true, activeProfileId: p.id, profile: p });
        }
        if (args.action === "save") {
          if (!args.profile) throw new Error("Passe o objeto 'profile' para salvar.");
          const saved = saveClientProfile(args.profile as unknown as ClientStyleProfile, true);
          return jsonReply({ ok: true, saved });
        }
        if (args.action === "delete") {
          if (!args.profile_id) throw new Error("Passe profile_id para remover.");
          const deleted = deleteClientProfile(args.profile_id);
          return jsonReply({ ok: true, deleted });
        }
        return jsonReply({ ok: false, error: "Ação inválida" }, true);
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 10. super_27_standby
  server.registerTool(
    "super_27_standby",
    {
      title: "Premiere 27.0 Standby Features (ClipSpeed & MogrtText)",
      description:
        "Premiere Pro 27.0 native features kept in automatic standby while you use Premiere 26.5: 'clip_speed' uses 27.0's native ClipSpeed (speed, reverse, maintain audio pitch, ripple) when running on 27.0+, or offers a local FFmpeg NVENC retimed clip fallback on 26.5 when fallback_ffmpeg_26=true; 'probe' checks live 27.0 unlock status.",
      inputSchema: z.object({
        action: z.enum(["probe", "clip_speed"]).default("probe"),
        speed_multiplier: z.number().min(0.1).max(20).default(1.5).describe("e.g. 2.0 for 200% speed, 0.5 for 50% slow-mo"),
        reverse: z.boolean().default(false),
        maintain_audio_pitch: z.boolean().default(true),
        ripple_edit: z.boolean().default(false),
        fallback_ffmpeg_26: z.boolean().default(false).describe("On Premiere 26.5, render a high-quality pitch-preserved retimed clip locally via FFmpeg and replace on timeline"),
        node_id: z.string().optional(),
        clip_name: z.string().optional(),
        video_track_index: z.number().int().min(0).optional(),
        clip_index: z.number().int().min(0).optional(),
      }),
    },
    async (args) => {
      try {
        const caps = await probePremiereCapabilities(ctx.bridgeOptions, ctx.uxpBridge);
        if (args.action === "probe") {
          return jsonReply({
            ok: true,
            premiereVersion: caps.uxp.hostVersion ?? caps.cep.premiereVersion,
            standby27: caps.uxp.standby27_0,
            message: caps.uxp.standby27_0.unlocked
              ? "Premiere 27.0+ detectado! ClipSpeed e MogrtText estão ATIVOS nativamente."
              : "Premiere 26.x detectado: APIs exclusivas do 27.0 estão em STANDBY seguro (serão desbloqueadas sozinhas ao abrir o projeto no Premiere 27.0).",
          });
        }

        // Native 27.0 ClipSpeed execution!
        if (caps.uxp.connected && caps.uxp.standby27_0.clipSpeed && ctx.uxpBridge) {
          const res27 = await ctx.uxpBridge.request("super.speed27.set", {
            speed: args.speed_multiplier,
            reverse: args.reverse,
            maintainAudioPitch: args.maintain_audio_pitch,
            rippleEdit: args.ripple_edit,
          });
          return jsonReply({
            ok: true,
            modeUsed: "premiere_27_native_clipspeed",
            result: res27,
          });
        }

        if (!args.fallback_ffmpeg_26) {
          return jsonReply({
            ok: false,
            standby: true,
            premiereVersion: caps.uxp.hostVersion ?? caps.cep.premiereVersion,
            message:
              "ClipSpeed nativo está em STANDBY aguardando Premiere 27.0 (o Premiere 26.5 não possui setter público de velocidade). Para aplicar a mudança de velocidade agora no 26.5 via render local rápido na RTX 5060, chame novamente com fallback_ffmpeg_26: true.",
          });
        }

        const clip = await resolveTimelineClipInfo(ctx.bridgeOptions, {
          nodeId: args.node_id,
          clipName: args.clip_name,
          videoTrackIndex: args.video_track_index,
          clipIndex: args.clip_index,
        });

        const retimeJob = await ctx.queue.enqueue<{ outputPath: string; durationSeconds: number }>("gpu", "ffmpeg_retime", {
          mediaPath: validateSafeLocalMediaPath(clip.mediaPath),
          startSeconds: clip.sourceInSeconds,
          endSeconds: clip.sourceOutSeconds,
          speedMultiplier: args.speed_multiplier,
          reverse: args.reverse,
          maintainPitch: args.maintain_audio_pitch,
        });

        const outEsc = escapeForExtendScript(retimeJob.outputPath);
        const clipNodeEsc = escapeForExtendScript(clip.nodeId);
        const repRes = await sendCommand(
          buildScript(`
            var seq = app.project.activeSequence;
            if (!seq) return __error("Nenhuma sequência ativa.");
            var root = app.project.rootItem;
            var beforeIds = {};
            for (var b = 0; b < root.children.numItems; b++) {
              beforeIds[String(root.children[b].nodeId)] = true;
            }
            app.project.importFiles(["${outEsc}"], true, root, false);
            var imported = null;
            for (var m = 0; m < root.children.numItems; m++) {
              var cand = root.children[m];
              if (cand && !beforeIds[String(cand.nodeId)]) {
                imported = cand;
                break;
              }
            }
            if (!imported) return __error("Falha ao importar o clipe retimed no Premiere.");

            var vTrack = seq.videoTracks[${clip.videoTrackIndex}];
            var orig = null;
            for (var c = 0; c < vTrack.clips.numItems; c++) {
              if (String(vTrack.clips[c].nodeId) === "${clipNodeEsc}") {
                orig = vTrack.clips[c];
                break;
              }
            }
            if (!orig) return __error("Clipe original não encontrado na timeline para substituição.");
            orig.remove(false, true);
            vTrack.overwriteClip(imported, ${clip.timelineStartSeconds});
            return __result({ replacedWith: String(imported.name) });
          `),
          ctx.bridgeOptions,
        );

        if (!repRes.success) {
          throw new Error(repRes.error || "Falha ao substituir o clipe retimed na timeline.");
        }

        return jsonReply({
          ok: true,
          modeUsed: "ffmpeg_local_nvenc_fallback_for_26_5",
          retimedFile: retimeJob.outputPath,
          newDurationSeconds: retimeJob.durationSeconds,
          premiereResult: repRes.data ?? null,
        });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  // 11. super_queue
  server.registerTool(
    "super_queue",
    {
      title: "Local GPU/CPU Queue & Hardware Profile Controller",
      description:
        "Inspects active and queued local GPU/CPU tasks, cancels a running job, or switches the hardware optimization profile ('auto', 'rtx_8gb', 'low_vram', 'cpu_only').",
      inputSchema: z.object({
        action: z.enum(["status", "cancel", "set_hardware_profile"]).default("status"),
        job_id: z.string().optional(),
        hardware_profile: z.enum(["auto", "rtx_8gb", "low_vram", "cpu_only"]).optional(),
      }),
    },
    async (args) => {
      try {
        if (args.action === "cancel") {
          if (!args.job_id) throw new Error("Informe job_id para cancelar.");
          return jsonReply({ ok: true, cancelled: ctx.queue.cancel(args.job_id) });
        }
        if (args.action === "set_hardware_profile") {
          if (!args.hardware_profile) throw new Error("Informe hardware_profile.");
          const updated = updateBridgeConfig({ hardwareProfile: args.hardware_profile as HardwareProfileName });
          return jsonReply({
            ok: true,
            hardwareProfile: updated.hardwareProfile,
            queue: ctx.queue.getStatus(),
          });
        }
        return jsonReply({ ok: true, ...ctx.queue.getStatus() });
      } catch (err) {
        return jsonReply({ ok: false, error: (err as Error).message }, true);
      }
    },
  );
}
