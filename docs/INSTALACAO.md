# Guia de Instalação — Premiere Super MCP

Este guia mostra como instalar o **Premiere Super MCP** em qualquer computador (com GPU NVIDIA RTX, placa com pouca VRAM ou apenas CPU).

---

## 1. Pré-requisitos

1. **Adobe Premiere Pro 26.5 ou superior** (totalmente compatível com **Premiere Pro 27.0+**).
2. **Node.js 20.19+** (`node -v`).
3. **FFmpeg & FFprobe** no `PATH` do sistema:
   - No Windows: `winget install Gyan.FFmpeg`
   - No macOS: `brew install ffmpeg`
4. **uv** (gerenciador rápido de Python isolado):
   - No Windows: `winget install --id astral-sh.uv -e`
   - No macOS: `brew install uv`

---

## 2. Instalação Automatizada (Windows)

Na raiz do repositório clonado, execute no PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-windows.ps1
```

O instalador executa automaticamente todas as etapas abaixo e já registra o painel **Premiere Super MCP** no Premiere.

---

## 3. Instalação Manual (Passo a Passo)

### Passo 3.1 — Servidor MCP (Node.js)
```bash
npm install
npm run build
```

### Passo 3.2 — Motor Local de IA (Python 3.12 via `uv`)
```bash
cd local-worker
uv venv --python 3.12 .venv
```

**Em PCs com GPU NVIDIA (CUDA — versões fixadas):**
```powershell
uv pip install --python .venv/Scripts/python.exe -r requirements.lock.txt
uv pip uninstall --python .venv/Scripts/python.exe onnxruntime
uv pip install --python .venv/Scripts/python.exe --no-deps "onnxruntime-gpu==1.32.0"
```

**Em PCs sem placa NVIDIA (Apenas CPU — versões fixadas):**
```bash
uv pip install --python .venv/Scripts/python.exe -r requirements-cpu.lock.txt
```

### Passo 3.3 — Baixar Modelos Locais (ONNX + Whisper)
```powershell
.venv/Scripts/python.exe download_models.py
```
Os pesos serão salvos fora do repositório, em `~/Documents/PremiereSuperMCP/models/`.

### Passo 3.4 — Instalar Painéis do Premiere
Na raiz do projeto:
```bash
npm run install:plugins
```

- **Painel Principal (CEP Compacto):** Reinicie o Premiere Pro e abra **Janela (Window) → Extensões (Extensions) → Premiere Super MCP**. Acoples-o em uma coluna estreita do seu workspace.
- **Ponte UXP (Opcional / Recomendado para Speech-to-Text Nativo 26.5 e Standby 27.0):**
  1. Abra o **Adobe UXP Developer Tool**.
  2. Clique em **Add Plugin** e selecione `uxp-plugin/manifest.json`.
  3. Clique em **Load** com o Premiere aberto (**Janela → Plug-ins UXP → Premiere Super MCP UXP**).
  4. Para autenticar o painel UXP com segurança, abra o painel CEP **Premiere Super MCP** → aba **Ponte & Diagnóstico** → clique em **Copiar Token UXP**, cole no campo **Token Local** do painel UXP e clique em **Conectar** (ele fica salvo localmente para as próximas sessões).

---

## 4. Verificar a Instalação

Rode o diagnóstico local (não expõe caminhos de projetos nem dados sensíveis):

```bash
npm run doctor
```
