# Melhoria geral — performance, conexão, imagem e segurança (2026-12-27)

Branch `melhoria/geral-performance-conexao`, a partir da main `019ab74`.

## Antes (medido em produção)
- Site Vercel ~0,42s; bundle JS 945 KB + CSS 272 KB monolíticos.
- Render `/health` ~0,55s quente.
- Supabase `/status` mediana 0,63s, picos 2,5s; `/models` 1,11s, picos 3,1s.
- Chat: fila sequencial de modelos, pior caso ~111s antes do erro.
- Imagem: payload NVIDIA provavelmente inválido, cadeia de timeouts até ~300s, Hugging Face morto.

## O que mudou
- **Chat/router**: hedge de verdade (2º modelo após 2,5s rápido/4s potente, perdedores cancelados sem registrar falha), deadline de 1º token 8s, orçamento até o 1º token 25s, ócio de stream 15s, latência até o 1º token, embedding com teto e em paralelo, cooldown por falhas consecutivas 30s/120s/600s com reset no sucesso, ordem por saúde real (bolt→lightning→qwen4-35b; super-vl; ultra-550b; step-5/laguna/minimax rebaixados; kimi/glm fora da cabeça automática).
- **Models/status/api/mcp**: cache em memória + `Cache-Control` público em models/status, queries em paralelo, colunas `model_health` corrigidas (`model_id/avg_ms/updated_at`), cliente Supabase em módulo.
- **Frontend**: rotas fora da Home em `React.lazy`, `manualChunks`, assets/fontes `immutable` no `vercel.json`, preconnect Supabase/Render, skeleton inline + noscript, fetch com timeout/retry/backoff, timeouts no SSE, cache SWR de `/tools` e `/models`, prewarm do Render sem bloquear, banner offline, backfill de notificações, manifest PWA corrigido, leitura de imagem aceitando `resultado.data_url`. JS inicial ~771 KB (−18%), ~165 KB de rotas lazy fora da abertura.
- **Imagem**: validação antes da quota (400 rápido), default flux2 `{prompt}`, payloads oficiais com width/height/steps, orçamento ≤50s, etapa HF removida, degradação para Pollinations se a quota falhar, resposta sem base64 duplicado.
- **Segurança**: `diag` exige token ops, ferramentas do `agent` exigem auth, terminal exige PRO, `email` com allowlist admin, `memorias`/`agent-exec` aceitam `x-session`, CORS consistente.

## Deploy — atenção ao drift
As Edge Functions em produção diferem do repo (status/agent/integracoes). **Não redeployar funções direto deste branch sem antes baixar/comparar as versões em produção** e reconciliar correções só-de-produção. Subir em conjunto: chat, models, status, api, mcp, imagem, diag, agent, email, memorias, agent-exec (+ `_shared/router.ts` e `_shared/identidade.ts` embutidos). Rodar `deno check` antes (não havia deno na máquina de desenvolvimento; sintaxe validada via Bun e testes node/vitest).
Frontend publica pelo espelho `site/` (+ `site/app/`) já regenerado neste branch.

## Pendências de painel (só nomes)
- Confirmar presença: `SKYNET_OPS_KEY` (ou `AGENT_TOKEN` para o diag), `ADMIN_EMAILS` com o e-mail verificado do dono (senão a função email fica fail-closed até para o dono), `CODE_ENC_KEY`, `TICK_TOKEN`.
- `HF_TOKEN` ausente: não é mais necessário (etapa HF removida).
- Opcional: migration `alter table model_health add column consec_fail integer not null default 0;` (o código funciona sem ela).
- Keepalive do Render: o frontend já faz prewarm sem bloquear a UI. pg_cron a cada 10 min chamando `/keepalive` manteria o Render acordado, mas consome ~730h/mês das horas free — **não ativado**; ativar só com decisão do dono.

## Compatibilidade
- Ferramentas do agente para anônimos passam a dar 401; terminal para free logado dá 403.
- Default de imagem flux2 ignora aspecto/steps (sai quadrado); usar fluxdev/fluxschnell ou Pollinations para aspecto.
- `server/agent.mjs` lia `imagem_base64` (removido) e passará a reportar tamanho 0 até usar `tamanho_base64`/`data_url`.

## Sincronização pré-deploy (2026-12-28)
- Supabase CLI 3.8.0 e Deno 2.9.10 instalados em `~/workspace/tools/`.
- `deno check`: models, status, api, mcp, imagem, diag, agent, email, memorias e
  agent-exec OK. `chat` mantém 26 erros de tipagem pré-existentes (iguais na base
  019ab74, sem tipos do banco); o bundle de deploy não faz typecheck.
- Bug real corrigido: `mcp` chamava `db()` inexistente (renomeado para o cliente
  em cache `banco()`); `_shared/identidade.ts` aceita `PromiseLike` no timeout.
- Drift reconciliado pelo comportamento em produção: `status` voltou a expor
  `ms/falhas/em_espera/visto` por modelo, `cache`/`ms_painel` no corpo e
  integração NVIDIA 405 como viva — igual ao publicado, mantendo o cache novo.
- `supabase/config.toml`: `verify_jwt` por função espelhando produção (medido
  sem apikey): false em chat/models/status/api/mcp/imagem/diag/agent/memorias;
  true em email/agent-exec.
- Script pronto: `scripts/deploy-funcoes.sh` (baixa produção para comparação,
  lista nomes de secrets, publica as 11 funções com `--use-api`).
- **Bloqueio**: não há `SUPABASE_ACCESS_TOKEN` neste ambiente nem conector
  Supabase. Falta um token pessoal (painel → Account → Access Tokens) guardado
  no cofre seguro e injetado como variável de ambiente; com ele, rodar
  `./scripts/deploy-funcoes.sh` e conferir models/status/diag/imagem/chat.
