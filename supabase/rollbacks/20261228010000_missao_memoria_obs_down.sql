-- ============================================================================
-- ROLLBACK de 20261228010000_missao_memoria_obs.sql
-- ----------------------------------------------------------------------------
-- Desfaz SOMENTE o que aquela migration criou. ATENÇÃO: derrubar as tabelas
-- novas apaga os dados que tiverem sido gravados nelas (steps, tool calls,
-- conhecimento, integrações, fila) e as colunas novas (account_id, expira_em,
-- messages.execucao_id). Rode só com backup/decisão do Pedro.
--
-- Pré-condição do passo de NOT NULL: se existirem linhas com user_id nulo
-- (dono só-conta) em memoria_itens/memoria_log/atividades_agente, o
-- "set not null" falha de propósito — decida antes o destino dessas linhas
-- (apagar ou atribuir um auth user). Este arquivo não apaga memória do
-- usuário por conta própria.
-- ============================================================================

-- tabelas novas (ordem respeita FKs)
drop table if exists public.task_queue;
drop table if exists public.user_integrations;
drop table if exists public.model_registry;
drop table if exists public.knowledge_chunks;
drop table if exists public.knowledge_documents;
drop table if exists public.agent_tool_calls;
drop table if exists public.agent_steps;

-- colunas novas
alter table public.messages drop column if exists execucao_id;
alter table public.atividades_agente drop column if exists account_id;
alter table public.chat_execucoes drop column if exists erro_codigo;
alter table public.chat_execucoes drop column if exists duracao_ms;
alter table public.chat_execucoes drop column if exists modelo;
alter table public.chat_execucoes drop column if exists origem;
alter table public.chat_execucoes drop column if exists account_id;
alter table public.uso_modelos drop column if exists origem;
alter table public.uso_modelos drop column if exists erro_codigo;
alter table public.uso_modelos drop column if exists estado;
alter table public.uso_modelos drop column if exists account_id;
alter table public.memoria_log drop column if exists account_id;
alter table public.memoria_itens drop column if exists expira_em;
alter table public.memoria_itens drop column if exists account_id;

-- constraints de dono/estado
alter table public.memoria_itens drop constraint if exists memoria_itens_dono_check;
alter table public.memoria_log drop constraint if exists memoria_log_dono_check;
alter table public.atividades_agente drop constraint if exists atividades_agente_dono_check;
alter table public.uso_modelos drop constraint if exists uso_modelos_estado_check;

-- NOT NULL original (falha se houver dono só-conta — ver cabeçalho)
alter table public.memoria_itens alter column user_id set not null;
alter table public.memoria_log alter column user_id set not null;
alter table public.atividades_agente alter column user_id set not null;

-- políticas originais (20261115000000 / 20261115010000)
drop policy if exists memoria_itens_select_own on public.memoria_itens;
create policy memoria_itens_select_own on public.memoria_itens
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists memoria_itens_insert_own on public.memoria_itens;
create policy memoria_itens_insert_own on public.memoria_itens
  for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists memoria_itens_update_own on public.memoria_itens;
create policy memoria_itens_update_own on public.memoria_itens
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists memoria_itens_delete_own on public.memoria_itens;
create policy memoria_itens_delete_own on public.memoria_itens
  for delete to authenticated using (auth.uid() = user_id);
drop policy if exists memoria_log_select_own on public.memoria_log;
create policy memoria_log_select_own on public.memoria_log
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists memoria_log_insert_own on public.memoria_log;
create policy memoria_log_insert_own on public.memoria_log
  for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "uso_modelos leitura propria" on public.uso_modelos;
create policy "uso_modelos leitura propria" on public.uso_modelos
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "atividades leitura propria" on public.atividades_agente;
create policy "atividades leitura propria" on public.atividades_agente
  for select to authenticated using (auth.uid() = user_id);

drop function if exists public.conta_vinculada(uuid);

-- buscar_memorias volta à v1: reaplicar a definição de
-- supabase/migrations/20261115000000_memoria_inteligente.sql (seção
-- "BUSCA HÍBRIDA"). Não duplicada aqui para não divergir da fonte.
