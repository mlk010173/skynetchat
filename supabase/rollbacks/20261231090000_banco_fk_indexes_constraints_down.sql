-- Rollback de 20261231090000_banco_fk_indexes_constraints.sql.
-- Remove só o que a migration criou; nenhum dado é tocado.
alter table public.accounts
  drop constraint if exists accounts_auth_user_id_fkey;
alter table public.conversations
  drop constraint if exists conversations_dono_check;
drop index if exists public.tool_executions_task_idx;
drop index if exists public.memoria_log_account_idx;
drop index if exists public.memoria_itens_substitui_idx;
drop index if exists public.knowledge_chunks_user_idx;
drop index if exists public.knowledge_chunks_account_idx;
drop index if exists public.image_jobs_referencia_idx;
drop index if exists public.agent_tool_calls_user_idx;
drop index if exists public.agent_tool_calls_step_idx;
drop index if exists public.agent_steps_user_idx;
drop index if exists public.admin_audit_log_actor_idx;
