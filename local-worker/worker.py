import gc
import json
import math
import os
import re
import subprocess
import sys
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
        "stream=width,height,r_frame_rate,duration:format=duration",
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
    w = int(st.get("width") or 1920)
    h = int(st.get("height") or 1080)
    rate_str = str(st.get("r_frame_rate") or "30/1")
    if "/" in rate_str:
        num, den = rate_str.split("/", 1)
        fps = float(num) / max(1.0, float(den))
    else:
        fps = float(rate_str)
    dur = float(st.get("duration") or info.get("format", {}).get("duration") or 0.0)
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
        proc_w = int(round(orig_w * scale / 2.0) * 2)
        proc_h = int(round(orig_h * scale / 2.0) * 2)
    else:
        proc_w = (orig_w // 2) * 2
        proc_h = (orig_h // 2) * 2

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
        f"scale={proc_w}:{proc_h}",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
    ]

    preferred_enc = str(profile.get("ffmpegVideoEncoder") or "libx264")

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
    dec_proc = subprocess.Popen(decode_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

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
                    enc_proc.wait()
                    encoder_used = "libx264"
                    enc_proc = open_encoder(encoder_used)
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
        dec_proc.wait()
        if enc_proc.stdin:
            try:
                enc_proc.stdin.close()
            except Exception:
                pass
        enc_proc.wait()
        del session
        gc.collect()

    if frames_done == 0 or not out_path.exists():
        raise RuntimeError("Nenhum frame foi processado ao gerar a máscara IA.")

    return {
        "mattePath": str(out_path),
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
    recommended_scale = round(max(100.0, (src_ratio / tgt_ratio) * 100.0 * 1.02), 1)

    det_w = 640
    det_h = max(180, int(round(orig_h * (640.0 / orig_w) / 2.0) * 2))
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
        proc.wait()

    n = len(xs)
    if n == 0:
        return {
            "keyframes": [{"timeOffsetSeconds": 0.0, "normX": 0.5, "normY": 0.5, "scale": recommended_scale}],
            "facesDetectedRatio": 0.0,
            "recommendedScale": recommended_scale,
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
    # To shift a subject at cx to frame center 0.5, Motion Position X shifts inversely around 0.5
    keyframes: List[Dict[str, Any]] = []
    last_kx: Optional[float] = None
    last_ky: Optional[float] = None
    for i in range(n):
        t_off = round(i / sample_fps, 3)
        motion_x = float(np.clip(1.0 - x_arr[i], 0.2, 0.8))
        motion_y = float(np.clip(1.0 - y_arr[i] - headroom_bias, 0.25, 0.75))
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
        _, _, _, end_s = probe_video_stream(media_path)

    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        f"{start_s:.4f}",
        "-to",
        f"{end_s:.4f}",
        "-i",
        media_path,
        "-af",
        f"silencedetect=noise={noise_db}dB:d={min_sil}",
        "-f",
        "null",
        "-",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    log = res.stderr or ""

    starts = [float(m.group(1)) for m in re.finditer(r"silence_start:\s*([0-9.]+)", log)]
    ends = [float(m.group(1)) for m in re.finditer(r"silence_end:\s*([0-9.]+)", log)]

    silences: List[Tuple[float, float]] = []
    for i, s in enumerate(starts):
        e = ends[i] if i < len(ends) else (end_s - start_s)
        cs = max(0.0, s + pad)
        ce = min(end_s - start_s, e - pad)
        if ce - cs >= 0.12:
            silences.append((cs, ce))

    def snap(t: float) -> float:
        return round(round(t * fps) / fps, 4)

    keep: List[Dict[str, float]] = []
    cursor = 0.0
    saved = 0.0
    total_rel = end_s - start_s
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
    matches = re.findall(r"I:\s*(-?[0-9.]+)\s*LUFS", res.stderr or "")
    measured_lufs = float(matches[-1]) if matches else -20.0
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
    pcm_raw = subprocess.run(cmd_pcm, capture_output=True).stdout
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
    pcm = subprocess.run(cmd, capture_output=True).stdout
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

    out_dir = ws / "outputs" / "audio"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"retime_{speed:.2f}x_{int(time.time())}.mp4"

    v_filters = [f"setpts={1.0 / speed:.6f}*PTS"]
    if reverse:
        v_filters.insert(0, "reverse")

    # Build chained atempo filters (each supports 0.5..2.0)
    rem = speed
    a_filters: List[str] = []
    if reverse:
        a_filters.append("areverse")
    while rem > 2.0:
        a_filters.append("atempo=2.0")
        rem /= 2.0
    while rem < 0.5:
        a_filters.append("atempo=0.5")
        rem /= 0.5
    a_filters.append(f"atempo={rem:.4f}")

    enc = str(profile.get("ffmpegVideoEncoder") or "libx264")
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
        "-af",
        ",".join(a_filters),
        *enc_flags,
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        str(out_file),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0 and enc == "h264_nvenc":
        # Fallback to libx264
        idx = cmd.index("h264_nvenc")
        cmd[idx : idx + 5] = ["libx264", "-preset", "fast", "-crf", "17"]
        subprocess.run(cmd, check=True)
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
