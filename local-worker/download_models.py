import hashlib
import json
import os
import sys
import urllib.request
from pathlib import Path


ALLOWED_WHISPER_MODELS = {"tiny", "base", "small", "medium", "large-v3-turbo"}

MODELS = [
    {
        "name": "rvm_mobilenetv3_fp32.onnx",
        "url": "https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx",
        "sha256": "88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828",
        "purpose": "Temporal AI Human/Subject Video Matting (RVM)",
    },
    {
        "name": "isnet-general-use.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
        "sha256": "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a",
        "purpose": "High-Precision General Object AI Masking (IS-Net)",
    },
    {
        "name": "u2netp.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
        "sha256": "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8",
        "purpose": "Ultra-Light Low-VRAM / CPU Object AI Masking (U2Netp)",
    },
    {
        "name": "face_detection_yunet_2023mar.onnx",
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        "sha256": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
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


def compute_sha256(file_path: Path) -> str:
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(1024 * 256)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest().lower()


def download_and_verify_file(url: str, dest: Path, expected_sha256: str) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    expected = expected_sha256.lower()

    if dest.exists():
        actual = compute_sha256(dest)
        if actual == expected:
            print(f"[OK] {dest.name} ({dest.stat().st_size / (1024 * 1024):.1f} MB) verificado via SHA-256.")
            return
        print(f"[WARN] Hash divergente em {dest.name}, baixando novamente...")
        dest.unlink()

    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"[DOWNLOAD] Baixando {dest.name}...")
    req = urllib.request.Request(url, headers={"User-Agent": "premiere-super-mcp/1.0.1"})
    hasher = hashlib.sha256()
    try:
        with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as out:
            while True:
                chunk = resp.read(1024 * 256)
                if not chunk:
                    break
                hasher.update(chunk)
                out.write(chunk)
        digest = hasher.hexdigest().lower()
        if digest != expected:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(
                f"Falha de integridade SHA-256 em {dest.name}: esperado {expected}, recebido {digest}"
            )
        tmp.replace(dest)
        print(f"[OK] {dest.name} salvo e verificado via SHA-256 ({dest.stat().st_size / (1024 * 1024):.1f} MB).")
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def main() -> int:
    inject_nvidia_dll_paths()
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    ws = get_workspace_dir()
    models_dir = ws / "models"
    whisper_dir = models_dir / "whisper"
    models_dir.mkdir(parents=True, exist_ok=True)
    whisper_dir.mkdir(parents=True, exist_ok=True)

    for entry in MODELS:
        download_and_verify_file(entry["url"], models_dir / entry["name"], entry["sha256"])

    whisper_model = os.environ.get("SUPER_PREWARM_WHISPER", "small").strip() or "small"
    if whisper_model not in ALLOWED_WHISPER_MODELS:
        raise ValueError(
            f"SUPER_PREWARM_WHISPER inválido: '{whisper_model}'. Permitidos: {sorted(ALLOWED_WHISPER_MODELS)}"
        )
    print(f"[WHISPER] Verificando modelo local faster-whisper '{whisper_model}'...")
    from faster_whisper.utils import download_model

    download_model(whisper_model, cache_dir=str(whisper_dir))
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
        "models_verified_sha256": [m["name"] for m in MODELS],
    }
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
