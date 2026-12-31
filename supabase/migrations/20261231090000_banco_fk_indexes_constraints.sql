-- SKYNET · frente banco (2026-12-31): índices das FKs sem índice +
-- duas constraints que os dados vivos já satisfazem.
--
-- Auditoria somente leitura em produção (ref rkgwhhtenfozdwzpvxjj,
-- PG 17.11) em 2026-12-31 — detalhe em docs/AUDITORIA-BANCO-2026-12-31.md:
--   * 51 tabelas + 2 views em public, 53 FKs, 51 PKs, 45 CHECKs,
--     5 UNIQUEs, 159 índices, nenhum índice inválido, nenhuma
--     constraint NOT VALID.
--   * 10 FKs sem nenhum índice com a coluna da FK como prefixo: todo
--     DELETE no pai (accounts/auth.users/agent_steps/...) faz seq scan
--     no filho para o CASCADE/SET NULL. São exatamente os 10 abaixo.
--   * conversations: 440 linhas, 0 com user_id e account_id ambos
--     NULL (e 0 com ambos preenchidos); o único insert do código
--     (functions/chat) sempre grava exatamente um dono. As demais
--     tabelas de dono duplo já têm esse CHECK; conversations era a
--     exceção.
--   * accounts.auth_user_id: 22 contas, 3 vinculadas, 0 órfãs em
--     relação a auth.users, já com índice único parcial. Faltava a FK:
--     apagar um auth.users deixava auth_user_id pendurado.
--
-- O QUE ESTA MIGRATION NÃO FAZ (de propósito, ver relatório):
--   * Não cria FK nas colunas lógicas com órfãos medidos
--     (acc_uso.account_id 76/86 órfãs, api_log.account_id 24/34,
--     acc_memory.account_id 3/4, agent_activity_events.conversation_id
--     56/246, uso_modelos.conversa_id 8/62, ...). FK ali ou falha na
--     validação ou apaga histórico no cascade; a limpeza é decisão
--     separada, com a RPC excluir_minha_conta já apagando os resíduos.
--   * Não remove índices redundantes medidos (accounts_id_idx = PK,
--     acc_uso_owner_dia = prefixo da PK, agent_task_steps_task_idx =
--     UNIQUE, messages_conversation_idx ≈ idx_messages_conv_data,
--     conv_account_idx = prefixo, accounts_email_idx ⊂ único parcial).
--     DROP não é aditivo; fica para uma frente própria com EXPLAIN.
--
-- ADITIVA e IDEMPOTENTE. Índices parciais (WHERE coluna IS NOT NULL):
-- todas as 10 colunas são nullable e o CASCADE/SET NULL só procura
-- valores não-nulos, então o parcial cobre a FK e fica menor.
-- Sem CONCURRENTLY: as tabelas são pequenas (maior filho aqui tem
-- ~250 linhas) e CONCURRENTLY não roda dentro da transação da
-- migration nem do sql-file do helper.
-- Rollback em supabase/rollbacks/20261231090000_banco_fk_indexes_constraints_down.sql.

-- 1) Índices das 10 FKs sem índice -------------------------------------
create index if not exists admin_audit_log_actor_idx
  on public.admin_audit_log (actor_account_id)
  where actor_account_id is not null;

create index if not exists agent_steps_user_idx
  on public.agent_steps (user_id)
  where user_id is not null;

create index if not exists agent_tool_calls_step_idx
  on public.agent_tool_calls (step_id)
  where step_id is not null;

create index if not exists agent_tool_calls_user_idx
  on public.agent_tool_calls (user_id)
  where user_id is not null;

create index if not exists image_jobs_referencia_idx
  on public.image_jobs (referencia_de)
  where referencia_de is not null;

create index if not exists knowledge_chunks_account_idx
  on public.knowledge_chunks (account_id)
  where account_id is not null;

create index if not exists knowledge_chunks_user_idx
  on public.knowledge_chunks (user_id)
  where user_id is not null;

create index if not exists memoria_itens_substitui_idx
  on public.memoria_itens (substitui)
  where substitui is not null;

create index if not exists memoria_log_account_idx
  on public.memoria_log (account_id)
  where account_id is not null;

create index if not exists tool_executions_task_idx
  on public.tool_executions (task_id)
  where task_id is not null;

-- 2) conversations sempre tem dono (user_id XOR account_id na prática;
--    o CHECK exige pelo menos um, igual às outras tabelas de dono duplo)
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'conversations_dono_check'
      and conrelid = 'public.conversations'::regclass
  ) then
    alter table public.conversations
      add constraint conversations_dono_check
      check (user_id is not null or account_id is not null);
  end if;
end $$;

-- 3) accounts.auth_user_id -> auth.users, SET NULL: apagar o usuário
--    Auth desvincula a conta (login por código continua), nunca apaga
--    a conta em cascade. A RPC excluir_minha_conta apaga accounts
--    antes de auth.users, então não é afetada.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'accounts_auth_user_id_fkey'
      and conrelid = 'public.accounts'::regclass
  ) then
    alter table public.accounts
      add constraint accounts_auth_user_id_fkey
      foreign key (auth_user_id) references auth.users (id)
      on delete set null;
  end if;
end $$;
