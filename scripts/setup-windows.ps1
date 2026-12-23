$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Assert-LastExitCode {
  param([string]$Step)
  if ($LASTEXITCODE -ne 0) {
    throw "Falha em $Step (exit code $LASTEXITCODE)"
  }
}

Write-Host "=== Premiere Super MCP — Setup Windows ===" -ForegroundColor Cyan
Push-Location $RepoRoot

Write-Host "[1/4] Instalando pacotes Node.js e compilando TypeScript..." -ForegroundColor Yellow
npm.cmd install --no-audit --no-fund
Assert-LastExitCode "npm install"
npm.cmd run build
Assert-LastExitCode "npm run build"

Write-Host "[2/4] Configurando ambiente Python 3.12 isolado (local-worker/.venv)..." -ForegroundColor Yellow
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
$uvExe = if ($uvCmd) { $uvCmd.Source } else {
  $found = Get-ChildItem -Recurse "$env:LOCALAPPDATA\Microsoft\WinGet" -Filter "uv.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $found.FullName } else { throw "Instale o 'uv' primeiro: winget install --id astral-sh.uv -e" }
}

Push-Location (Join-Path $RepoRoot "local-worker")
if (-not (Test-Path ".venv\Scripts\python.exe")) {
  & $uvExe venv --python 3.12 .venv
  Assert-LastExitCode "uv venv"
}

$hasNvidia = [bool](Get-Command nvidia-smi -ErrorAction SilentlyContinue)
if ($hasNvidia) {
  Write-Host "      GPU NVIDIA detectada -> instalando versões fixadas (requirements.lock.txt)..." -ForegroundColor Green
  & $uvExe pip install --python ".venv\Scripts\python.exe" -r "requirements.lock.txt"
  Assert-LastExitCode "uv pip install (CUDA)"
  & $uvExe pip uninstall --python ".venv\Scripts\python.exe" onnxruntime
  Assert-LastExitCode "uv pip uninstall onnxruntime"
  & $uvExe pip install --python ".venv\Scripts\python.exe" --no-deps "onnxruntime-gpu==1.32.0"
  Assert-LastExitCode "uv pip install onnxruntime-gpu"
} else {
  Write-Host "      Sem GPU NVIDIA detectada -> instalando versões fixadas CPU (requirements-cpu.lock.txt)..." -ForegroundColor Green
  & $uvExe pip install --python ".venv\Scripts\python.exe" -r "requirements-cpu.lock.txt"
  Assert-LastExitCode "uv pip install (CPU)"
}

Write-Host "[3/4] Baixando e verificando hashes SHA-256 dos modelos locais..." -ForegroundColor Yellow
& ".venv\Scripts\python.exe" download_models.py
Assert-LastExitCode "download_models.py"
Pop-Location

Write-Host "[4/4] Instalando painel compacto no Adobe Premiere Pro..." -ForegroundColor Yellow
node .\scripts\install-plugins.mjs
Assert-LastExitCode "install-plugins.mjs"

Pop-Location
Write-Host "`n[CONCLUÍDO] Premiere Super MCP pronto para uso!" -ForegroundColor Green
