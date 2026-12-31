# AGENTS.md — acessos, caminhos e contrato de integração

> Este arquivo é a porta de entrada para qualquer agente que trabalhe neste repositório.
> Leia antes de mexer em qualquer coisa.
> Última conferência com o código: 2026-12-30 (números de teste dessa data).

## 1. Permissões (acesso total)
| Agente | Leitura | Escrita (commit/push/PR) | Observação |
|---|---|---|---|
| Dono do repo (mlk010173) | sim | **sim** | autoridade final |
| Superagent Base44 (agente principal) | sim | **sim** | mantém o ecossistema |
| ChatGPT / OpenAI (conector GitHub) | sim | **sim** | acesso total concedido pelo dono |
| Copilot / outros agentes | sim | **sim** | mesmo contrato abaixo |

Todo agente com escrita deve: rodar os testes antes do push, não quebrar contrato de rota abaixo, e nunca commitar segredo.

## 2. Mapa de caminhos (onde está cada coisa)
```
frontend/                FONTE do app (Vite + React, HashRouter) — é aqui que se edita
frontend/src/pages/Home.jsx   chat principal (stream, atividade do agente, replay)
frontend/src/lib.js           ligação com Supabase (Auth, Edge Functions, stream SSE)
frontend/src/agent-activity/  store de atividade (atividade.js) + replay.js (histórico)
frontend/src/components/agent-activity/  feed/status/toasts da atividade
frontend/.env.production      valores PÚBLICOS do build (URL + anon key; RLS protege)
site/                    ESPELHO commitado do build de frontend/ (não editar à mão)
site/app/                cópia do mesmo build dentro do espelho (CI confere os dois)
supabase/functions/      Edge Functions (uma pasta por função; _shared/ = código comum)
supabase/functions/chat/      chat streaming + eventos de atividade (ver docs/agent-activity-ui.md)
supabase/migrations/     migrations SQL em ordem de data; rollbacks em supabase/rollbacks/
supabase/schema.sql      schema de referência (baseline; migrations são a evolução)
server/agent.mjs         agente Node do Render (ferramentas, MCP, computer, engines)
server/engine/           Tool Engine, agentes e Task Engine do servidor
server/computer.mjs      SKYNET COMPUTER (navegador controlado)
tests/                   testes Node do servidor/engines/roteador (node --test)
frontend/src/*.test.*    testes do frontend (vitest, junto do código)
scripts/verificar-bundle.mjs  falha se houver padrão de segredo no bundle
docs/                    contratos e auditorias (agent-activity-ui.md, tool-engine.md…)
vercel.json              serve site/ (outputDirectory) com rewrite SPA
render.yaml              blueprint do agente no Render (start: node server/agent.mjs)
.github/workflows/       ci.yml (testes+build+bundle), pages.yml, platform-smoke.yml
android/                 app Android (Gradle) — fora do fluxo web
mirror/                  captura de referência do site original (não é o app)
skynet-expansion-pack/   pacote histórico já aplicado em grande parte (referência)
integrations/registry.json  catálogo de conectores auditado (status por entrada; ver docs/conectores-publicos.md)
```

**Regra do espelho:** mexeu em `frontend/`, regenere `site/` no mesmo commit,
senão o CI reprova. Procedimento (o mesmo que o CI sugere):
```bash
cd frontend && VITE_BASE="./" npm run build -- --outDir ../site/app --emptyOutDir
rsync -a --delete --exclude app ../site/app/ ../site/
```

## 3. Rotas e endpoints (contrato — não renomear sem atualizar este arquivo)
### Supabase (base: https://rkgwhhtenfozdwzpvxjj.supabase.co)
Edge Functions em `supabase/functions/` (30 pastas em 2026-12-30). Principais:

| Rota | Método | Uso |
|---|---|---|
| `/functions/v1/chat` | POST | chat streaming (SSE AI SDK; `?protocol=legacy` = SSE canônico). Eventos de atividade `2:[{tipo:"atividade",evento}]` — contrato em `docs/agent-activity-ui.md`. Corpo aceita `anexos` (imagem multimodal `image_url` + requisito de visão no roteador, texto lido delimitado, binário só metadado honesto; `_shared/anexos.ts`), `ferramenta:{nome,args}` forçada pelo atalho do composer (allowlist `_shared/ferramenta-forcada.ts`; terminal/sandbox/MCP nunca) e `agente` especialista selecionado (conversa/pesquisador/programador/analista/criador/operador; pesquisador força `web_pesquisar`) |
| `/functions/v1/models` | GET | catálogo de modelos |
| `/functions/v1/modelos-provedor` | GET | modelos do provedor configurado |
| `/functions/v1/conversations` | GET/POST/PATCH/DELETE | listar (`?limite=&offset=&q=`, `temMais`; `fixada/arquivada/pasta` + `organizacaoDisponivel`, colunas da migration `20261231070000_conversas_organizacao.sql` — sem ela lista básica e PATCH de organização 503 honesto)/criar; `?id=` página mais recente de mensagens (`id, role, content, created_at, payload` enxuto ≤32KiB; `?limite=` até 500, `?antes=<created_at>\|<id>`, `temMais`/`proximoCursor`; sem a coluna payload cai p/ select sem ela); PATCH `?id=` `{title?,fixada?,arquivada?,pasta?}`; DELETE via RPC transacional `apagar_conversa` (migration renumerada na fila B, fallback pré-migration) |
| `/functions/v1/auth-code` | POST | `{action: signup\|login\|recover\|newcode}` — código de 12 dígitos, devolve `code` + `session`; signup cria `auth.users` + `auth_codes` + `accounts` (mesmo código, `auth_user_id` vinculado, recovery não verificado) com rollback dos três em falha; login de conta `blocked` responde 403 sem cunhar sessão; sessão opaca expira após 30d sem uso em todas as funções (`_shared/sessao.ts`) e JWT de conta bloqueada é recusado onde `jwtInvalidadoParaAuthUser` é conferido |
| `/functions/v1/auth` | GET/POST | conta (`?action=…`): cadastro/login/recuperação por e-mail. Rotação de código (new-code/admin/recuperação pós-uso) invalida sessões anteriores: opacas revogadas, JWT com `iat` ≤ `accounts.sessions_invalidated_at` recusado em todas as functions e `auth.sessions` apagada (refresh morre) — migration `20261231080000`, regra em `_shared/sessao-invalidacao.ts`. E-mail de recuperação: Resend primeiro (`_shared/resend.ts`: timeout 10s, Idempotency-Key por linha do outbox, 429 com Retry-After); domínio não verificado/sem chave cai para o Gmail do dono (secrets `GMAIL_*` existentes, `_shared/gmail.ts` — refresh com cooldown pós-falha, fallback p/ access token fixo, 429/quota = `limite_excedido`, rede = `indisponivel`); os dois recusando, erro honesto gravado em `email_outbox` e visível na resposta; cota diária falha fechado se a contagem falhar |
| `/functions/v1/conta-excluir` | POST | excluir a PRÓPRIA conta: `{confirmacao:"EXCLUIR"}` + sessão (JWT ou x-session); recusa id no corpo, chamada interna e admin; RPC `excluir_minha_conta` (só service_role) apaga accounts+auth.users+resíduos sem FK; espelho Firestore apaga antes ou aborta |
| `/functions/v1/imagem` `/functions/v1/midia` `/functions/v1/video` | POST | geração de imagem/mídia/vídeo (503 honesto se o provedor não tiver o endpoint) |
| `/functions/v1/agent` `/functions/v1/agent-exec` | POST | ponte autenticada para as ferramentas do agente (guarda o token do Render) |
| `/functions/v1/memorias` | GET/POST | memória de longo prazo do usuário |
| `/functions/v1/permissoes` | POST | decisão de permissão de ferramenta (`?action=decidir`) |
| `/functions/v1/lembretes` `/functions/v1/automations-tick` `/functions/v1/automations-run` | GET/POST | lembretes e automações |
| `/functions/v1/crm` `/functions/v1/computer` `/functions/v1/sandbox` `/functions/v1/devtool` | GET/POST | CRM, computador, sandbox de código, devtool |
| `/functions/v1/integracoes` `/functions/v1/skills` `/functions/v1/mcp` `/functions/v1/api` | GET/POST | integrações (cache 30s do isolate + 30/min por IP; inclui status Resend/Gmail só por presença de secret), habilidades, MCP, API pública |
| `/functions/v1/conectores` | GET/POST | conectores públicos sem chave (32 adaptadores reais; GET lista, POST `{id,params}` executa; verify_jwt=true; POST 60/min por IP, fila por provedor com teto de 5, erro com `codigo` desconhecido/parametro/limite/upstream e 429+Retry-After) |
| `/functions/v1/email` (só admin, 60/min por identidade+IP) `/functions/v1/print` `/functions/v1/diag` `/functions/v1/keepalive` `/functions/v1/mock-llm` | — | e-mail, captura de tela, diagnóstico, keepalive, mock de LLM p/ teste |
| `/functions/v1/status` | GET | saúde: pública só com agregados (detalhe operacional só admin/dev, `private, no-store`), cache de corpo 30s + probes 5min, ping/download/upload com login+rate limit; performance/telemetria em `docs/PERFORMANCE-TELEMETRIA.md` |
| `/functions/v1/manutencao` | GET/POST | estado de manutenção (contrato único, `docs/manutencao-estado.md`): GET público `no-store` com `bypass_permitido` calculado no servidor (só admin), fail-open `medido:false`; POST só admin (`expira_em`/`prazo_minutos` = auto-desligar, teto 7d); guard 503+Retry-After nas escritas. Página estática `frontend/public/manutencao.html` |
| `/rest/v1/<tabela>` | CRUD | PostgREST com RLS (sessão do usuário; `anon` só onde a política libera; `service_role` ignora RLS e NUNCA vai ao navegador) |

Tabelas principais (migrations + schema): `accounts`, `conversations`, `messages`,
`auth_codes`, `notifications`, `user_settings`, `anon_requests`, `agent_memory`,
`memoria_itens`/`memoria_resumos`/`memoria_log`, `agent_tasks`/`agent_task_steps`,
`chat_execucoes`, `computer_sessions`, `lembretes`, `automations`/`automations_runs`,
`crm_contatos`/`crm_negocios`/`crm_atividades`, `image_jobs`/`image_requests`,
`model_health`/`model_registry`, `uso_modelos`, `api_keys`/`api_log`,
`user_integrations`, `sandbox_arquivos`/`sandbox_historico`, `task_queue`,
`acc_*` (conta/permissões/uso), `knowledge_documents`/`knowledge_chunks`.
`agent_activity_events` existe como migration
(`20261230010000_agent_activity_events.sql`, + `20261231020000` cancelled/
message_id e `20261231030000` retenção diária pg_cron) **ainda não aplicada
em produção**: o chat grava fail-soft via `EdgeRuntime.waitUntil`
(`supabase/functions/_shared/atividade-emissor.ts`: planning único,
model.fallback com origem/destino reais) e o frontend lê com replay
fail-soft, então nada quebra antes de aplicar — mas também nada persiste
nem a retenção roda até lá.

### Render — agente (`https://skynet-agent.onrender.com`)
| Rota | Método | Uso |
|---|---|---|
| `/health` | GET | `{ok, servico, versao, ferramentas, computador, engine}` |
| `/tools` | GET | catálogo das ferramentas |
| `/mcp` | POST | JSON-RPC (`initialize`, `notifications/initialized`, `tools/list`, `tools/call` só do catálogo de 11, `ping`) |
| `/tools/web_pesquisar` | POST | `{consulta}` — Google News + Bing + Wikipedia |
| `/tools/abrir` | POST | `{url}` — https only, anti-SSRF |
| `/tools/imagem` | POST | `{prompt}` |
| `/tools/terminal` | POST | `{cmd}` — exige `Authorization: Bearer $AGENT_TOKEN` (401 sem) |
| `/tools/memoria_salvar` `/tools/memoria_buscar` | POST | memória de longo prazo (usa Supabase) |
| `/tools/calcular` `/tools/moeda` `/tools/clima` `/tools/hora` `/tools/perguntar` | POST/GET | dia a dia + cérebro de IA (perguntar chama a função chat) |
| `/compute` | POST | SKYNET COMPUTER (ações de navegador) |
| `/engine/tools` `/engine/agents` `/engine/executions` | GET | Tool Engine: registry, agentes, trilha (token) |
| `/engine/agents/select` `/engine/tools/:id` | POST | seleção de agente/plano; execução estruturada (token) |
| `/engine/tasks` `/engine/tasks/:id` `/engine/tasks/:id/cancel\|approve\|retry` | GET/POST | Task Engine: criar/consultar/cancelar/aprovar/retentar (token) |

Detalhe do Tool Engine/agentes/Task Engine: `docs/tool-engine.md`.

### Frontend (Vercel e Pages, HashRouter)
Rotas SPA (`frontend/src/App.jsx`): `/`, `/login`, `/sign-up`, `/recovery`,
`/reset-password`, `/widgets`, `/ferramentas`, `/permissoes`, `/crm`, `/codex`,
`/lembretes`, `/devtool`, `/arquivo`, `/computador`, `/inspecionar`, `/terms`,
`/privacidade`, `/site-permissions`, `/integracoes`, `/dashboard`, `/account`,
`/settings`. Rewrite catch-all para `index.html`.

## 4. Contrato de comunicação (tudo tem que conversar)
```
Navegador → site/ (espelho do build de frontend/, servido por Vercel / Pages)
              ↓ fetch direto (sessão do usuário + anon key, RLS decide)
         Supabase (edge functions + Postgres + Auth + Realtime)
              ↓ chamada interna
         chat → NVIDIA NIM (modelos) e embeddings

Render (agente) → Supabase (memória, imagens) → internet (pesquisa, páginas)
Render (agente) → chat (endpoint /tools/perguntar = raciocínio)
```
Regras do contrato:
1. **O frontend NUNCA fala com o Render direto para chat.** Chat é sempre `functions/v1/chat`; ferramenta do agente vai pela ponte `functions/v1/agent` (o token fica no backend).
2. **O Render nunca guarda estado próprio**: memória e dados vivem no Supabase.
3. **CORS**: funções e agente liberam `*`; endpoints com token exigem header explícito.
4. **Segredo só em variável de ambiente**, nunca no código nem no repo. O catálogo de conectores (`integrations/registry.json`, `frontend/src/data/connectors.json`) tem status honesto por entrada desde 2026-12-31: `ativo` (32, adaptador real sem chave com teste ao vivo), `requer_chave` (441), `requer_instancia` (84), `invalido` (7), `catalog_only` (2), `capacidade_interna` (2, MCP/cron) — detalhe e evidências em `docs/conectores-publicos.md`. Nunca marcar ativo sem adaptador + teste real.

## 5. Variáveis de ambiente (nomes — valores nunca no repo)
- Frontend (build Vite, públicas): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_AGENT_URL` (opcional), `VITE_BASE`. Valores de produção em `frontend/.env.production`; modelo em `.env.example`.
- Supabase (edge functions, secrets do painel): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `OPENAI_API_KEY` (chave do provedor/NVIDIA), `OPENAI_BASE_URL`, `SKYNET_MODELS` e demais `SKYNET_*`, `AUTH_CODE_PEPPER`, `CODE_ENC_KEY`, `AGENT_TOKEN`, `AGENT_URL`, `TICK_TOKEN`, `ADMIN_EMAILS`, `SKYNET_OPS_KEY`, `TURNSTILE_SECRET`, `RESEND_API_KEY`/`RESEND_FROM`, `MAIL_FROM`/`MAIL_SUPPORT`, `GMAIL_ACCESS_TOKEN`/`GMAIL_REFRESH_TOKEN`/`GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET` (refresh: docs/GMAIL-REFRESH.md), `HF_TOKEN`, `FIREBASE_SERVICE_ACCOUNT`, `SITE_URL`.
- Render (agente): `PORT`, `AGENT_TOKEN`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`.

## 6. Deploy (push na `main` publica)
| Alvo | Gatilho | URL |
|---|---|---|
| Vercel | push na `main` (serve `site/`) | https://skynetchat-xi.vercel.app |
| GitHub Pages | GitHub Actions (`pages.yml`, publica `site/`) | https://mlk010173.github.io/skynetchat/ |
| Supabase functions | `npx supabase functions deploy <nome> --project-ref rkgwhhtenfozdwzpvxjj` (manual; verify_jwt vem do `supabase/config.toml` — **nunca** `--no-verify-jwt` genérico: agent-exec/conectores/email/integracoes são `true` em produção) | — |
| Supabase migrations | manual, com revisão do dono (não há deploy automático de migration) | — |
| Render | push na `main` (auto-deploy, `render.yaml`) | https://skynet-agent.onrender.com |

CI (`.github/workflows/ci.yml`, push na `main` + PR): testes do frontend,
build, espelho `site/` conferindo com o build, `verificar-bundle` no espelho e
no build, e a suíte Node completa. Atenção: push de arquivo em
`.github/workflows/` pode ser recusado para conectores/agentes sem permissão
de workflow — nesse caso o dono sobe o arquivo pela interface web do GitHub
(rota browser) ou concede a permissão.

## 7. Antes de dar push
```bash
cd frontend && npm ci && npm test     # frontend (291 testes em 2026-12-30)
node --test tests/*.test.mjs tests/*.test.mts   # servidor/engines/roteador (89 em 2026-12-30, Node 24)
node scripts/verificar-bundle.mjs site          # sem padrão de segredo no espelho
# mexeu em frontend/? regenere o espelho (seção 2) e confira o build:
cd frontend && VITE_BASE="./" npm run build
curl -s https://skynet-agent.onrender.com/health   # versão e nº de ferramentas
```
`tests/computer.local.mjs` e `frontend/tests/*.mjs` são scripts manuais de
verificação (exigem ambiente/rede), fora das suítes automáticas.

## 8. Proibido
- Commitar chave, token ou senha (usar variável de ambiente no painel).
- Renomear rota/endpoint sem atualizar a seção 3 deste arquivo.
- Fazer push de código que não passa nos testes, ou com o espelho `site/` desatualizado.
- Editar `site/` à mão (é build gerado de `frontend/`).
- Apagar `supabase/functions/*` sem substituir a rota correspondente.
- Expor `service_role` (ou qualquer segredo) no frontend/bundle.
