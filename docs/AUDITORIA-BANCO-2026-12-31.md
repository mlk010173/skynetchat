# Auditoria do banco — 2026-12-31 (frente 3/10, somente leitura)

Projeto Supabase `rkgwhhtenfozdwzpvxjj` (sa-east-1, ACTIVE_HEALTHY),
PostgreSQL 17.11. Todas as consultas desta auditoria foram `SELECT`
via Management API (helper `custom.supabase`); **nada foi alterado em
produção**. A única mudança proposta é a migration aditiva
`supabase/migrations/20261231090000_banco_fk_indexes_constraints.sql`
(branch `frente10/banco-schema`, **não aplicada**), com rollback em
`supabase/rollbacks/20261231090000_banco_fk_indexes_constraints_down.sql`
e guarda em `tests/banco-schema.test.mjs`.

## Estado medido

| Item | Valor |
|---|---|
| Tamanho do banco | ~44,7 MiB (46.913.203 bytes) |
| Tabelas em `public` | 51 (+ 2 views: `crm_resumo`, `uso_modelos_resumo`, ambas `security_invoker=true`) |
| Colunas | 497 |
| PKs / FKs / CHECKs / UNIQUEs | 51 / 53 / 45 / 5 — nenhuma constraint `NOT VALID` |
| Índices | 159 — nenhum inválido/não-pronto, nenhum grupo exatamente duplicado |
| RLS | ligado nas 51 tabelas; 45 policies; 25 tabelas sem policy (server-only, acesso só via `service_role`) |
| Grants cliente | `anon`: nenhum. `authenticated`: só 9 tabelas/views (`agent_activity_events` SELECT, `automations(_runs)`, `conversations`, `image_jobs`, `messages` SELECT, `notifications`, `user_settings`, `uso_modelos_resumo` SELECT) |
| `auth.users` | 166 |
| Extensões | pg_cron 1.6.4, pg_net, pg_stat_statements, pg_trgm, pgcrypto, plpgsql, supabase_vault, unaccent, uuid-ossp, vector 0.8.2 (em `public`) |
| pg_cron | 6 jobs ativos (limpezas, automações, keepalive, backup diário, retenção de activity) |
| Maiores tabelas | `messages` 989 linhas / 5,5 MiB total (índice GIN de busca 288 KiB), `backups_snapshots` 5 linhas / 2,25 MiB, `automations_runs` 918, `notifications` ~1.005, `rate_hits` ~1.985, `conversations` 440, `agent_activity_events` 246 |

Toda tabela tem PK. As policies de dono duplo
(`auth.uid() = user_id OR conta_vinculada(account_id)`) estão nas
tabelas novas; `conversations`/`messages`/`automations` ainda só
reconhecem `user_id` no RLS (contas só-código leem via Edge Function
com `service_role` — comportamento conhecido, não é achado novo).

## Achado 1 — 10 FKs sem índice (corrigido na migration proposta)

Sem índice com a coluna da FK como prefixo, todo `DELETE` no pai faz
seq scan no filho para executar CASCADE/SET NULL:

`admin_audit_log.actor_account_id`, `agent_steps.user_id`,
`agent_tool_calls.step_id`, `agent_tool_calls.user_id`,
`image_jobs.referencia_de`, `knowledge_chunks.account_id`,
`knowledge_chunks.user_id`, `memoria_itens.substitui`,
`memoria_log.account_id`, `tool_executions.task_id`.

A migration cria um índice parcial (`WHERE coluna IS NOT NULL`) para
cada uma — todas as colunas são nullable e a FK só procura não-nulos.

## Achado 2 — constraints que os dados já satisfazem (na migration)

- `conversations` era a única tabela de dono duplo sem o CHECK de
  dono: 440 linhas, **0** com `user_id` e `account_id` ambos NULL
  (e 0 com ambos preenchidos). O único insert do código
  (`supabase/functions/chat/index.ts`) sempre grava exatamente um.
  → `conversations_dono_check`.
- `accounts.auth_user_id` não tinha FK para `auth.users`: 22 contas,
  3 vinculadas, **0 órfãs**, já com índice único parcial. Apagar um
  usuário Auth deixava o vínculo pendurado.
  → `accounts_auth_user_id_fkey ... ON DELETE SET NULL` (desvincula,
  não apaga a conta; a RPC `excluir_minha_conta` apaga `accounts`
  antes de `auth.users`, então não é afetada).

Pré-checagem antes de aplicar (deve retornar 0 e 0):

```sql
select count(*) from public.conversations
 where user_id is null and account_id is null;
select count(*) from public.accounts a
 where a.auth_user_id is not null
   and not exists (select 1 from auth.users u where u.id = a.auth_user_id);
```

## Achado 3 — órfãos reais nas colunas lógicas sem FK (NÃO corrigir com FK agora)

Contagens medidas (órfãs / não-nulas). São resíduos de contas
apagadas antes de a RPC `excluir_minha_conta` passar a limpar essas
tabelas manualmente:

| Coluna lógica | Órfãs | Leitura |
|---|---|---|
| `acc_uso.account_id` → accounts | 76 / 86 | histórico de uso de contas que não existem mais |
| `api_log.account_id` → accounts | 24 / 34 | log; FK com CASCADE apagaria log, SET NULL é o desenho certo se um dia |
| `api_log.key_id` → api_keys | 10 / 16 | idem |
| `acc_memory.account_id` → accounts | 3 / 4 | memória de conta apagada |
| `agent_activity_events.conversation_id` → conversations | 56 / 246 | eventos de conversas apagadas (retenção de 30d já roda) |
| `uso_modelos.conversa_id` → conversations | 8 / 62 | uso de conversa apagada |
| `acc_pedidos.conversa_id` → conversations | 2 / 33 | pedidos antigos |
| `agent_memory.user_id` → auth.users | 0 / 23 (11 NULL) | candidata a FK CASCADE futura; identidade legada também mora em `email`, por isso fora desta migration |
| `chat_execucoes.conversa_id`, `memoria_log.item_id` | tabelas vazias | sem órfãos; FK opcional quando houver uso |

Criar FK nessas colunas hoje ou falha na validação ou apaga
histórico no cascade. Decisão separada: limpar órfãos (com backup) e
só então FK `ON DELETE SET NULL` nas de log/histórico, ou aceitar o
resíduo como histórico. As colunas `dono`/`conta` textuais
(crm, lembretes, sandbox, acc_pedidos, computer_sessions) guardam
UUID como texto (100% no formato UUID nas amostras) porque o dono
pode ser `accounts.id` **ou** `auth.users.id` — não têm FK possível
sem redesenho; a RPC de exclusão já as limpa pelos dois ids.

## Achado 4 — drift repo × produção

- `supabase_migrations.schema_migrations` tem 22 registros, o último
  de 2026-11-08. As 21 migrations do repo foram aplicadas direto via
  SQL (helper), **sem registro** — `supabase db push`/CLI tentaria
  reaplicá-las. Elas são idempotentes em geral, mas o histórico
  oficial não reflete a produção. Recomendação: registrar as versões
  já aplicadas (`supabase migration repair --status applied ...`) ou
  adotar o CLI daqui em diante; não fazer isso sem conferir uma a uma.
- `backups_snapshots` (5 linhas, 2,25 MiB, JSONB com contas/
  conversas/mensagens/memórias) e a função `skynet_backup_diario`
  (cron `skynet-backup-diario`, 04:10) existem em produção **sem
  migration no repo**. RLS ligado, sem policy e sem grant cliente —
  só `service_role`. Falta: versionar o DDL no repo e definir
  retenção (hoje cresce ~450 KiB/dia sem limpeza visível).
- `supabase/schema.sql` é baseline antiga; não reflete as tabelas
  pós-2026-12-28. As migrations são a fonte de verdade.

## Achado 5 — índices redundantes (relato, sem DROP nesta frente)

Medidos por definição (não só `idx_scan=0`, que em banco pequeno não
prova inutilidade):

- `accounts_id_idx` — idêntico à PK `accounts_pkey` (o planner usa o
  duplicado: 163 scans × 0 da PK).
- `acc_uso_owner_dia` — prefixo exato da PK `(account_id, dia)`.
- `agent_task_steps_task_idx` — idêntico ao UNIQUE `(task_id, indice)`.
- `messages_conversation_idx` `(conversation_id, created_at)` ≈
  `idx_messages_conv_data` `(conversation_id, created_at DESC)` —
  btree varre nos dois sentidos; um dos dois sobra (90 KiB).
- `conv_account_idx` — prefixo de `idx_conv_account_data` e de
  `conversations_organizacao_idx`.
- `accounts_email_idx` — coberto pelo único parcial
  `accounts_recovery_email_unico` para qualquer busca por igualdade.
- `automations`: 3 índices sobre `user_id` (`idx_automations_user_id`,
  parcial `automations_active_user_id_idx`, `idx_automations_ativo_user`).

DROP não é aditivo: fica para frente própria, um por vez, com
`EXPLAIN` antes/depois. Ganho é pequeno (banco de 45 MiB); o custo
real hoje é escrita extra em `messages`/`conversations`.

## Achado 6 — operação

- Seq scans altos são em tabelas minúsculas (`accounts` 22 linhas,
  `model_health` 19, `automations` 4): planner correto, sem ação.
- Dead tuples modestos (`messages` 149/989, `notifications` 71);
  autovacuum/autoanalyze rodando. Sem ação.
- **Segredo em `cron.job`**: os comandos dos jobs
  `skynet-automacoes` e `skynet-keepalive` embutem credencial em
  texto puro na definição do job (visível para quem lê `cron.job`).
  Não reproduzido aqui. Recomendação: mover para o Vault
  (`vault.decrypted_secrets`) e rotacionar o token de tick, já que
  ele já esteve em definição legível. Fora do escopo aditivo desta
  frente — precisa de coordenação com a Edge Function que valida.

## Como aplicar (quando o dono aprovar)

1. Rodar a pré-checagem do Achado 2 (0 e 0).
2. `python3 ~/workspace/custom-connectors/custom.supabase/bin/supabase_api.py sql-file supabase/migrations/20261231090000_banco_fk_indexes_constraints.sql`
3. Conferir: a consulta de FKs sem índice retorna 0 linhas e as duas
   constraints existem validadas.
4. Rollback, se precisar: `supabase/rollbacks/20261231090000_banco_fk_indexes_constraints_down.sql`
   (remove só índices/constraints criados; nenhum dado tocado).
