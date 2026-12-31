# Real-Time Agent Activity UI — contrato de eventos de atividade

Eventos estruturados de atividade emitidos pela Edge Function `chat`
(`supabase/functions/chat/index.ts`) **junto** ao protocolo existente, sem
quebrá-lo: clientes antigos ignoram o tipo novo. Cada evento nasce de uma
operação real do fluxo (início, plano, ferramenta, modelo, fim, erro,
cancelamento) — nada é simulado nem emitido por timer.

## Transporte

Protocolo padrão (AI SDK), quadro de dados tipo `2:`:

```
2:[{"tipo":"atividade","evento":{ ... }}]
```

Protocolo legado (`?protocol=legacy`), SSE canônico:

```
data: {"atividade":{ ... }}
```

Os quadros existentes (`etapa`, `modelo`, `raciocinio`, `0:` texto, `3:` erro,
`d:` fim e os `data:{type:'response.*'}`) continuam exatamente como antes; o
evento de atividade é **adicional** e chega logo depois do quadro que o gerou
(a etapa/modelo correspondente, ou antes dos quadros finais no caso de
`agent.completed`/`agent.waiting`/`agent.failed`).

## Contrato do evento

```json
{
  "event_id": "uuid único do evento (crypto.randomUUID)",
  "task_id": "execucaoId da execução",
  "conversation_id": "uuid da conversa ou null",
  "agent_id": "agente do plano (ex.: pesquisador, programador, conversa)",
  "type": "agent.started | agent.planning | tool.started | ...",
  "status": "running | completed | failed | waiting | retrying",
  "title": "título curto para a timeline (ex.: Pesquisar na web)",
  "message": "mensagem curta e segura (sem prompt/resposta/argumentos)",
  "icon": "search | brain | tool | code | file | memory | model | check | error",
  "timestamp": "ISO 8601 UTC",
  "seq": 1,
  "metadata": { "ferramenta": "web_pesquisar", "ms": 1234, "fontes": 5 }
}
```

- `seq` é monotônico **por execução** (`task_id`), começando em 1: ordene a
  timeline por `seq`, não pelo relógio.
- `event_id` é único: use para deduplicar (ex.: evento ao vivo + replay da
  tabela).
- `metadata` é enxuta e sem conteúdo sensível: só `ferramenta`, `ms`,
  `fontes` (contagem), `modelo`, `modelo_origem`/`modelo_destino` (só no
  `model.fallback`), `modelos_tentados` (ids), `tentativas` (contagem),
  `modo`, `intencao`, `etapas` (contagem), `fallback`, `erro_chars`. Nunca
  prompt, resposta,
  argumentos de ferramenta ou segredo. O detalhe rico continua no quadro
  `etapa` existente, para quem já o consome.

## Tipos emitidos e de onde vêm (pontos reais)

| type | status | icon | ponto real no chat |
|---|---|---|---|
| `agent.started` | `running` | `brain` | abertura do stream (`response.in_progress`) |
| `agent.planning` | `completed` | `brain` | **primeira** etapa `plano`/`pensando`/`retomando` do Agent Core (único por execução; as etapas seguintes não duplicam o evento, só o quadro `etapa`) |
| `search.started` / `search.completed` / `search.failed` | `running`/`completed`/`failed` | `search`/`search`/`error` | etapa de `web_pesquisar`, `abrir`, `navegar`, `vendo` (lendo a fonte) |
| `file.processing` / `file.completed` / `file.failed` | idem | `file`/`file`/`error` | etapa de `arquivo`/`documento` |
| `code.started` / `code.completed` / `code.failed` | idem | `code`/`code`/`error` | etapa de `sandbox`, `terminal`, `devtool` |
| `tool.started` / `tool.completed` / `tool.failed` | idem | `tool` (ou `memory` p/ `memoria`) / `error` na falha | etapa de qualquer outra ferramenta real |
| `tool.waiting` | `waiting` | ícone da ferramenta | etapa de permissão aguardando autorização do usuário |
| `model.selected` | `running` | `model` | `enviaModelo` sem troca real de modelo (1 tentativa, ou hedge vencido pelo 1º lançado) |
| `model.fallback` | `retrying` | `model` | `enviaModelo` com origem **e** destino reais e distintos (`metadata.modelo_origem`/`modelo_destino`, `message` = `origem → destino`); sem vencedor (`auto`) nenhum evento de modelo é inventado |
| `model.retrying` | `retrying` | `model` | etapa `conferindo` executando: retry real de texto quando o modelo só devolveu raciocínio |
| `agent.waiting` | `waiting` | `tool` | `enviaFim` de permissão: a execução parou esperando autorização |
| `agent.completed` | `completed` | `check` | `enviaFim` normal |
| `agent.failed` | `failed` | `error` | `enviaErro` (uma vez por execução) |
| `agent.cancelled` | `cancelled` | `error` | callback `cancel()` do `ReadableStream` (cliente desconectou). **Só persiste** — não há como entregar ao cliente que já saiu |

`agent.planning` com status `completed` significa só que a fase de plano
terminou — a execução continua; o frontend não fecha o item do agente nem
mostra 100% por causa dele (só `agent.completed` conclui).

A categoria (`search`/`file`/`code`/`tool`) é decidida pelo **nome real** da
ferramenta executada. Etapa com estado desconhecido não gera evento (nada
inventado). `agent.completed`/`agent.failed`/`agent.waiting`/`agent.cancelled`
são terminais: no máximo um por execução.

## Como o frontend consome (implementado)

- Parser do stream em `frontend/src/lib.js`: quadro `2:` com
  `tipo === "atividade"` (ou, no legado, objeto com chave `atividade`)
  chama `handlers.onAtividade(evento)`.
- Store pura em `frontend/src/agent-activity/atividade.js`:
  `validarEvento`, `aplicarEvento` (dedup por `event_id`, ordenação por
  `seq`, isolamento por `conversation_id`/`task_id`), `mesclarHistorico`,
  feed agrupado, status atual, progresso honesto (percentual só quando
  mensurável) e toasts. Em `frontend/src/pages/Home.jsx` cada mensagem do
  assistente carrega o seu estado (`atividadeEventos`).
- Componentes em `frontend/src/components/agent-activity/AgentActivity.jsx`
  (`AgentActivityManager`, feed expansível, status dinâmico, indicador de
  pensamento, progresso, badges, skeletons, toasts), renderizados na
  mensagem quando há eventos.

## Replay ao abrir a conversa / reconectar (implementado)

`frontend/src/agent-activity/replay.js`, ligado em `Home.jsx` ao abrir uma
conversa (`onOpenConv`), ao voltar a ficar online (evento `online`) e na
reconexão do stream (`onReconectando`):

1. `buscarHistoricoAtividade` lê `agent_activity_events` pelo cliente
   Supabase já autenticado do frontend (PostgREST com a sessão do usuário;
   quem filtra é a RLS — leitura só do dono). **Nunca** `service_role` no
   navegador. Filtra por `conversation_id` (e `task_id` quando informado),
   paginando de 1000 em 1000 (`range`, desempate estável por `event_id`,
   dedup entre páginas) até o teto de 5000 eventos mais recentes — conversa
   com mais de 1000 eventos não perde o começo das tarefas recentes.
   Ordem refeita no cliente (`created_at`, depois `seq` dentro da tarefa).
   Colunas do banco
   (`event_type`, `created_at`) são mapeadas para o contrato ao vivo
   (`type`, `timestamp`) por `linhaParaEvento`.
2. **Fail-soft total**: sem sessão, tabela ainda não migrada
   (404/PGRST205), erro de rede ou exceção na primeira página devolvem
   lista vazia e o chat segue só com o ao vivo — nada quebra antes da
   migration ser aplicada. Erro numa página seguinte devolve o parcial
   já lido.
3. `associarHistoricoMensagens` agrupa por execução (`task_id`) e mescla
   cada tarefa na mensagem do assistente correspondente com
   `mesclarHistorico` (dedup com o que já chegou ao vivo, isolamento:
   evento de outra conversa não entra). A coluna `message_id` existe na
   migration corretiva `20261231020000` (nullable, ainda não preenchida
   pelo backend nem selecionada pelo replay — selecionar coluna de
   migration não aplicada derrubaria a leitura); se uma linha vier com
   `message_id`, ela casa direto com a mensagem dona. Sem ele, o
   casamento é: mensagem que já carrega aquela `task_id`
   (reconexão no meio do stream); senão a primeira resposta gravada depois
   do fim da execução, sem outra pergunta do usuário no meio — execução
   que falhou e não gerou resposta **não** é colada na resposta do turno
   seguinte e fica fora da tela. Limitação conhecida desse casamento por
   tempo: se uma execução e a resposta seguinte caírem no mesmo instante
   gravado, a ordem das mensagens decide.

## Persistência e retenção

- Tabela `public.agent_activity_events` (migration
  `20261230010000_agent_activity_events.sql`, rollback em
  `supabase/rollbacks/20261230010000_agent_activity_events_down.sql`).
- O chat grava via **service role**, **fail-soft** e fora do caminho
  crítico, mas **registrado no `EdgeRuntime.waitUntil`**
  (`_shared/atividade-emissor.ts`): fechar o stream logo após o evento
  terminal não perde a gravação. Sem `waitUntil` (dev/local), o fechamento
  aguarda os inserts pendentes com teto de 3s. Se a tabela ainda não
  existe ou o insert falha, o stream segue normalmente. Ou seja: **os
  eventos ao vivo funcionam antes da migration; a persistência só começa
  depois de aplicá-la.**
- Só grava com **dono identificado** (`user_id` ou `account_id`). Anônimo
  recebe os eventos ao vivo, mas não persiste (não haveria a quem a RLS
  entregar a leitura).
- RLS ligada, `anon` revogado, escrita só service role, leitura só do dono:
  `auth.uid() = user_id` OU conta vinculada (`accounts.auth_user_id`, via
  `public.conta_vinculada`, mesmo padrão das migrations anteriores).
- Índices: `(conversation_id, created_at)`, `(task_id, seq)`,
  `(user_id, created_at)`, `(account_id, created_at)`.
- Retenção: `public.limpar_agent_activity_events(dias)` apaga eventos com
  mais de `dias` (padrão 30) e retorna a contagem. Só `service_role` executa.
  O agendamento diário (03:23 UTC, job `limpar-agent-activity-events`) está
  na migration `20261231030100_activity_retencao_cron.sql` (rollback ao
  lado em `supabase/rollbacks/`): idempotente, exige a função da migration
  anterior e, se `pg_cron` não estiver disponível, emite `NOTICE` e a
  retenção segue manual — conferir em `cron.job` depois de aplicar.


## O que é real vs. pendente

Real nesta entrega:

- Emissão ao vivo de todos os tipos da tabela acima, nos dois protocolos,
  a partir dos pontos reais do fluxo, com `seq` monotônico e `event_id` único.
- Frontend consumindo ao vivo (store, componentes, toasts) e **replay**
  ao abrir a conversa, voltar online e reconectar o stream, com dedup,
  ordenação, isolamento e fail-soft (seção acima; testes em
  `frontend/src/agent-activity/replay.test.js`).
- Persistência fail-soft + migration/rollback idempotentes + função de
  retenção, prontos para revisão/aplicação.

Pendente (não prometer como pronto):

- **Migration não aplicada em produção** — sem ela, nada persiste e o
  replay lê vazio (fail-soft); o ao vivo funciona. Aplicar é decisão do
  dono, fora desta frente.
- **Assinatura Realtime** de `agent_activity_events`: não configurada; a
  atualização é por stream ao vivo + replay nos pontos acima.
- **Retenção agendada**: migration `20261231030000` pronta (job diário
  pg_cron + índice de varredura), **não aplicada** — até aplicar, a
  retenção de 30 dias não roda sozinha.
- `agent.cancelled` não é entregue ao vivo (o cliente já desconectou); ele
  só aparece no replay — e só se houver mensagem do assistente para
  associar (execução cancelada sem resposta gravada fica fora da tela).
- As tabelas `agent_steps`/`agent_tool_calls`/`tool_executions` continuam
  **não escritas pelo chat**; esta entrega usa só `agent_activity_events`.
