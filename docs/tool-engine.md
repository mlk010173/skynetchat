# Tool Engine + agentes especializados + Task Engine

Frente B da Missão Super Agente. Evolui o que já existia (11 ferramentas do
Render, computer Playwright, edge `agent`/`agent-exec`/`mcp`, automações,
`_shared/permissoes.ts`) sem quebrar rota nem formato de resposta.

## Onde está

| Peça | Arquivo |
|---|---|
| Validador JSON Schema (subconjunto) | `server/engine/schema.mjs` |
| Tool Registry (contrato, permissão, aprovação, cota, timeout, trilha, anti-injeção) | `server/engine/tool-registry.mjs` |
| 10 agentes + seleção/coordenação/modelo | `server/engine/agents.mjs` |
| Task Engine (estados, progresso, retry, cancelamento, idempotência, histórico) | `server/engine/task-engine.mjs` |
| Registro das ferramentas reais + rotas `/engine/*` | `server/agent.mjs` |
| Espelho do contrato na edge (valida antes do proxy) | `supabase/functions/_shared/tool-engine.ts` + `supabase/functions/agent/index.ts` |
| Tabelas (aditiva/reversível, **não aplicada**) | `supabase/migrations/20261228010000_tool_task_engine.sql` |
| Testes | `tests/tool-engine.test.mjs`, `tests/task-engine.test.mjs`, `tests/engine-routes.test.mjs`, `tests/tool-engine-edge.test.mts` |

## Tool Registry

Cada ferramenta: `id`, `nome`, `descricao`, `inputSchema` (JSON Schema),
`permissao` (`READ` < `WRITE` < `ADMIN`), `sensivel`, `conteudoExterno`,
`timeoutMs`, `limite` por usuário (janela deslizante) e `handler`.

Registradas: as 11 da vitrine (`web_pesquisar`, `abrir`, `imagem`,
`terminal`, `memoria_salvar`, `memoria_buscar`, `calcular`, `moeda`,
`clima`, `hora`, `perguntar`) + `computer` (ações de `/compute/<acao>`,
`ADMIN`, sensível, conteúdo externo). A vitrine `/tools` segue com 11 e
ganha `id/permissao/timeoutMs/sensivel/conteudoExterno/inputSchema`; o MCP
`tools/list` passa a devolver o schema real.

Execução estruturada: `{ ok, status, toolId, executionId, resultado?, erro?,
duracaoMs, iniciadoEm, conteudoExterno?, injecao? }`, com `status` em
`completed|failed|invalid|denied|waiting_approval|rate_limited|timeout|cancelled`.
Antes do handler: ferramenta do agente → permissão → schema → aprovação
(sensível) → cota do usuário → cancelamento. Handler legado que devolve
`{ok:false,erro}` vira `failed` preservando o resultado original; as rotas
legadas desembrulham para o formato antigo.

Segurança: resultado de ferramenta com conteúdo externo volta marcado
(`conteudo_externo_nao_confiavel` na rota legada; `conteudoExterno` +
`injecao.suspeito` no estruturado) e `enveloparConteudoExterno()` delimita
o dado para o prompt. A trilha de execução guarda resumo de args sem
segredo (chaves sensíveis removidas, texto truncado) e aceita hook
`aoExecutar` para persistir (tabela `tool_executions` quando a migração
for aplicada). Limites por usuário são em memória do processo.

## Agentes especializados

`general, research, code, browser, file, data, automation, knowledge,
media, api` — cada um com especialidade, descrição, modelo preferencial e
alternativos (tier + padrões de id, os mesmos que o roteador já prefere:
bolt/lightning/qwen no rápido, super-vl no equilibrado, ultra/550b no
potente), ferramentas autorizadas, teto de permissão, limites
(passos/chamadas/timeout/paralelismo) e instruções.

- `selecionarAgente(texto, {ferramenta, agenteId})` pontua por palavras-chave
  (sem acento) e devolve ranking + motivos.
- `resolverModelo(agente, catalogo)` monta a fila concreta a partir do
  catálogo real (`SKYNET_CATALOG`); sem catálogo, devolve vazio — não
  inventa id de modelo.
- `planejarTarefa(texto)` quebra em passos (`;`, "depois", "em seguida"),
  atribui agente por passo, encadeia dependências e reconhece paralelismo
  ("ao mesmo tempo").
- `validarPlano(passos, registry)` barra ferramenta fora do agente, acima
  do teto de permissão, dependência inválida e estouro de passos.

Honestidade de capacidade: `file` é somente-leitura (não há ferramenta de
escrita de arquivo) e `code` não executa código arbitrário (terminal é
whitelist de diagnóstico) — declarado nas instruções dos agentes.

## Task Engine

> **Estado honesto (auditoria 30): órfão do produto.** É API interna do
> Render (`/engine/tasks`, token do agente), em memória do processo, sem
> chamador no chat/frontend e sem subagentes — ninguém delega nem recolhe
> resultado dele no fluxo do usuário. A visão da tarefa declara
> `persistencia: "memoria_do_processo"` e `ligadoAoChat: false`. Ligar ao
> chat é a pendência 2 abaixo, não um fato.

Estados `pending → queued → running → completed|failed|cancelled`, com
`waiting_approval` quando um passo sensível aguarda o usuário; `aprovar()`
retoma do mesmo passo. Progresso (`feitos/total/percentual`), histórico de
eventos, retry automático com backoff só em erro retriável
(timeout/exceção/erro da ferramenta; entrada inválida e negação não
retentam), retry manual de tarefa `failed`, cancelamento com
`AbortSignal` para a ferramenta em voo, idempotência por
`(userId, idempotencyKey)` (payload divergente é sinalizado), limite de
tarefas ativas por usuário e passos independentes em paralelo (teto 3 e o
paralelismo do agente). Execução é single-flight por tarefa (chamadas
concorrentes compartilham a mesma execução) e `aprovar()` só aceita passo
em `waiting_approval` de tarefa não-terminal.

Persistência: núcleo em memória com `snapshot()/restaurar()` (JSON;
`running` volta para `queued` após reinício) e hook `aoMudar`. A migração
`20261228010000_tool_task_engine.sql` cria `agent_tasks`,
`agent_task_steps` e `tool_executions` (RLS de leitura do dono, escrita só
service role, rollback comentado) — **não aplicada em produção**; falta o
adaptador que grava via hook quando ela for aplicada. Sem isso, reinício
do Render perde tarefas em voo (a trilha em memória também).

## Rotas novas (Render, exigem `Authorization: Bearer $AGENT_TOKEN`)

| Rota | Uso |
|---|---|
| `GET /engine/tools` | registry completo (12) |
| `GET /engine/agents` | 10 agentes |
| `POST /engine/agents/select` | `{texto}` → agente, ranking e plano |
| `POST /engine/tools/:id` | execução estruturada `{args, agenteId, permissao, aprovado}` |
| `GET /engine/executions` | trilha (`?userId=&toolId=`) |
| `POST /engine/tasks` | cria (e executa em 2º plano, salvo `executar:false`) |
| `GET /engine/tasks` / `GET /engine/tasks/:id` | lista/consulta com progresso |
| `POST /engine/tasks/:id/cancel\|approve\|retry` | cancela/aprova/retenta |

`/health` ganha `engine: { ferramentas_registradas, agentes }`.

## Pendências / próximos passos

1. Aplicar a migração (aprovação do dono) e ligar `aoMudar`/`aoExecutar`
   ao Supabase (service role) para persistência real entre reinícios.
2. Fazer a edge `chat` usar `selecionarAgente`/`planejarTarefa` (hoje a
   seleção está no Render; o chat ainda decide sozinho) e a aprovação da
   Task Engine conversar com `acc_pedidos` (`_shared/permissoes.ts`).
3. Espelhar o contrato na edge `mcp` (hoje só a edge `agent` valida).
