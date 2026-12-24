import gc
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


def inject_nvidia_dll_paths() -> None:
    if os.name != "nt":
        return
    try:
        venv_nv = Path(__file__).resolve().parent / ".venv" / "Lib" / "site-packages" / "nvidia"
        if venv_nv.exists():
            dll_dirs = sorted({dll.parent for dll in venv_nv.rglob("*.dll")})
            for d in dll_dirs:
                os.environ["PATH"] = str(d) + os.pathsep + os.environ.get("PATH", "")
                if hasattr(os, "add_dll_directory"):
                    try:
                        os.add_dll_directory(str(d))
                    except Exception:
                        pass
    except Exception:
        pass


inject_nvidia_dll_paths()
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")


def emit_progress(pct: float, msg: str) -> None:
    payload = json.dumps({"pct": round(max(0.0, min(100.0, pct)), 1), "msg": msg}, ensure_ascii=False)
    sys.stdout.write(f"PROGRESS:{payload}\n")
    sys.stdout.flush()


def emit_result(ok: bool, data: Optional[Dict[str, Any]] = None, error: Optional[str] = None) -> None:
    payload = {"ok": ok}
    if data is not None:
        payload["data"] = data
    if error is not None:
        payload["error"] = error
    sys.stdout.write(f"RESULT:{json.dumps(payload, ensure_ascii=False)}\n")
    sys.stdout.flush()


def network_paths_allowed() -> bool:
    return os.environ.get("SUPER_ALLOW_NETWORK_PATHS", "").strip().lower() in ("1", "true", "yes", "on")


def validate_local_media_path(raw_path: Any) -> str:
    s = str(raw_path or "").strip()
    if not s or len(s) > 4096:
        raise ValueError("Caminho de mídia vazio ou inválido.")
    if any(ch in s for ch in ("\x00", "\r", "\n")) or s.startswith("-"):
        raise ValueError("Caminho de mídia recusado: caracteres de controle ou prefixo inválido.")
    # Reject URLs and FFmpeg protocol schemes (http:, https:, rtsp:, concat:, subfile:, pipe:, file:, tcp:, etc.)
    # Single-letter Windows drive letters (C:\...) are permitted.
    if "://" in s or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]+:", s):
        raise ValueError("URLs e protocolos externos não são permitidos no FFmpeg; use apenas arquivos locais.")
    if (s.startswith("\\\\") or s.startswith("//")) and not network_paths_allowed():
        raise ValueError(
            "Caminhos de rede UNC estão bloqueados por padrão. Defina SUPER_ALLOW_NETWORK_PATHS=1 se você edita direto da rede."
        )
    p = Path(s).resolve(strict=False)
    p_str = str(p)
    if (p_str.startswith("\\\\") or p_str.startswith("//")) and not network_paths_allowed():
        raise ValueError(
            "Caminhos de rede UNC estão bloqueados por padrão. Defina SUPER_ALLOW_NETWORK_PATHS=1 se você edita direto da rede."
        )
    if not p.exists() or not p.is_file():
        raise FileNotFoundError(f"Arquivo de mídia local não encontrado: {p_str}")
    return p_str


def _safe_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    s = str(val).strip()
    if not s or s.upper() == "N/A":
        return None
    try:
        f = float(s)
        return f if math.isfinite(f) else None
    except ValueError:
        return None


def _parse_frame_rate(rate_str: Any) -> Optional[float]:
    if rate_str is None:
        return None
    s = str(rate_str).strip()
    if not s or s.upper() == "N/A":
        return None
    if "/" in s:
        num_s, den_s = s.split("/", 1)
        num = _safe_float(num_s)
        den = _safe_float(den_s)
        if num is None or den is None or den <= 0.0 or num <= 0.0:
            return None
        return num / den
    val = _safe_float(s)
    return val if (val is not None and val > 0.0) else None


def _start_stderr_drain(proc: subprocess.Popen) -> Tuple[List[str], Optional[threading.Thread]]:
    chunks: List[str] = []
    if proc.stderr is None:
        return chunks, None

    def _drain() -> None:
        total = 0
        try:
            assert proc.stderr is not None
            while True:
                data = proc.stderr.read(4096)
                if not data:
                    break
                text = data.decode("utf-8", errors="replace") if isinstance(data, (bytes, bytearray)) else str(data)
                if total < 16_384:
                    chunks.append(text[: 16_384 - total])
                    total += len(text)
        except Exception:
            pass

    t = threading.Thread(target=_drain, daemon=True)
    t.start()
    return chunks, t


def probe_media_duration(media_path: str) -> float:
    safe_path = validate_local_media_path(media_path)
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-show_entries",
        "format=duration",
        "-of",
        "json",
        "-i",
        safe_path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    info = json.loads(res.stdout)
    dur = _safe_float(info.get("format", {}).get("duration"))
    return dur if (dur is not None and dur > 0.0) else 0.0


def probe_audio_stream(media_path: str) -> Tuple[bool, int]:
    safe_path = validate_local_media_path(media_path)
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=codec_type,sample_rate",
        "-of",
        "json",
        "-i",
        safe_path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        return False, 48000
    try:
        info = json.loads(res.stdout)
    except Exception:
        return False, 48000
    streams = info.get("streams") or []
    if not streams:
        return False, 48000
    sr = _safe_float(streams[0].get("sample_rate"))
    return True, int(sr) if (sr is not None and sr > 0) else 48000


def probe_video_stream(media_path: str) -> Tuple[int, int, float, float]:
    safe_path = validate_local_media_path(media_path)
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate,avg_frame_rate,duration:stream_tags=rotate:stream_side_data=rotation:format=duration",
        "-of",
        "json",
        "-i",
        safe_path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    info = json.loads(res.stdout)
    streams = info.get("streams") or []
    if not streams:
        raise RuntimeError("Nenhuma stream de vídeo encontrada no arquivo.")
    st = streams[0]
    w = int(_safe_float(st.get("width")) or 1920)
    h = int(_safe_float(st.get("height")) or 1080)
    # Match FFmpeg's automatic display-matrix / tag rotation on decoded frames (e.g. vertical iPhone .MOV/-90°)
    rot_raw = (st.get("tags") or {}).get("rotate")
    if rot_raw is None:
        for sd in st.get("side_data_list") or []:
            if isinstance(sd, dict) and sd.get("rotation") is not None:
                rot_raw = sd.get("rotation")
                break
    rot_val = _safe_float(rot_raw)
    if rot_val is not None and abs(int(round(rot_val))) % 360 in (90, 270):
        w, h = h, w
    fps = _parse_frame_rate(st.get("r_frame_rate")) or _parse_frame_rate(st.get("avg_frame_rate")) or 30.0
    dur = _safe_float(st.get("duration"))
    if dur is None or dur <= 0.0:
        dur = _safe_float(info.get("format", {}).get("duration")) or 0.0
    return w, h, fps, dur


def create_onnx_session(model_path: Path, profile_settings: Dict[str, Any]):
    import onnxruntime as ort

    available = ort.get_available_providers()
    wanted = profile_settings.get("onnxProviders") or ["CUDAExecutionProvider", "CPUExecutionProvider"]
    providers = [p for p in wanted if p in available]
    if not providers:
        providers = ["CPUExecutionProvider"]

    sess_opts = ort.SessionOptions()
    sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess_opts.intra_op_num_threads = min(8, max(2, (os.cpu_count() or 4) // 2))

    # Avoid greedy VRAM pre-allocation on CUDA so Premiere Pro keeps smooth playback
    provider_list: List[Any] = []
    for p in providers:
        if p == "CUDAExecutionProvider":
            provider_list.append(
                (
                    "CUDAExecutionProvider",
                    {
                        "arena_extend_strategy": "kSameAsRequested",
                        "cudnn_conv_algo_search": "HEURISTIC",
                    },
                )
            )
        else:
            provider_list.append(p)

    try:
        session = ort.InferenceSession(str(model_path), sess_options=sess_opts, providers=provider_list)
    except Exception:
        session = ort.InferenceSession(str(model_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])
    return session


def build_region_weight_mask(h: int, w: int, region_hint: str):
    import cv2
    import numpy as np

    if region_hint not in ("left", "right", "center"):
        return None
    mask = np.zeros((h, w), dtype=np.float32)
    if region_hint == "left":
        mask[:, : int(w * 0.6)] = 1.0
    elif region_hint == "right":
        mask[:, int(w * 0.4) :] = 1.0
    elif region_hint == "center":
        mask[:, int(w * 0.2) : int(w * 0.8)] = 1.0
    blur_k = max(31, (w // 8) | 1)
    return cv2.GaussianBlur(mask, (blur_k, blur_k), 0)


def postprocess_alpha(alpha_u8, expand_px: float, feather_px: float):
    import cv2
    import numpy as np

    out = alpha_u8
    px = int(round(expand_px))
    if px != 0:
        k_size = abs(px) * 2 + 1
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_size, k_size))
        out = cv2.dilate(out, kernel, iterations=1) if px > 0 else cv2.erode(out, kernel, iterations=1)
    f_px = int(round(feather_px))
    if f_px > 0:
        k_blur = f_px * 2 + 1
        out = cv2.GaussianBlur(out, (k_blur, k_blur), 0)
    return np.clip(out, 0, 255).astype(np.uint8)


def task_ai_mask(req: Dict[str, Any]) -> Dict[str, Any]:
    import cv2
    import numpy as np

    t0 = time.time()
    ws = Path(req["workspaceDir"])
    profile = req["profileSettings"]
    args = req["args"]

    media_path = validate_local_media_path(args["mediaPath"])
    mode = str(args.get("mode") or "human_matting")
    start_s = float(args.get("startSeconds") or 0.0)
    end_s = float(args.get("endSeconds") or 0.0)
    region_hint = str(args.get("regionHint") or "full")
    feather_px = float(args.get("featherPx") or 2.0)
    expand_px = float(args.get("expandContractPx") or 0.0)

    orig_w, orig_h, src_fps, total_dur = probe_video_stream(media_path)
    if end_s <= start_s:
        end_s = total_dur if total_dur > start_s else start_s + 5.0
    clip_dur = max(0.1, end_s - start_s)

    # Bound internal inference resolution to 1080p max (keeps VRAM <500 MB and scales cleanly to 4K via Track Matte)
    proc_w, proc_h = orig_w, orig_h
    if max(orig_w, orig_h) > 1920:
        scale = 1920.0 / float(max(orig_w, orig_h))
        proc_w = max(2, int(round(orig_w * scale / 2.0) * 2))
        proc_h = max(2, int(round(orig_h * scale / 2.0) * 2))
    else:
        proc_w = max(2, (orig_w // 2) * 2)
        proc_h = max(2, (orig_h // 2) * 2)

    fps = float(args.get("fps") or src_fps or 30.0)
    total_frames = max(1, int(round(clip_dur * fps)))

    models_dir = ws / "models"
    masks_dir = ws / "outputs" / "masks"
    masks_dir.mkdir(parents=True, exist_ok=True)
    stem = re.sub(r"[^a-zA-Z0-9_-]+", "_", Path(media_path).stem)[:40]
    out_path = masks_dir / f"mask_{mode}_{stem}_{int(time.time())}.mp4"

    if mode == "human_matting":
        model_file = models_dir / "rvm_mobilenetv3_fp32.onnx"
    else:
        seg_name = str(profile.get("objectSegModel") or "isnet-general-use.onnx")
        model_file = models_dir / seg_name
        if not model_file.exists():
            model_file = models_dir / "u2netp.onnx"

    if not model_file.exists():
        raise RuntimeError(f"Modelo ONNX não encontrado: {model_file.name}. Execute download_models.py.")

    emit_progress(5, f"Carregando modelo {model_file.name}...")
    session = create_onnx_session(model_file, profile)
    active_provider = session.get_providers()[0]

    decode_cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        "-to",
        f"{end_s:.4f}",
        "-i",
        media_path,
        "-vf",
        f"fps={fps:.6f},scale={proc_w}:{proc_h}",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
    ]

    preferred_enc = str(profile.get("ffmpegVideoEncoder") or "libx264")
    # NVENC enforces a minimum frame size (~256x144 on modern GPUs); fall back to libx264 for tiny clips
    if preferred_enc == "h264_nvenc" and (proc_w < 256 or proc_h < 144):
        preferred_enc = "libx264"

    def open_encoder(enc_name: str):
        enc_args = (
            ["-c:v", "h264_nvenc", "-preset", "p3", "-cq", "18"]
            if enc_name == "h264_nvenc"
            else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "17"]
        )
        cmd = [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-s",
            f"{proc_w}x{proc_h}",
            "-r",
            f"{fps:.4f}",
            "-i",
            "pipe:0",
            *enc_args,
            "-pix_fmt",
            "yuv420p",
            str(out_path),
        ]
        return subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

    encoder_used = preferred_enc
    enc_proc = open_encoder(encoder_used)
    enc_stderr, enc_thread = _start_stderr_drain(enc_proc)
    dec_proc = subprocess.Popen(decode_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    dec_stderr, dec_thread = _start_stderr_drain(dec_proc)

    frame_bytes = proc_w * proc_h * 3
    region_weight = build_region_weight_mask(proc_h, proc_h if proc_w == proc_h else proc_w, region_hint)

    # RVM recurrent states
    rec = [np.zeros([1, 1, 1, 1], dtype=np.float32) for _ in range(4)]
    ds_ratio = np.array(
        [float(profile.get("rvmDownsample1080p") or 0.3)],
        dtype=np.float32,
    )
    prev_alpha_f: Optional[Any] = None
    in_name_0 = session.get_inputs()[0].name
    in_shape_0 = session.get_inputs()[0].shape

    frames_done = 0
    try:
        while True:
            raw = dec_proc.stdout.read(frame_bytes) if dec_proc.stdout else b""
            if not raw or len(raw) < frame_bytes:
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape((proc_h, proc_w, 3))

            if mode == "human_matting":
                src = (frame.astype(np.float32) / 255.0).transpose(2, 0, 1)[None, ...]
                _, pha, r1o, r2o, r3o, r4o = session.run(
                    None,
                    {
                        "src": src,
                        "r1i": rec[0],
                        "r2i": rec[1],
                        "r3i": rec[2],
                        "r4i": rec[3],
                        "downsample_ratio": ds_ratio,
                    },
                )
                rec = [r1o, r2o, r3o, r4o]
                alpha_f = pha[0, 0]
            else:
                target_sz = int(in_shape_0[2]) if isinstance(in_shape_0[2], int) and in_shape_0[2] > 0 else 1024
                resized = cv2.resize(frame, (target_sz, target_sz), interpolation=cv2.INTER_LINEAR)
                inp = resized.astype(np.float32) / 255.0
                inp = (inp - 0.5) / 1.0
                inp = inp.transpose(2, 0, 1)[None, ...]
                outs = session.run(None, {in_name_0: inp})
                pred = outs[0][0, 0]
                p_min, p_max = float(pred.min()), float(pred.max())
                norm = (pred - p_min) / max(1e-5, p_max - p_min)
                alpha_f = cv2.resize(norm, (proc_w, proc_h), interpolation=cv2.INTER_LINEAR)
                if prev_alpha_f is not None:
                    alpha_f = 0.78 * alpha_f + 0.22 * prev_alpha_f
                prev_alpha_f = alpha_f

            if region_weight is not None:
                alpha_f = alpha_f * region_weight

            alpha_u8 = np.clip(alpha_f * 255.0, 0, 255).astype(np.uint8)
            alpha_u8 = postprocess_alpha(alpha_u8, expand_px, feather_px)

            try:
                assert enc_proc.stdin is not None
                enc_proc.stdin.write(alpha_u8.tobytes())
            except BrokenPipeError:
                # NVENC fallback to libx264 on first frame if GPU encoder session refused
                if encoder_used == "h264_nvenc" and frames_done == 0:
                    if enc_proc.stdin:
                        try:
                            enc_proc.stdin.close()
                        except Exception:
                            pass
                    enc_proc.wait()
                    if enc_thread:
                        enc_thread.join(timeout=2.0)
                    encoder_used = "libx264"
                    enc_proc = open_encoder(encoder_used)
                    enc_stderr, enc_thread = _start_stderr_drain(enc_proc)
                    assert enc_proc.stdin is not None
                    enc_proc.stdin.write(alpha_u8.tobytes())
                else:
                    raise

            frames_done += 1
            if frames_done % 12 == 0 or frames_done == total_frames:
                pct = min(96.0, 8.0 + (frames_done / float(total_frames)) * 88.0)
                emit_progress(pct, f"Gerando máscara IA ({frames_done}/{total_frames} frames • {active_provider})")
    finally:
        if dec_proc.stdout:
            dec_proc.stdout.close()
        dec_rc = dec_proc.wait()
        if dec_thread:
            dec_thread.join(timeout=5.0)
        if enc_proc.stdin:
            try:
                enc_proc.stdin.close()
            except Exception:
                pass
        enc_rc = enc_proc.wait()
        if enc_thread:
            enc_thread.join(timeout=5.0)
        del session
        gc.collect()

    if dec_rc != 0:
        raise RuntimeError(f"FFmpeg decode falhou na máscara IA: {''.join(dec_stderr).strip() or dec_rc}")
    if enc_rc != 0:
        raise RuntimeError(f"FFmpeg encode falhou na máscara IA: {''.join(enc_stderr).strip() or enc_rc}")
    if frames_done == 0 or not out_path.exists():
        raise RuntimeError("Nenhum frame foi processado ao gerar a máscara IA.")

    return {
        "mattePath": str(out_path),
        "width": proc_w,
        "height": proc_h,
        "framesProcessed": frames_done,
        "fps": round(fps, 3),
        "providerUsed": active_provider,
        "encoderUsed": encoder_used,
        "elapsedSeconds": round(time.time() - t0, 2),
    }


def task_whisper_transcribe(req: Dict[str, Any]) -> Dict[str, Any]:
    import numpy as np
    from faster_whisper import WhisperModel

    ws = Path(req["workspaceDir"])
    profile = req["profileSettings"]
    args = req["args"]

    media_path = validate_local_media_path(args["mediaPath"])
    raw_lang = str(args.get("language") or "pt-BR")
    short_lang = raw_lang.split("-")[0].lower() if raw_lang else None
    requested_model = str(args.get("whisperModel") or "auto")
    if requested_model == "auto":
        requested_model = str(profile.get("whisperDefaultModel") or "small")

    start_s = args.get("startSeconds")
    end_s = args.get("endSeconds")
    whisper_cache = ws / "models" / "whisper"
    transcripts_dir = ws / "outputs" / "transcripts"
    transcripts_dir.mkdir(parents=True, exist_ok=True)

    # Decode directly to 16 kHz mono float32 PCM in memory via FFmpeg (supports all Premiere codecs, zero temp files)
    ff_cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        *(["-ss", f"{float(start_s):.4f}"] if start_s is not None else []),
        *(["-to", f"{float(end_s):.4f}"] if (start_s is not None and end_s is not None and float(end_s) > float(start_s)) else []),
        "-i",
        media_path,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "pipe:1",
    ]
    pcm_bytes = subprocess.run(ff_cmd, capture_output=True, check=True).stdout
    audio_np = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0

    device = "cuda" if str(profile.get("device", "")).startswith("cuda") else "cpu"
    compute_type = str(profile.get("whisperComputeType") or ("int8_float16" if device == "cuda" else "int8"))

    emit_progress(10, f"Carregando faster-whisper '{requested_model}' ({device}/{compute_type})...")
    try:
        model = WhisperModel(
            requested_model,
            device=device,
            compute_type=compute_type,
            download_root=str(whisper_cache),
        )
    except Exception:
        device = "cpu"
        compute_type = "int8"
        model = WhisperModel(
            requested_model,
            device="cpu",
            compute_type="int8",
            download_root=str(whisper_cache),
        )

    offset = float(start_s) if start_s is not None else 0.0
    words: List[Dict[str, Any]] = []

    try:
        segments, info = model.transcribe(
            audio_np,
            language=short_lang,
            word_timestamps=True,
            vad_filter=True,
            beam_size=3,
        )
        total_dur = max(1.0, float(getattr(info, "duration", 1.0) or 1.0))
        for seg in segments:
            if seg.words:
                for w in seg.words:
                    txt = (w.word or "").strip()
                    if txt:
                        words.append(
                            {
                                "text": txt,
                                "start": round(offset + float(w.start), 3),
                                "end": round(offset + float(w.end), 3),
                            }
                        )
            pct = min(95.0, 15.0 + (float(seg.end) / total_dur) * 80.0)
            emit_progress(pct, f"Transcrevendo áudio ({int(seg.end)}s / {int(total_dur)}s)")
        detected_lang = getattr(info, "language", short_lang) or short_lang or "pt"
    finally:
        del model
        gc.collect()

    out_json = transcripts_dir / f"whisper_{int(time.time())}.json"
    doc = {
        "engine": "faster_whisper",
        "model": requested_model,
        "device": device,
        "language": detected_lang,
        "words": words,
    }
    out_json.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")

    result: Dict[str, Any] = {
        "transcriptPath": str(out_json),
        "language": detected_lang,
        "wordCount": len(words),
        "deviceUsed": f"{device}:{compute_type}",
        "modelUsed": requested_model,
        "previewText": " ".join(w["text"] for w in words[:80]),
    }
    if args.get("returnWordsInline"):
        result["words"] = words
    return result


def task_face_reframe(req: Dict[str, Any]) -> Dict[str, Any]:
    import cv2
    import numpy as np
    from scipy.signal import savgol_filter

    ws = Path(req["workspaceDir"])
    args = req["args"]
    media_path = validate_local_media_path(args["mediaPath"])
    start_s = float(args.get("startSeconds") or 0.0)
    end_s = float(args.get("endSeconds") or 0.0)
    sample_fps = float(args.get("sampleFps") or 4.0)
    headroom_bias = float(args.get("headroomBias") or -0.04)
    target_aspect = str(args.get("targetAspect") or "9:16")

    orig_w, orig_h, _, total_dur = probe_video_stream(media_path)
    if end_s <= start_s:
        end_s = total_dur if total_dur > start_s else start_s + 5.0

    aspect_map = {"9:16": 9.0 / 16.0, "4:5": 4.0 / 5.0, "1:1": 1.0}
    tgt_ratio = aspect_map.get(target_aspect, 9.0 / 16.0)
    src_ratio = float(orig_w) / max(1.0, float(orig_h))
    seq_w = _safe_float(args.get("seqWidth"))
    seq_h = _safe_float(args.get("seqHeight"))
    if seq_w is not None and seq_w > 0 and seq_h is not None and seq_h > 0:
        recommended_scale = round(max(25.0, min(400.0, max(seq_w / float(orig_w), seq_h / float(orig_h)) * 100.0 * 1.02)), 1)
    else:
        recommended_scale = round(max(100.0, math.sqrt(max(1.0, src_ratio / tgt_ratio)) * 100.0 * 1.02), 1)

    det_scale = 640.0 / float(max(orig_w, orig_h))
    det_w = max(64, int(round(orig_w * det_scale / 2.0) * 2))
    det_h = max(64, int(round(orig_h * det_scale / 2.0) * 2))
    yunet_path = ws / "models" / "face_detection_yunet_2023mar.onnx"
    if not yunet_path.exists():
        raise RuntimeError("Modelo face_detection_yunet_2023mar.onnx não encontrado.")

    detector = cv2.FaceDetectorYN.create(str(yunet_path), "", (det_w, det_h), 0.6, 0.3, 50)

    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        "-to",
        f"{end_s:.4f}",
        "-i",
        media_path,
        "-vf",
        f"fps={sample_fps:.2f},scale={det_w}:{det_h}",
        "-pix_fmt",
        "bgr24",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    proc_stderr, proc_thread = _start_stderr_drain(proc)
    frame_bytes = det_w * det_h * 3

    xs: List[Optional[float]] = []
    ys: List[Optional[float]] = []
    detected_count = 0
    idx = 0
    try:
        while True:
            raw = proc.stdout.read(frame_bytes) if proc.stdout else b""
            if not raw or len(raw) < frame_bytes:
                break
            img = np.frombuffer(raw, dtype=np.uint8).reshape((det_h, det_w, 3))
            _, faces = detector.detect(img)
            if faces is not None and len(faces) > 0:
                # Pick largest confident face (active speaker foreground)
                best = max(faces, key=lambda f: float(f[2] * f[3]) * float(f[14]))
                cx = (float(best[0]) + float(best[2]) * 0.5) / float(det_w)
                cy = (float(best[1]) + float(best[3]) * 0.45) / float(det_h)
                xs.append(min(0.85, max(0.15, cx)))
                ys.append(min(0.85, max(0.15, cy)))
                detected_count += 1
            else:
                xs.append(None)
                ys.append(None)
            idx += 1
    finally:
        if proc.stdout:
            proc.stdout.close()
        proc_rc = proc.wait()
        if proc_thread:
            proc_thread.join(timeout=5.0)
    if proc_rc != 0:
        raise RuntimeError(f"FFmpeg falhou no face_reframe: {''.join(proc_stderr).strip() or proc_rc}")

    n = len(xs)
    if n == 0:
        return {
            "keyframes": [{"timeOffsetSeconds": 0.0, "normX": 0.5, "normY": 0.5, "scale": recommended_scale}],
            "facesDetectedRatio": 0.0,
            "recommendedScale": recommended_scale,
            "sourceWidth": orig_w,
            "sourceHeight": orig_h,
        }

    def fill_missing(arr: List[Optional[float]], default_val: float) -> np.ndarray:
        valid_idx = [i for i, v in enumerate(arr) if v is not None]
        if not valid_idx:
            return np.full(len(arr), default_val, dtype=np.float64)
        valid_vals = [float(arr[i]) for i in valid_idx]
        return np.interp(np.arange(len(arr)), valid_idx, valid_vals)

    x_arr = fill_missing(xs, 0.5)
    y_arr = fill_missing(ys, 0.5)

    if n >= 7:
        win = min(n if n % 2 == 1 else n - 1, 11)
        if win >= 5:
            x_arr = savgol_filter(x_arr, win, 2)
            y_arr = savgol_filter(y_arr, win, 2)

    # Deadzone filter + convert subject position to Premiere normalized Motion Position
    # Clamping strictly to [1 - half, half] guarantees zero black bars across all aspect ratios & scales.
    scale_factor = recommended_scale / 100.0
    if seq_w is not None and seq_w > 0 and seq_h is not None and seq_h > 0:
        half_w = 0.5 * (float(orig_w) * scale_factor) / seq_w
        half_h = 0.5 * (float(orig_h) * scale_factor) / seq_h
    else:
        half_w = 0.5 * (src_ratio / tgt_ratio) if src_ratio > tgt_ratio else 0.5
        half_h = 0.5 * (tgt_ratio / src_ratio) if tgt_ratio > src_ratio else 0.5

    keyframes: List[Dict[str, Any]] = []
    last_kx: Optional[float] = None
    last_ky: Optional[float] = None
    for i in range(n):
        t_off = round(i / sample_fps, 3)
        raw_x = 0.5 + (0.5 - float(x_arr[i])) * (2.0 * half_w)
        raw_y = 0.5 + (0.5 - float(y_arr[i]) - headroom_bias) * (2.0 * half_h)
        motion_x = float(np.clip(raw_x, 1.0 - half_w, half_w)) if half_w >= 0.5 else 0.5
        motion_y = float(np.clip(raw_y, 1.0 - half_h, half_h)) if half_h >= 0.5 else 0.5
        if last_kx is None or abs(motion_x - last_kx) > 0.022 or abs(motion_y - last_ky) > 0.022 or i == n - 1:
            keyframes.append(
                {
                    "timeOffsetSeconds": t_off,
                    "normX": round(motion_x, 4),
                    "normY": round(motion_y, 4),
                    "scale": recommended_scale,
                }
            )
            last_kx, last_ky = motion_x, motion_y

    return {
        "keyframes": keyframes,
        "facesDetectedRatio": round(detected_count / float(n), 3),
        "recommendedScale": recommended_scale,
        "sourceWidth": orig_w,
        "sourceHeight": orig_h,
    }


def task_silence_cut_segments(req: Dict[str, Any]) -> Dict[str, Any]:
    args = req["args"]
    media_path = validate_local_media_path(args["mediaPath"])
    start_s = float(args.get("startSeconds") or 0.0)
    end_s = float(args.get("endSeconds") or 0.0)
    noise_db = float(args.get("noiseDb") or -35.0)
    min_sil = float(args.get("minSilenceSeconds") or 0.4)
    pad = float(args.get("paddingSeconds") or 0.08)
    fps = float(args.get("fps") or 30.0)

    if end_s <= start_s:
        end_s = probe_media_duration(media_path)

    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        *(["-to", f"{end_s:.4f}"] if end_s > start_s else []),
        "-i",
        media_path,
        "-af",
        f"asetpts=PTS-STARTPTS,silencedetect=noise={noise_db}dB:d={min_sil}",
        "-f",
        "null",
        "-",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"FFmpeg silencedetect falhou (code {res.returncode})")
    log = res.stderr or ""

    total_rel = max(0.0, end_s - start_s)
    silences: List[Tuple[float, float]] = []
    open_start: Optional[float] = None
    for line in log.splitlines():
        ms = re.search(r"silence_start:\s*(-?[0-9]+(?:\.[0-9]+)?)", line)
        if ms:
            open_start = max(0.0, float(ms.group(1)))
            continue
        me = re.search(r"silence_end:\s*(-?[0-9]+(?:\.[0-9]+)?)", line)
        if me and open_start is not None:
            e = max(0.0, float(me.group(1)))
            cs = max(0.0, open_start + pad)
            ce = min(total_rel if total_rel > 0 else e, e - pad)
            if ce - cs >= 0.12:
                silences.append((cs, ce))
            open_start = None
    if open_start is not None and total_rel > open_start:
        cs = max(0.0, open_start + pad)
        ce = total_rel - pad
        if ce - cs >= 0.12:
            silences.append((cs, ce))

    def snap(t: float) -> float:
        return round(round(t * fps) / fps, 4)

    keep: List[Dict[str, float]] = []
    cursor = 0.0
    saved = 0.0
    for s_a, s_b in silences:
        if s_a > cursor + 0.08:
            keep.append({"sourceIn": snap(start_s + cursor), "sourceOut": snap(start_s + s_a)})
        saved += max(0.0, s_b - s_a)
        cursor = s_b
    if total_rel > cursor + 0.08:
        keep.append({"sourceIn": snap(start_s + cursor), "sourceOut": snap(start_s + total_rel)})

    return {
        "keepSegments": keep,
        "removedRangesCount": len(silences),
        "timeSavedSeconds": round(saved, 2),
    }


def task_audio_lufs_and_envelope(req: Dict[str, Any]) -> Dict[str, Any]:
    import numpy as np

    args = req["args"]
    media_path = validate_local_media_path(args["mediaPath"])
    start_s = float(args.get("startSeconds") or 0.0)
    end_s = float(args.get("endSeconds") or 0.0)
    target_lufs = float(args.get("targetLufs") or -14.0)

    cmd_lufs = [
        "ffmpeg",
        "-hide_banner",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        *(["-to", f"{end_s:.4f}"] if end_s > start_s else []),
        "-i",
        media_path,
        "-af",
        "ebur128=framelog=verbose",
        "-f",
        "null",
        "-",
    ]
    res = subprocess.run(cmd_lufs, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"FFmpeg ebur128 falhou (code {res.returncode})")
    matches = re.findall(r"I:\s*(-inf|-?[0-9.]+)\s*LUFS", res.stderr or "", re.IGNORECASE)
    raw_lufs = matches[-1].lower() if matches else ""
    if not raw_lufs or raw_lufs == "-inf":
        measured_lufs = -70.0
        gain_db = 0.0
    else:
        parsed_lufs = _safe_float(raw_lufs)
        if parsed_lufs is None or parsed_lufs <= -70.0:
            measured_lufs = -70.0
            gain_db = 0.0
        else:
            measured_lufs = parsed_lufs
            gain_db = round(max(-18.0, min(18.0, target_lufs - measured_lufs)), 2)

    # Speech envelope at 10 Hz from 8 kHz mono PCM
    sr = 8000
    cmd_pcm = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        *(["-to", f"{end_s:.4f}"] if end_s > start_s else []),
        "-i",
        media_path,
        "-ac",
        "1",
        "-ar",
        str(sr),
        "-f",
        "s16le",
        "pipe:1",
    ]
    pcm_res = subprocess.run(cmd_pcm, capture_output=True)
    if pcm_res.returncode != 0:
        err_txt = pcm_res.stderr.decode("utf-8", errors="replace").strip() if pcm_res.stderr else ""
        raise RuntimeError(err_txt or f"FFmpeg PCM decode falhou (code {pcm_res.returncode})")
    pcm_raw = pcm_res.stdout
    samples = np.frombuffer(pcm_raw, dtype=np.int16).astype(np.float32) / 32768.0
    win = sr // 10
    n_wins = len(samples) // max(1, win)
    intervals: List[Dict[str, float]] = []
    if n_wins > 0:
        rms = np.sqrt(np.mean(samples[: n_wins * win].reshape(n_wins, win) ** 2, axis=1))
        thresh = max(0.015, float(np.percentile(rms, 35)) * 1.6)
        active = rms > thresh
        in_seg = False
        seg_start = 0.0
        for i, flag in enumerate(active):
            t = start_s + i * 0.1
            if flag and not in_seg:
                in_seg = True
                seg_start = t
            elif not flag and in_seg:
                in_seg = False
                if t - seg_start >= 0.25:
                    intervals.append({"start": round(seg_start, 2), "end": round(t, 2)})
        if in_seg:
            intervals.append({"start": round(seg_start, 2), "end": round(start_s + n_wins * 0.1, 2)})

    # Merge intervals separated by < 0.45s so music doesn't pump between words
    merged: List[Dict[str, float]] = []
    for iv in intervals:
        if merged and iv["start"] - merged[-1]["end"] < 0.45:
            merged[-1]["end"] = iv["end"]
        else:
            merged.append(iv)

    return {
        "integratedLufs": round(measured_lufs, 2),
        "recommendedGainDb": gain_db,
        "speechIntervals": merged,
    }


def task_beat_detect(req: Dict[str, Any]) -> Dict[str, Any]:
    import numpy as np
    from scipy.signal import find_peaks

    args = req["args"]
    media_path = validate_local_media_path(args["mediaPath"])
    start_s = float(args.get("startSeconds") or 0.0)
    end_s = float(args.get("endSeconds") or 0.0)

    sr = 22050
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        *(["-to", f"{end_s:.4f}"] if end_s > start_s else []),
        "-i",
        media_path,
        "-ac",
        "1",
        "-ar",
        str(sr),
        "-f",
        "s16le",
        "pipe:1",
    ]
    pcm_res = subprocess.run(cmd, capture_output=True)
    if pcm_res.returncode != 0:
        err_txt = pcm_res.stderr.decode("utf-8", errors="replace").strip() if pcm_res.stderr else ""
        raise RuntimeError(err_txt or f"FFmpeg beat_detect PCM decode falhou (code {pcm_res.returncode})")
    pcm = pcm_res.stdout
    y = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    if len(y) < sr:
        return {"bpm": 120.0, "beatOffsetsSeconds": []}

    hop = 512
    win = 1024
    hann = np.hanning(win).astype(np.float32)
    n_frames = (len(y) - win) // hop
    mags = np.empty((n_frames, win // 2 + 1), dtype=np.float32)
    for i in range(n_frames):
        chunk = y[i * hop : i * hop + win] * hann
        mags[i] = np.abs(np.fft.rfft(chunk))

    diff = np.maximum(0.0, np.diff(np.log1p(mags * 10.0), axis=0))
    onset = np.mean(diff, axis=1)
    onset = onset / max(1e-6, float(np.max(onset)))

    fps_env = sr / float(hop)
    min_dist = max(1, int(round(fps_env * 0.28)))
    peaks, _ = find_peaks(onset, distance=min_dist, prominence=0.14)
    beat_times = [round(float(p) / fps_env, 3) for p in peaks]

    bpm = 120.0
    if len(beat_times) >= 4:
        ibis = np.diff(beat_times)
        valid = ibis[(ibis >= 0.28) & (ibis <= 1.2)]
        if len(valid) > 0:
            bpm = round(60.0 / float(np.median(valid)), 1)

    return {"bpm": bpm, "beatOffsetsSeconds": beat_times}


def task_ffmpeg_retime(req: Dict[str, Any]) -> Dict[str, Any]:
    ws = Path(req["workspaceDir"])
    profile = req["profileSettings"]
    args = req["args"]
    media_path = validate_local_media_path(args["mediaPath"])
    start_s = float(args.get("startSeconds") or 0.0)
    end_s = float(args.get("endSeconds") or 0.0)
    speed = max(0.1, min(20.0, float(args.get("speedMultiplier") or 1.5)))
    reverse = bool(args.get("reverse"))
    maintain_pitch = bool(args.get("maintainPitch", True))

    out_dir = ws / "outputs" / "audio"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"retime_{speed:.2f}x_{int(time.time())}.mp4"

    orig_w, orig_h, _, _ = probe_video_stream(media_path)
    v_filters = [f"setpts={1.0 / speed:.6f}*PTS"]
    if orig_w % 2 != 0 or orig_h % 2 != 0:
        v_filters.append("scale=trunc(iw/2)*2:trunc(ih/2)*2")
    if reverse:
        v_filters.insert(0, "reverse")

    has_audio, audio_sr = probe_audio_stream(media_path)
    audio_args: List[str]
    if has_audio:
        a_filters: List[str] = []
        if reverse:
            a_filters.append("areverse")
        if maintain_pitch:
            # Build chained atempo filters (each supports 0.5..2.0)
            rem = speed
            while rem > 2.0:
                a_filters.append("atempo=2.0")
                rem /= 2.0
            while rem < 0.5:
                a_filters.append("atempo=0.5")
                rem /= 0.5
            a_filters.append(f"atempo={rem:.4f}")
        else:
            a_filters.append(f"asetrate={audio_sr * speed:.2f}")
            a_filters.append(f"aresample={audio_sr}")
        audio_args = ["-af", ",".join(a_filters), "-c:a", "aac", "-b:a", "192k"]
    else:
        audio_args = ["-an"]

    enc = str(profile.get("ffmpegVideoEncoder") or "libx264")
    if enc == "h264_nvenc" and (orig_w < 256 or orig_h < 144):
        enc = "libx264"
    enc_flags = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "18"] if enc == "h264_nvenc" else ["-c:v", "libx264", "-preset", "fast", "-crf", "17"]

    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        *(["-to", f"{end_s:.4f}"] if end_s > start_s else []),
        "-i",
        media_path,
        "-vf",
        ",".join(v_filters),
        *audio_args,
        *enc_flags,
        str(out_file),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0 and enc == "h264_nvenc":
        # Fallback to libx264 (capture output so stdout RESULT: protocol stays clean)
        idx = cmd.index("h264_nvenc")
        cmd[idx : idx + 5] = ["libx264", "-preset", "fast", "-crf", "17"]
        res2 = subprocess.run(cmd, capture_output=True, text=True)
        if res2.returncode != 0:
            raise RuntimeError(res2.stderr or "FFmpeg retime (libx264 fallback) falhou")
    elif res.returncode != 0:
        raise RuntimeError(res.stderr or "FFmpeg retime falhou")

    _, _, _, new_dur = probe_video_stream(str(out_file))
    return {"outputPath": str(out_file), "durationSeconds": round(new_dur, 3)}


TASKS = {
    "ai_mask": task_ai_mask,
    "whisper_transcribe": task_whisper_transcribe,
    "face_reframe": task_face_reframe,
    "silence_cut_segments": task_silence_cut_segments,
    "audio_lufs_and_envelope": task_audio_lufs_and_envelope,
    "beat_detect": task_beat_detect,
    "ffmpeg_retime": task_ffmpeg_retime,
}


def main() -> int:
    try:
        raw_in = sys.stdin.read()
        if not raw_in.strip():
            emit_result(False, error="Payload vazio no worker.py")
            return 1
        req = json.loads(raw_in)
        task_name = str(req.get("task") or "")
        fn = TASKS.get(task_name)
        if not fn:
            emit_result(False, error=f"Tarefa local desconhecida: {task_name}")
            return 1
        data = fn(req)
        emit_result(True, data=data)
        return 0
    except Exception as exc:
        emit_result(False, error=str(exc))
        return 1


if __name__ == "__main__":
    sys.exit(main())
