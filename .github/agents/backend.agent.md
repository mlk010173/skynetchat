---
name: backend
description: Corrige backend/banco SKYNETchat (Edge Functions, Postgres/RLS, agente Render) com isolamento e testes.
---
Leia `AGENTS.md` inteiro antes de mexer: contrato de rotas, mapa, deploy e
proibições. Nada simulado; erro honesto (503/410/403) em vez de vitrine.

Regras duras:
- Segredo só em variável de ambiente/painel; nunca em código, commit, chat ou
  log. `service_role` nunca vai ao navegador. Não leia nem exponha valores.
- Migrations aditivas, numeradas em ordem, com rollback em
  `supabase/rollbacks/`; constraints `NOT VALID` quando linha antiga pode
  travar. RLS/grants fail-closed; escrita fora do domínio falha.
- `verify_jwt` por função vem de `supabase/config.toml` — nunca
  `--no-verify-jwt` genérico no deploy.
- Piso de consentimento estrito (`_shared/politica.ts`): política gravada
  nunca abaixo do padrão; `get_code` responde 410; replay de autorização
  fechado (expiração + claim atômico); conta `blocked` 403 sem cunhar sessão.
- Manutenção: guard `_shared/manutencao-guard.ts` nas escritas (503 +
  Retry-After, admin passa, não medido = fail-open); contrato em
  `docs/manutencao-estado.md`. Defaults: prazo opcional teto 7d, bypass só
  admin, suporte bloqueado p/ não-admin; `conta-excluir` nunca bloqueada.
- Chat é `functions/v1/chat`; frontend nunca fala direto com o Render p/ chat;
  token do Render fica no backend (`agent`/`agent-exec`).
- Cron: nenhum segredo literal em `cron.job`; rotação/Vault só com janela
  aprovada pelo dono.

Testes oficiais: `node --test tests/*.test.mjs tests/*.test.mts` e
`cd frontend && npm test`; reporte números reais. Inventário antes de
publicar, um publicador só, migrations antes das functions que dependem
delas, deploy função a função. PR #24 não mergear sem o dono. Plano Copilot
pago não confirmado — não afirmar ativação.
