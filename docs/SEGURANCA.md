# Segurança e Privacidade — Premiere Super MCP

Este projeto foi construído para poder ser versionado em repositório GitHub privado e compartilhado com outros editores **sem expor dados pessoais, tokens ou caminhos do seu computador**.

## Controles Implementados

1. **Zero Caminhos Pessoais no Código:**
   - Nenhum arquivo do repositório contém nomes de usuários locais ou caminhos fixos. O workspace de execução é resolvido dinamicamente em tempo de execução via `os.homedir()` (`~/Documents/PremiereSuperMCP`) ou pela variável `PREMIERE_SUPER_WORKSPACE`.
2. **Separação Estrita entre Código e Dados de Clientes:**
   - Perfis reais de clientes, vídeos de máscaras, transcrições, legendas `.srt`, tokens locais (`.runtime/bridge-config.json`) e pesos de modelos ficam **fora da árvore do Git** (em `~/Documents/PremiereSuperMCP/`) e também estão bloqueados no `.gitignore`.
3. **Rede Estritamente Loopback (`127.0.0.1`):**
   - Tanto o WebSocket UXP (`127.0.0.1:7777`) quanto o endpoint de controle do painel (`127.0.0.1:7778`) escutam **exclusivamente** na interface local `127.0.0.1` (nunca `0.0.0.0` / rede local).
   - O servidor de controle rejeita qualquer requisição com cabeçalho `Origin` vindo de navegadores web (`http://` ou `https://`), aceitando apenas os runtimes locais CEP/UXP, protegendo contra CSRF e DNS Rebinding.
4. **Diretório Temporário CEP com Verificação de ACL (Windows/macOS):**
   - A ponte de arquivos CEP verifica o dono e as listas de controle de acesso (ACL) da pasta temporária antes de executar qualquer `.jsx`, recusando pastas graváveis por outros usuários do sistema.
5. **Scanner Automatizado Pré-Push (`npm run audit:security`):**
   - Antes de qualquer commit ou push para o GitHub, execute:
     ```bash
     npm run audit:security
     ```
   - O script audita todos os arquivos rastreados pelo Git procurando nomes de usuário da máquina, caminhos `C:\Users\...` / `/Users/...`, chaves de API, tokens, arquivos `.env` ou binários indevidos.
