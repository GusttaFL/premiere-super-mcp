import os
import sys
import json
import urllib.request
from pathlib import Path


MODELS = [
    {
        "name": "rvm_mobilenetv3_fp32.onnx",
        "url": "https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx",
        "purpose": "Temporal AI Human/Subject Video Matting (RVM)",
    },
    {
        "name": "isnet-general-use.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
        "purpose": "High-Precision General Object AI Masking (IS-Net)",
    },
    {
        "name": "u2netp.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
        "purpose": "Ultra-Light Low-VRAM / CPU Object AI Masking (U2Netp)",
    },
    {
        "name": "face_detection_yunet_2023mar.onnx",
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        "purpose": "Fast Face & Speaker Tracking for 9:16 Auto-Reframe (YuNet)",
    },
]


def get_workspace_dir() -> Path:
    configured = os.environ.get("PREMIERE_SUPER_WORKSPACE", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    return (Path.home() / "Documents" / "PremiereSuperMCP").resolve()


def inject_nvidia_dll_paths() -> None:
    if os.name != "nt":
        return
    venv_nv = Path(__file__).resolve().parent / ".venv" / "Lib" / "site-packages" / "nvidia"
    if venv_nv.exists():
        for d in sorted({dll.parent for dll in venv_nv.rglob("*.dll")}):
            os.environ["PATH"] = str(d) + os.pathsep + os.environ.get("PATH", "")
            if hasattr(os, "add_dll_directory"):
                try:
                    os.add_dll_directory(str(d))
                except Exception:
                    pass


def download_file(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 10_000:
        print(f"[OK] {dest.name} ({dest.stat().st_size / (1024 * 1024):.1f} MB) ja instalado.")
        return
    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"[DOWNLOAD] Baixando {dest.name}...")
    req = urllib.request.Request(url, headers={"User-Agent": "premiere-super-mcp/1.0"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as out:
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            out.write(chunk)
    tmp.replace(dest)
    print(f"[OK] {dest.name} salvo ({dest.stat().st_size / (1024 * 1024):.1f} MB).")


def main() -> int:
    inject_nvidia_dll_paths()
    ws = get_workspace_dir()
    models_dir = ws / "models"
    whisper_dir = models_dir / "whisper"
    models_dir.mkdir(parents=True, exist_ok=True)
    whisper_dir.mkdir(parents=True, exist_ok=True)

    for entry in MODELS:
        download_file(entry["url"], models_dir / entry["name"])

    whisper_model = os.environ.get("SUPER_PREWARM_WHISPER", "small").strip() or "small"
    print(f"[WHISPER] Verificando modelo local faster-whisper '{whisper_model}'...")
    from faster_whisper.utils import download_model

    whisper_path = download_model(whisper_model, cache_dir=str(whisper_dir))
    print(f"[OK] faster-whisper '{whisper_model}' pronto.")

    import onnxruntime as ort
    import ctranslate2

    providers = ort.get_available_providers()
    cuda_types = []
    try:
        cuda_types = sorted(list(ctranslate2.get_supported_compute_types("cuda")))
    except Exception:
        cuda_types = []

    report = {
        "ok": True,
        "onnx_providers": providers,
        "ctranslate2_cuda_compute_types": cuda_types,
        "whisper_cached_model": whisper_model,
        "models_installed": [m["name"] for m in MODELS],
    }
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
