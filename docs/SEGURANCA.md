# Segurança e Privacidade — Premiere Super MCP

Este projeto foi desenhado para ser compartilhado com segurança (tanto em repositórios GitHub privados quanto públicos) **sem expor dados pessoais, tokens, segredos ou caminhos locais** e protegendo a máquina do editor contra ataques locais via navegador (CSRF / DNS Rebinding) e *prompt injection*.

---

## Controles de Segurança Implementados

### 1. Proteção do Servidor de Controle Local (`127.0.0.1:7778`) contra CSRF e DNS Rebinding
Como o servidor MCP permanece em execução enquanto o cliente de IA (Antigravity, Claude Desktop, Cursor) estiver aberto — mesmo quando o Premiere Pro é fechado — o endpoint `src/control-server.ts` aplica defesa em profundidade:
- **Bind estrito em `127.0.0.1`:** Nunca escuta em interfaces de rede externa (`0.0.0.0`).
- **Validação estrita de `Host`:** Exige que o cabeçalho `Host` seja exatamente `127.0.0.1:<porta>` ou `localhost:<porta>`, bloqueando ataques de **DNS Rebinding** (`403 Forbidden`).
- **Sem CORS e bloqueio de origens Web/Iframe:** Não emite cabeçalhos `Access-Control-Allow-Origin`, rejeita `OPTIONS` e bloqueia qualquer requisição contendo cabeçalhos `Origin` (inclusive `Origin: null` de `<iframe sandbox>`) ou `Sec-Fetch-Site` cross-site (`403 Forbidden`). O painel CEP comunica-se diretamente pelo módulo `http` do Node.js.
- **Autenticação `X-Super-Control-Token` em TODAS as rotas (`GET` e `POST`):** Verificada com comparação em tempo constante (`crypto.timingSafeEqual`). Nenhuma rota entrega o token pela rede.
- **Pareamento UXP Manual via Área de Transferência Local:** O token UXP nunca trafega sem autenticação por HTTP; o painel CEP lê `.runtime/bridge-config.json` localmente via sistema de arquivos e oferece o botão **Copiar Token UXP** para colagem direta no painel UXP.
- **Tratamento `try/catch` Completo:** Payloads acima de 64 KiB ou JSONs malformados retornam `400 Bad Request` sem derrubar o processo MCP.

### 2. Proteção contra *Prompt Injection* (`unsafe-script` Desligado por Padrão)
- Por padrão, o servidor **desativa** a autoridade `unsafe-script` (`PREMIERE_MCP_CAPABILITIES=inspect,edit,export,filesystem`) e ações de extensões de terceiros. Assim, conteúdos não confiáveis vindos de transcrições, legendas `.srt` ou metadados de clientes **não conseguem induzir o modelo a executar ExtendScript arbitrário** (`execute_extendscript` / `evaluate_expression`).
- Caso você precise liberar scripts livres temporariamente para uma automação avançada, habilite de forma explícita via variável de ambiente no seu cliente MCP:
  ```json
  "env": {
    "SUPER_ENABLE_UNSAFE_SCRIPT": "1"
  }
  ```

### 3. Contenção de Caminhos, Proteção do FFmpeg e Limite de Descompressão `.prproj`
- **Sanitização de Perfis (`sanitizeProfileId`):** Todo identificador de perfil de cliente passa por `sanitizeProfileId` (`^[a-z0-9_-]{1,80}$`) e verificação de contenção de diretório (`path.dirname(resolved) === path.resolve(profilesDir)`), impedindo *Path Traversal*.
- **FFmpeg / FFprobe somente para arquivos locais (`-protocol_whitelist file,pipe`):** Tanto o servidor Node.js (`validateSafeLocalMediaPath`) quanto o worker Python (`validate_local_media_path`) recusam URLs (`http://`, `https://`, `rtsp://`, etc.), pseudo-protocolos (`concat:`, `subfile:`) e caminhos de rede UNC (`\\servidor\pasta`), além de passar `-protocol_whitelist file,pipe` em todas as invocações do FFmpeg e FFprobe. Caso você trabalhe com mídias em um NAS/servidor local, basta definir `SUPER_ALLOW_NETWORK_PATHS=1`.
- **Limite contra Bomba Gzip em `.prproj` (`maxOutputLength`):** O leitor de legendas `readCaptionsFromSavedPrproj` aplica `maxOutputLength` de **512 MB** no `gunzipSync` (ajustável via `SUPER_MAX_PRPROJ_XML_MB`), impedindo que projetos maliciosos esgotem a memória RAM.
- **Token UXP no `secureStorage`:** O plugin UXP persiste o token no cofre criptografado `uxp.storage.secureStorage` do sistema operacional (migrando e limpando automaticamente qualquer valor legado do `localStorage`).
- **ACLs da Ponte CEP:** A ponte de arquivos CEP valida o proprietário e as ACLs do diretório temporário antes de executar qualquer `.jsx`.

### 4. Verificação de Integridade SHA-256 e Dependências Fixadas
- Todos os modelos ONNX baixados por `local-worker/download_models.py` têm seu hash **SHA-256** conferido antes e imediatamente após o download; arquivos corrompidos ou adulterados são descartados antes do uso.
- As dependências Python possuem versões exatas fixadas em `local-worker/requirements.lock.txt` (GPU CUDA) e `local-worker/requirements-cpu.lock.txt` (CPU).

### 5. Nota sobre `PlayerDebugMode` (Adobe CEP)
- O script `scripts/install-plugins.mjs` define `PlayerDebugMode=1` nas chaves `HKCU\Software\Adobe\CSXS.*` do usuário atual. Esse é o mecanismo oficial exigido pela Adobe para carregar extensões CEP locais não empacotadas com certificado comercial `.zxp`. Como essa flag permite que o Adobe CEP carregue painéis não assinados presentes na pasta de extensões do usuário, instale apenas extensões CEP de fontes confiáveis.

### 6. Auditoria Automatizada Pré-Commit (`npm run audit:security`)
- Antes de publicar alterações, execute `npm run audit:security` para varrer todos os arquivos do repositório em busca de caminhos pessoais (`C:\Users\...` / `/Users/...`), chaves/tokens, `.env` ou binários indevidos.
