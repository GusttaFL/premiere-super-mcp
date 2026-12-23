# Premiere Super MCP

Servidor **MCP (Model Context Protocol)** unificado e de alta performance para **Adobe Premiere Pro 26.5+** (com suporte nativo ao **Premiere Pro 27.0** pronto em *standby*), combinando:

- **Permissões seguras por padrão + modo avançado sob demanda:** ativa `inspect`, `edit`, `export` e `filesystem` no ecossistema CEP + UXP (`560+` ferramentas compatíveis), mantendo `unsafe-script` (`execute_extendscript`) **desligado por padrão** contra *prompt injection* e ativável a qualquer momento com `SUPER_ENABLE_UNSAFE_SCRIPT=1`.
- **Roteamento Inteligente Nativo ↔ Local:** prioriza sempre o caminho mais rápido e leve — usa APIs nativas offline do Premiere quando disponíveis (ex.: *Speech-to-Text* nativo via UXP no 26.5+) e alterna automaticamente para o **Motor Local de GPU/CPU** quando necessário.
- **Consumo Zero em Standby (0 MB VRAM / 0% CPU):** nenhum modelo fica residente na placa de vídeo enquanto você edita. Os workers locais sobem sob demanda, processam apenas o trecho cortado (`in` → `out`) do clipe e liberam 100% da VRAM imediatamente ao terminar.
- **Perfis Adaptativos de Hardware (`auto`, `rtx_8gb`, `low_vram`, `cpu_only`):** otimizado para placas NVIDIA RTX (CUDA + NVENC), com *fallback* automático para placas de 4–6 GB ou PCs sem GPU dedicada.
- **Interface Compacta para o Workspace do Premiere:** painel escuro e enxuto para acoplar na lateral do Premiere com seletor rápido de **Perfil de Cliente**, **Modo de Hardware**, monitor da **Fila Local (GPU/CPU)** e botões de 1 clique para abrir as pastas de trabalho.

---

## Super Tools Adicionadas (Economia Máxima de Tokens)

| Ferramenta | Onde roda | O que faz |
| :--- | :--- | :--- |
| `super_status` | Local + Premiere | Diagnóstico instantâneo: conexão CEP/UXP, versão do Premiere (`26.5` vs `27.0 Standby`), VRAM/RAM livre, filas e perfil de cliente ativo |
| `super_transcribe` | UXP Nativo 26.5 *ou* Whisper Local | Transcreve clipes usando o *Speech-to-Text* nativo offline do Premiere (0 VRAM extra) com *fallback* automático para `faster-whisper` local |
| `super_captions` | Híbrido (UXP + `.prproj` + CEP) | **Cria** `CaptionTrack` nativa automática formatada pelo Perfil do Cliente, **lê** legendas nativas existentes na sequência (via UXP + parser XML `.prproj`) e prepara legendas gráficas `MogrtText` (27.0) |
| `super_ai_mask` | Fila GPU/CPU + Premiere | Gera máscara de vídeo rastreada por IA apenas no trecho `in..out` (**RVM** temporal para pessoas/cabelo ou **IS-Net/U2Net** para objetos), importa na track acima e configura `Track Matte Key` automaticamente |
| `super_auto_reframe` | Fila CPU/ONNX + Premiere | Rastreia o rosto do falante ativo (**YuNet** + suavização Savitzky-Golay com *deadzone* sem tremedeira) e grava keyframes de `Position` e `Scale` para cortes verticais `9:16` / `4:5` |
| `super_autocut` | Fila CPU (FFmpeg) + Premiere | Detecta silêncios e pausas e **executa os cortes reais na timeline** (criando sequência `[Backup]` automática antes de cortar) |
| `super_audio_polish` | Fila CPU (FFmpeg) + Premiere | Mede loudness integrado (**EBU R128 LUFS**), ajusta o ganho da voz para o alvo do cliente (ex.: `-14 LUFS`) e cria keyframes automáticos de *ducking* na faixa de música |
| `super_beat_sync` | Fila CPU + Premiere | Detecta BPM e batidas musicais localmente e adiciona marcadores sincronizados direto na sequência |
| `super_client_profile` | Disco Local (JSON) | Lista, cria, ativa ou remove perfis de estilo por cliente (`Documents/PremiereSuperMCP/profiles/`) sem gastar tokens repetindo regras |
| `super_27_standby` | UXP 27.0 *ou* FFmpeg 26.5 | Mantém APIs exclusivas do **Premiere 27.0** (`ClipSpeed` nativo com reverse/pitch/ripple e `MogrtText` tipográfico) em *standby* no 26.5 e as desbloqueia sozinho no 27.0 (com opção de *fallback* via FFmpeg NVENC no 26.5) |
| `super_queue` | Local | Consulta a fila dupla (`GPU` sequencial / `CPU` paralela), cancela jobs em andamento ou troca o perfil de hardware |

---

## Organização de Pastas

O código-fonte fica 100% separado dos seus arquivos pessoais e de clientes:

```text
premiere-super-mcp/              # Repositório (código limpo, seguro para compartilhar)
├── src/                         # Servidor MCP unificado (TypeScript)
├── cep-panel/                   # Painel compacto CEP para o workspace do Premiere
├── uxp-plugin/                  # Ponte UXP 26.5 + recursos 27.0 em standby
├── local-worker/                # Motor Python sob demanda (RVM, IS-Net, YuNet, Whisper, FFmpeg)
├── profiles/                    # Apenas perfis de exemplo genéricos
├── scripts/                     # Instaladores automáticos e auditoria de segurança
└── docs/                        # Documentação completa em português
```

Durante o uso, todos os artefatos e perfis reais ficam na sua pasta fácil de acessar em **`Documentos/PremiereSuperMCP/`**:
- `profiles/` — Perfis JSON de cada cliente.
- `outputs/masks/` — Vídeos Alpha Matte gerados pelas máscaras de IA.
- `outputs/captions/` — Arquivos `.srt` gerados ou lidos das sequências.
- `outputs/transcripts/` — Transcrições com tempo por palavra.
- `models/` — Pesos locais ONNX e Whisper (fora do Git).

---

## Instalação Rápida (Windows)

Pré-requisitos: **Node.js 20.19+**, **FFmpeg** no `PATH` e **Adobe Premiere Pro 26.5+** (ou 27.0+).

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-windows.ps1
```

Esse script:
1. Instala as dependências Node e compila o servidor TypeScript (`dist/index.js`).
2. Cria o ambiente Python 3.12 isolado (`local-worker/.venv`) via `uv` com suporte a CUDA 12 + fallback de CPU.
3. Baixa os modelos leves ONNX (RVM, IS-Net, U2Netp, YuNet) e o `faster-whisper` em `~/Documents/PremiereSuperMCP/models`.
4. Instala o painel compacto **Premiere Super MCP** no Premiere Pro.

### Configuração no Cliente MCP (Antigravity / Claude / Cursor)

Aponte o seu `mcp_config.json` para o `dist/index.js` local:

```json
{
  "mcpServers": {
    "premiere-super-mcp": {
      "command": "node",
      "args": [
        "CAMINHO_COMPLETO_DO_REPO/dist/index.js"
      ],
      "env": {
        "SUPER_ENABLE_UNSAFE_SCRIPT": "0"
      }
    }
  }
}
```
> Mude `"SUPER_ENABLE_UNSAFE_SCRIPT"` para `"1"` apenas quando quiser habilitar execução livre de ExtendScript (`execute_extendscript`).

---

## Documentação Completa

- [Guia de Instalação Completo (Windows / macOS / GPU vs CPU)](docs/INSTALACAO.md)
- [Guia de Uso, Fluxos de Trabalho e Perfis de Clientes](docs/USO-E-PERFIS.md)
- [Arquitetura de Segurança e Privacidade](docs/SEGURANCA.md)

## Licença

Distribuído sob licença **MIT**.
