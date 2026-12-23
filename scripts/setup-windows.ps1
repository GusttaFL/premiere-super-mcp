$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

Write-Host "=== Premiere Super MCP — Setup Windows ===" -ForegroundColor Cyan
Push-Location $RepoRoot

Write-Host "[1/4] Instalando pacotes Node.js e compilando TypeScript..." -ForegroundColor Yellow
npm.cmd install --no-audit --no-fund
npm.cmd run build

Write-Host "[2/4] Configurando ambiente Python 3.12 isolado (local-worker/.venv)..." -ForegroundColor Yellow
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
$uvExe = if ($uvCmd) { $uvCmd.Source } else {
  $found = Get-ChildItem -Recurse "$env:LOCALAPPDATA\Microsoft\WinGet" -Filter "uv.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $found.FullName } else { throw "Instale o 'uv' primeiro: winget install --id astral-sh.uv -e" }
}

Push-Location (Join-Path $RepoRoot "local-worker")
if (-not (Test-Path ".venv\Scripts\python.exe")) {
  & $uvExe venv --python 3.12 .venv
}

$hasNvidia = [bool](Get-Command nvidia-smi -ErrorAction SilentlyContinue)
if ($hasNvidia) {
  Write-Host "      GPU NVIDIA detectada -> instalando aceleração CUDA 12 + fallback CPU..." -ForegroundColor Green
  & $uvExe pip install --python ".venv\Scripts\python.exe" "faster-whisper>=1.1.1" "opencv-python-headless>=4.10.0" "numpy>=1.26.4,<2.3.0" "scipy>=1.13.0" "huggingface-hub>=0.27.0" "nvidia-cublas-cu12>=12.4.0" "nvidia-cudnn-cu12>=9.1.0" "nvidia-cublas" "nvidia-cudnn-cu13" "nvidia-cuda-runtime" "nvidia-cufft" "nvidia-curand"
  & $uvExe pip uninstall --python ".venv\Scripts\python.exe" onnxruntime
  & $uvExe pip install --python ".venv\Scripts\python.exe" --no-deps "onnxruntime-gpu>=1.20.1"
} else {
  Write-Host "      Sem GPU NVIDIA detectada -> instalando modo otimizado CPU..." -ForegroundColor Green
  & $uvExe pip install --python ".venv\Scripts\python.exe" "faster-whisper>=1.1.1" "onnxruntime>=1.20.1" "opencv-python-headless>=4.10.0" "numpy>=1.26.4,<2.3.0" "scipy>=1.13.0" "huggingface-hub>=0.27.0"
}

Write-Host "[3/4] Baixando modelos leves ONNX e faster-whisper em Documentos\PremiereSuperMCP\models..." -ForegroundColor Yellow
& ".venv\Scripts\python.exe" download_models.py
Pop-Location

Write-Host "[4/4] Instalando painel compacto no Adobe Premiere Pro..." -ForegroundColor Yellow
node .\scripts\install-plugins.mjs

Pop-Location
Write-Host "`n[CONCLUÍDO] Premiere Super MCP pronto para uso!" -ForegroundColor Green
