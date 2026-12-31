-- ============================================================================
-- SKYNET · REAL-TIME AGENT ACTIVITY UI — agent_activity_events (2026-12-30)
-- ----------------------------------------------------------------------------
-- Eventos estruturados de atividade emitidos pela Edge Function chat
-- (quadro 2:{tipo:'atividade',evento} / legado {atividade:evento}; contrato
-- em docs/agent-activity-ui.md), persistidos de forma fail-soft via service
-- role para replay da timeline depois de reconexão/reload.
--
-- ADITIVA, REVERSÍVEL (rollback em
-- supabase/rollbacks/20261230010000_agent_activity_events_down.sql) e
-- IDEMPOTENTE (pode rodar duas vezes sem erro). NÃO foi aplicada em produção
-- por esta frente: é arquivo para revisão do Pedro. Até ser aplicada, o chat
-- emite os eventos ao vivo normalmente e o insert falha em silêncio
-- (fail-soft), sem derrubar o stream.
--
-- Privacidade: só metadados enxutos (ferramenta, ms, contagens, modelo).
-- Prompt, resposta, argumentos de ferramenta e segredos NUNCA entram aqui.
-- Só dono identificado grava (user_id OU account_id): anônimo emite ao vivo,
-- mas não persiste, porque não haveria a quem a RLS entregar a leitura.
--
-- RLS: ligada; anon revogado; leitura só do dono (auth.uid() = user_id OU
-- conta vinculada via accounts.auth_user_id, mesmo padrão de
-- 20261228010000_missao_memoria_obs.sql); escrita só service role.
-- ============================================================================

create table if not exists public.agent_activity_events (
  id uuid primary key default gen_random_uuid(),
  -- id do evento gerado no chat (crypto.randomUUID); único p/ dedupe no replay
  event_id text not null unique,
  user_id uuid references auth.users (id) on delete cascade,
  account_id uuid references public.accounts (id) on delete cascade,
  -- sem FK: a conversa pode ser apagada depois e o evento continua auditável
  -- até a retenção limpar; o chat só grava quando é uuid válido
  conversation_id uuid,
  -- execucaoId do chat (correlação da execução inteira)
  task_id text not null,
  agent_id text,
  event_type text not null,
  status text not null
    check (status in ('running', 'completed', 'failed', 'waiting', 'retrying')),
  title text not null,
  message text,
  icon text not null default 'tool',
  -- ordem monotônica dentro da execução (task_id), começando em 1
  seq bigint not null default 0 check (seq >= 0),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  check (user_id is not null or account_id is not null)
);

create index if not exists agent_activity_events_conversation_idx
  on public.agent_activity_events (conversation_id, created_at);
create index if not exists agent_activity_events_task_idx
  on public.agent_activity_events (task_id, seq);
create index if not exists agent_activity_events_user_idx
  on public.agent_activity_events (user_id, created_at);
create index if not exists agent_activity_events_account_idx
  on public.agent_activity_events (account_id, created_at);

-- accounts tem RLS sem política (só service role): subquery direta na política
-- voltaria vazia para o autenticado. Mesma função estreita da migration
-- 20261228010000 (create or replace idempotente; o rollback NÃO a derruba,
-- porque outras políticas dependem dela).
create or replace function public.conta_vinculada(p_account uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select exists (
    select 1 from public.accounts a
    where a.id = p_account and a.auth_user_id = auth.uid()
  );
$$;
revoke all on function public.conta_vinculada(uuid) from public, anon;
grant execute on function public.conta_vinculada(uuid) to authenticated, service_role;

-- ================================================================= RLS ====
alter table public.agent_activity_events enable row level security;

revoke all on public.agent_activity_events from anon;
revoke insert, update, delete on public.agent_activity_events from authenticated;
grant select on public.agent_activity_events to authenticated;

-- leitura só do dono; escrita é service role (sem política de escrita)
drop policy if exists agent_activity_events_select_own on public.agent_activity_events;
create policy agent_activity_events_select_own on public.agent_activity_events
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(agent_activity_events.account_id)
  );

-- ============================================================ retenção ====
-- Apaga eventos mais velhos que `dias` (padrão 30). Retorna quantos apagou.
-- NÃO há agendamento nesta migration: chamar manualmente ou via pg_cron
-- depois (pendência registrada em docs/agent-activity-ui.md).
create or replace function public.limpar_agent_activity_events(dias integer default 30)
returns bigint
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  apagados bigint;
begin
  delete from public.agent_activity_events
  where created_at < now() - make_interval(days => greatest(coalesce(dias, 30), 1));
  get diagnostics apagados = row_count;
  return apagados;
end;
$$;
revoke all on function public.limpar_agent_activity_events(integer) from public, anon, authenticated;
grant execute on function public.limpar_agent_activity_events(integer) to service_role;

comment on table public.agent_activity_events is
  'Eventos estruturados de atividade do agente (timeline em tempo real + replay). Só metadados enxutos; sem prompt/resposta/argumentos/segredos. Retenção: limpar_agent_activity_events(30).';
comment on column public.agent_activity_events.task_id is
  'execucaoId do chat: correlaciona todos os eventos de uma execução.';
comment on column public.agent_activity_events.seq is
  'Ordem monotônica do evento dentro da execução (task_id), começando em 1.';
