# Auditoria de schema, memória, observabilidade e segurança — Frente C (2026-12-28)

Base: `origin/main` `80de17f`, branch `missao/memoria-obs`. Fontes auditadas:
`supabase/schema.sql`, `supabase/migrations/*` (baseline 20261108, memória
20261115, uso/execuções 20261115), Edge Functions `memorias`, `conversations`,
`chat`, `auth`, `_shared/*`, `server/agent.mjs`, `frontend/src/lib.js` e o
bundle publicado em `site/`. **Nada foi aplicado em produção** (sem push,
sem deploy, sem migração aplicada): a migração nova é arquivo para revisão.

## Achado central

O schema estava à frente do código: `memoria_itens`/`buscar_memorias` e
`uso_modelos`/`atividades_agente` existiam nas migrations, mas **nenhum
código gravava ou lia essas tabelas** (busca por `memoria_itens` e
`uso_modelos` em `supabase/functions`, `frontend/src` e `server` retornava
só as migrations). A memória real era fragmentada em três lugares:
`acc_memory` (chave/valor da conta), `agent_memory` (rascunho automático do
chat, sem dono estruturado — `email` guarda conta/uid/e-mail) e
`messages.embedding` vector(2048) via `match_memories`. Esta frente liga o
Memory Engine ao chat e à função `memorias` com fail-soft: sem a migração
aplicada, o comportamento antigo continua e nada finge sucesso.

A causa raiz de parte da fragmentação é a **identidade dupla**: login por
código usa `accounts.id`, Supabase Auth usa `auth.users.id`, e várias tabelas
(`memoria_itens.user_id`, `uso_modelos.user_id`, `atividades_agente.user_id`)
só aceitavam o segundo. A migração acrescenta `account_id` e afrouxa o
`NOT NULL` de `user_id` nessas três tabelas (com CHECK de dono), que é o
único passo não-puramente-aditivo — ver "Bloqueios/decisões".

## Schema da missão × o que existe

| Estrutura da missão | Estado antes | Equivalente existente | Nesta frente |
|---|---|---|---|
| `profiles` | parcial | `accounts` (tier/role/nickname) + `user_settings` | sem tabela nova; documentado o gap de identidade dupla |
| `conversations` | existe | `conversations` (user_id + account_id, RLS) | validação/rate limit/correlação na função |
| `messages` | existe | `messages` (+ tsvector, embedding 2048) | `+ execucao_id` (correlação) |
| `agent_runs` | parcial | `chat_execucoes` (idempotência) + `atividades_agente` | `+ account_id/origem/modelo/duracao_ms/erro_codigo` em `chat_execucoes` |
| `agent_steps` | **faltava** | — (etapas só iam no SSE) | tabela nova, RLS leitura do dono |
| `agent_tool_calls` | **faltava** | `acc_pedidos` (autorização, não execução) | tabela nova, só `args_hash` (sem argumentos) |
| `user_memories` | existe, não ligado | `memoria_itens` + `acc_memory` + `agent_memory` | ligado ao chat/`memorias`; `+ account_id, expira_em` |
| `memory_embeddings` | embutido | `memoria_itens.embedding` vector(1536); `messages.embedding` vector(2048) | mantido embutido; divergência de dimensão registrada abaixo |
| `knowledge_documents/chunks` | **faltava** | — | tabelas novas com pgvector 1536 + full-text, RLS do dono |
| `model_registry` | parcial | catálogo em código (`_shared/router.ts`) + `model_health` (saúde) | tabela nova vazia (sem seed inventado) |
| `model_usage` | existe, não gravado | `uso_modelos` + view `uso_modelos_resumo` | chat passa a gravar (fail-soft); `+ account_id/estado/erro_codigo/origem` |
| `user_integrations` | **faltava** | função `integracoes` sem tabela própria | tabela nova **sem token** (só `segredo_ref`) |
| `agent_permissions` | existe | `acc_permissoes` + `_shared/permissoes.ts` | sem mudança |
| `agent_settings` | parcial | `user_settings.dados` jsonb + `memoria_config` | sem tabela nova |
| `task_queue` | parcial | `automations`/`automations_runs`, `image_jobs`, `acc_pedidos` | fila genérica nova com lease/retry, RLS do dono |

Migração: `supabase/migrations/20261228010000_missao_memoria_obs.sql`
(aditiva, idempotente, RLS por usuário em tudo que é novo, `anon` revogado).
Rollback: `supabase/rollbacks/20261228010000_missao_memoria_obs_down.sql`
(derruba só o que a migração criou; avisa sobre dados e sobre o `NOT NULL`).

Detalhe de RLS: `accounts` tem RLS sem política, então subquery direta nas
políticas voltaria vazia para o autenticado. A migração cria
`public.conta_vinculada(uuid)` (`security definer` estreita, só responde se a
conta é do `auth.uid()`) e usa ela nas políticas de dono-conta.

## Memory Engine

Núcleo puro já existia em `supabase/functions/_shared/memoria.ts`
(classificação, extração de candidatos, detecção de sensível, dedupe,
resumo extrativo, contexto com orçamento). Acrescentado nesta frente, com os
**mesmos pesos do SQL** `buscar_memorias` (0.6 vetor + 0.3 texto + 0.1
recência/importância):

- `pontuarRelevancia(item, consulta, agora)` — relevância testável fora do banco;
- `estaExpirada` / `calcularExpiraEm` — expiração por `expira_em` ou pela
  retenção de `memoria_config.retencao_dias`;
- `filtrarRecuperaveis(itens, {donos, consulta, projeto, limite, ...})` —
  isolamento (só dono), ativo, não sensível, não expirado, projeto
  permitido, ordenado por relevância; sem dono identificado, nada volta;
- `planejarExclusao(itens, donos, ids|null)` — exclusão pelo usuário só
  inclui item do próprio dono.

Ligação (contrato preservado, tudo fail-soft):

- `memorias`: `list/read/delete` antigos intactos sobre `agent_memory`;
  ações novas `create` (recusa sensível com 422, dedupe por hash, respeita
  `memoria_config`), `search` (RPC híbrida quando há, com confirmação de
  dono + filtro puro como segunda camada), `export`, `forget_all` (exige
  `confirmacao:"APAGAR"`, apaga `memoria_itens` + `agent_memory` do dono).
  Sem migração aplicada: `create/export` respondem 503 `schema_pendente`.
- `chat`: recupera `memoria_itens` relevantes (teto 800ms, orçamento de
  400 tokens via `montarContexto`) e injeta no prompt final — corrigindo de
  quebra o bloco de memórias antigas, que ia para `systemParts` e sumia no
  prompt enxuto; extrai candidatos da mensagem (`extrairCandidatos`, que já
  recusa sensível) e grava em `memoria_itens` fora do caminho da resposta.

## Observabilidade

Módulo puro novo `supabase/functions/_shared/observabilidade.ts`:

- ID de execução: `resolverExecucaoId` (corpo `execucaoId` > header
  `x-execucao-id`/`x-request-id` > gerado; inválido é ignorado, nunca ecoado),
  `headersCorrelacao` para propagar e responder;
- log estruturado de uma linha JSON (`registrarLog`/`montarLog`) com redação:
  chaves de credencial removidas, conteúdo do usuário vira só `*_chars`,
  e-mails/JWT/chaves mascarados em qualquer string;
- `ColetorMetricas`: latência média/p95, sucesso/erro, tokens e tarefas por
  operação (só números; histórico persistido continua em `uso_modelos`).

Ligação nos pontos principais, sempre com o mesmo ID:

- frontend (`lib.js`): `api`, `streamChat`, `askOnce` e `runTool` enviam
  `x-execucao-id` (o do chat é o mesmo `execucaoId` de idempotência);
- `chat`: log de início/fim/erro/falha de stream, header na resposta SSE,
  `execucaoId` no meta de fim, gravação de uso em `uso_modelos` (tokens
  estimados marcados `estimado=true`, como já era no evento SSE);
- `memorias` e `conversations`: header + `execucaoId` no corpo, log por
  requisição (ação/método/status/duração/quantidade, sem conteúdo);
- worker (`server/agent.mjs`): resolve/eco o ID, log JSON por requisição no
  `finish`, e `perguntar` propaga ID no header e no corpo para a edge `chat`.

## Segurança

- **Varredura de segredo privado** (`_shared/seguranca.ts:detectarSegredos` +
  teste automatizado em `tests/memoria-obs.test.mts`): cobre chave privada
  PEM, JWT com papel `service_role` (decodifica o payload; JWT `anon` é a
  chave pública protegida por RLS e **não** é achado), `sb_secret_`, `sbp_`,
  `sk-`, `nvapi-`, `gsk_`, tokens GitHub/AWS/Google/Slack e atribuição
  embutida de nomes secretos. Resultado na base atual: **frontend, bundle
  `site/` e `frontend/.env.production` limpos** (o único padrão no fonte é a
  fixture `BEGIN RSA PRIVATE KEY` do teste de memória, fora do bundle; o
  teste de varredura exclui `*.test.*` e o detector é testado à parte).
- **Validação de entrada** (`_shared/seguranca.ts`): ação por allowlist, id
  uuid/bigint, texto com teto (estouro é erro, não truncamento calado),
  inteiro limitado, corpo objeto com teto de tamanho. Aplicada em
  `memorias` (todas as ações), `conversations` (id uuid, `q` ≤ 200, método),
  worker (corpo ≤ 64KB, memória com teto de texto/identificador, JSON
  inválido não derruba rota). Erros internos de `memorias` não vazam mais
  `error.message` do banco para o cliente.
- **Rate limit onde faltava**: `memorias` (240 leituras/min, 60 escritas/min
  por identidade) e `conversations` (240/min por dono) ganharam limitador em
  memória por isolate (`criarLimitador`, janela fixa, testável). Limitação
  honesta: não é compartilhado entre instâncias; o limite persistido no
  Postgres (`_shared/limite.ts`/`rate_bater`) continua onde já existia
  (chat anônimo, auth, api, mcp, computer) e é o caminho para endurecer
  estas duas funções depois, se o volume pedir.

## Testes (evidência)

- Novos: `node --test tests/memoria-obs.test.mts` — **14/14** (relevância,
  expiração, isolamento, exclusão, resumo/contexto, correlação, log sem
  segredo/conteúdo, métricas, validação, rate limit, detector, varredura do
  bundle, migration/rollback).
- Existentes: `node --test` em `tests/` (agent, agent-security, computer,
  router, models + os novos) — **44/44**; frontend `vitest run` completo —
  **225/225** (18 arquivos, incluindo os 43 de `memoria-core`).
- Sintaxe dos arquivos alterados conferida com esbuild (sem Deno nesta
  máquina, então sem typecheck das Edge Functions — registrado como limite).

## Bloqueios e decisões para o Pedro

1. **Migração não aplicada** (por desenho da missão). Até aplicar
   `20261228010000`, `memoria_itens`/`uso_modelos` só funcionam para quem tem
   `auth.users` e se as migrations de 20261115 estiverem aplicadas em
   produção — o que esta frente não verificou no banco (sem acesso/segredo).
   O código degrada com honestidade nesse cenário.
2. **Afrouxar `NOT NULL`** de `user_id` em `memoria_itens`, `memoria_log` e
   `atividades_agente` (com CHECK de dono) é necessário para o login por
   código gravar memória/uso. É reversível, mas merece aprovação explícita
   antes de aplicar.
3. **Dimensões de embedding divergentes**: `memoria_itens`/`knowledge_chunks`
   usam 1536, `messages.embedding` usa 2048 (modelo NVIDIA). Unificar exige
   decisão de provedor/modelo de embedding e reindexação — fora desta frente.
4. `model_registry` e `knowledge_*` nascem vazios/sem produtor: popular o
   registro a partir do catálogo em código e criar a ingestão de documentos
   são os próximos passos naturais, não feitos aqui para não inventar dado.
5. `agent_steps`/`agent_tool_calls` têm schema e RLS, mas o chat ainda não
   grava passos/ferramentas neles (só log + uso). Ligar a gravação é
   trabalho seguinte, com o ID de execução já correlacionando.
6. Rate limit novo é por isolate (ver Segurança). Endurecer via
   `rate_bater` no Postgres fica como opção.
