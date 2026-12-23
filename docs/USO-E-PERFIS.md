# Guia de Uso, Fluxos Híbridos e Perfis de Clientes

## 1. Como funciona o Modo Híbrido (Premiere Nativo ↔ Motor Local)

O **Premiere Super MCP** foi desenhado para **gastar o mínimo possível de tokens** e **não pesar no Premiere**:

1. **Fila Dupla Local:**
   - **Fila GPU (`concorrência = 1`):** Roda 1 tarefa pesada por vez (Masks com IA ou Whisper Local) em subprocesso isolado. Assim que a tarefa acaba, o processo encerra e devolve **100% da VRAM** para o *Mercury Playback Engine* do Premiere.
   - **Fila CPU (`concorrência = 2`):** Roda até 2 análises leves em paralelo (detecção de silêncios via FFmpeg, análise de LUFS/envelope para ducking, detecção de batidas musicais e rastreamento facial YuNet).
2. **Adaptação Automática de Hardware (`SUPER_HARDWARE_PROFILE=auto`):**
   - Antes de cada tarefa, o servidor consulta a VRAM livre da placa de vídeo:
     - **`>= 2000 MB` livres:** Modo `rtx_8gb` (`CUDAExecutionProvider` + `h264_nvenc` + modelos completos).
     - **`850 MB – 1999 MB` livres** (comum quando o Premiere está com uma timeline pesada aberta): Modo `low_vram` (reduz *downsample* interno da máscara e usa modelos compactos).
     - **`< 850 MB` livres ou sem GPU NVIDIA:** Modo `cpu_only` (`CPUExecutionProvider` + `int8`), evitando erros de *Out of Memory* ou travamentos na edição.

---

## 2. Perfis de Clientes (`Documents/PremiereSuperMCP/profiles/`)

Para trabalhar com vários clientes de estilos diferentes sem precisar repetir instruções no chat:

1. No painel **Premiere Super MCP** dentro do Premiere, clique no botão **Perfis** (ou acesse `Documentos/PremiereSuperMCP/profiles/`).
2. Duplique `example-reels-dinamico.json` para `nome-do-cliente.json` e ajuste:
   - `captions`: `wordsPerCue`, `maxCharsPerLine`, `uppercase`, `removeFillers`, fonte, tamanho e cores.
   - `editing.silenceCut`: `noiseDb` (ex.: `-34` para cortes agressivos de Reels, `-38` para YouTube natural), `minSilenceSeconds` e `paddingSeconds`.
   - `audio`: `targetLufs` (ex.: `-14`) e `musicDuckingDb` (ex.: `-16`).
3. Selecione o cliente no dropdown **Cliente** do painel no Premiere (ou peça no chat: *"Ative o perfil do cliente X"* via `super_client_profile`).
4. A partir daí, todas as ferramentas (`super_captions`, `super_autocut`, `super_audio_polish`) já usam o estilo daquele cliente automaticamente!

---

## 3. Exemplos Práticos de Comandos no Chat

- **Máscara com IA (Pessoa / Cabelo):**
  > *"Aplique uma máscara com IA isolando a pessoa no clipe onde está a agulha (`super_ai_mask` modo `human_matting`)."*
- **Máscara com IA (Objeto específico / Região):**
  > *"Isole o objeto à direita neste clipe com feather de 4px (`super_ai_mask` modo `object_mask`, `region_hint: right`)."*
- **Legendas Nativas Automáticas:**
  > *"Crie as legendas nativas automáticas dessa sequência usando o perfil ativo (`super_captions` `create_native`)."*
- **Ler Legendas Existentes da Sequência:**
  > *"Leia todas as legendas da sequência atual e exporte o SRT (`super_captions` `read`)."*
- **Corte Automático de Silêncios na Timeline (com Backup):**
  > *"Corte todos os silêncios do clipe principal mantendo backup da sequência (`super_autocut`)."*
- **Auto-Reframe Vertical 9:16 Seguindo o Rosto:**
  > *"Faça auto-reframe 9:16 seguindo o rosto de quem fala nesse clipe (`super_auto_reframe`)."*
- **Normalização LUFS + Ducking Automático na Música:**
  > *"Ajuste a voz da faixa A1 para -14 LUFS e faça ducking automático na música da faixa A2 (`super_audio_polish`)."*
- **Sincronizar Cortes na Batida da Música:**
  > *"Marque os tempos fortes a cada 4 batidas da música na faixa A2 (`super_beat_sync` `every_nth_beat: 4`)."*

---

## 4. Transição Automática do Premiere 26.5 para o Premiere 27.0

Enquanto você estiver no **Premiere Pro 26.5**:
- Tudo funciona normalmente (CEP, QE DOM, UXP 26.5 com *Speech-to-Text* nativo e todo o motor local GPU/CPU).
- Os recursos exclusivos do SDK 27.0 (`ClipSpeed` nativo com reverse/pitch e `MogrtText` tipográfico) ficam em **Standby** (e para velocidade no 26.5 você pode usar `fallback_ffmpeg_26: true` em `super_27_standby`).

Assim que você abrir um projeto no **Premiere Pro 27.0+**, o painel UXP detecta automaticamente `ppro.ClipSpeed` e `ppro.MogrtText` e passa a executar ambos nativamente com suporte a `Ctrl+Z`, sem precisar alterar uma única linha de código.
