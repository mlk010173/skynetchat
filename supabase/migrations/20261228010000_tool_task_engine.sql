-- SKYNET · Tool Engine + Task Engine (Frente B da Missão Super Agente).
-- ADITIVA e reversível: cria tabelas novas, não altera nem apaga nada
-- existente. NÃO aplicada em produção por esta branch — aplicar só com
-- aprovação do dono (supabase db push / SQL editor). Rollback no fim.
-- Escrita: service role (edge/Render). Leitura: dono via RLS.
-- user_id é uuid quando a conta é do Supabase Auth; tarefas de contas do
-- login por código guardam o id em user_ref (texto) e user_id fica null.

create table if not exists public.agent_tasks (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid references auth.users(id) on delete cascade,
  user_ref        text,
  titulo          text not null default 'Tarefa',
  estado          text not null default 'pending'
                  check (estado in ('pending','queued','running','waiting_approval','completed','failed','cancelled')),
  permissao       text not null default 'READ' check (permissao in ('READ','WRITE','ADMIN')),
  idempotency_key text,
  tentativas      integer not null default 0,
  max_tentativas  integer not null default 2 check (max_tentativas between 0 and 5),
  progresso       integer not null default 0 check (progresso between 0 and 100),
  historico       jsonb not null default '[]'::jsonb,
  criada_em       timestamptz not null default now(),
  atualizada_em   timestamptz not null default now()
);
create unique index if not exists agent_tasks_idempotencia_uq
  on public.agent_tasks (coalesce(user_id::text, user_ref, ''), idempotency_key)
  where idempotency_key is not null;
create index if not exists agent_tasks_user_idx
  on public.agent_tasks (user_id, criada_em desc);
create index if not exists agent_tasks_estado_idx
  on public.agent_tasks (estado, atualizada_em desc)
  where estado in ('pending','queued','running','waiting_approval');

create table if not exists public.agent_task_steps (
  id          bigint generated always as identity primary key,
  task_id     uuid not null references public.agent_tasks(id) on delete cascade,
  indice      integer not null,
  descricao   text not null default '',
  agente_id   text not null default 'general'
              check (agente_id in ('general','research','code','browser','file','data','automation','knowledge','media','api')),
  tool_id     text,
  args        jsonb not null default '{}'::jsonb,
  depende_de  integer[] not null default '{}',
  aprovado    boolean not null default false,
  estado      text not null default 'pending'
              check (estado in ('pending','running','waiting_approval','completed','failed','cancelled')),
  tentativas  integer not null default 0,
  resultado   jsonb,
  erro        jsonb,
  unique (task_id, indice)
);
create index if not exists agent_task_steps_task_idx
  on public.agent_task_steps (task_id, indice);

create table if not exists public.tool_executions (
  id            bigint generated always as identity primary key,
  execution_ref text not null unique,
  task_id       uuid references public.agent_tasks(id) on delete set null,
  user_id       uuid references auth.users(id) on delete cascade,
  user_ref      text,
  agente_id     text,
  tool_id       text not null,
  status        text not null
                check (status in ('completed','failed','invalid','denied','waiting_approval','rate_limited','timeout','cancelled')),
  args_resumo   jsonb not null default '{}'::jsonb,
  erro          jsonb,
  conteudo_externo boolean not null default false,
  injecao_suspeita boolean not null default false,
  duracao_ms    integer not null default 0,
  criado_em     timestamptz not null default now()
);
create index if not exists tool_executions_user_idx
  on public.tool_executions (user_id, criado_em desc);
create index if not exists tool_executions_tool_idx
  on public.tool_executions (tool_id, criado_em desc);

alter table public.agent_tasks      enable row level security;
alter table public.agent_task_steps enable row level security;
alter table public.tool_executions  enable row level security;

drop policy if exists "agent_tasks leitura propria" on public.agent_tasks;
create policy "agent_tasks leitura propria" on public.agent_tasks
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists "agent_task_steps leitura propria" on public.agent_task_steps;
create policy "agent_task_steps leitura propria" on public.agent_task_steps
  for select to authenticated using (exists (
    select 1 from public.agent_tasks t
    where t.id = agent_task_steps.task_id and t.user_id = auth.uid()
  ));

drop policy if exists "tool_executions leitura propria" on public.tool_executions;
create policy "tool_executions leitura propria" on public.tool_executions
  for select to authenticated using (auth.uid() = user_id);

-- Sem política de escrita p/ authenticated/anon: só o service role grava
-- (edge functions e agente do Render), igual a chat_execucoes.

-- ------------------------------------------------------------------ ROLLBACK
-- Para desfazer (manual, nesta ordem):
--   drop table if exists public.tool_executions;
--   drop table if exists public.agent_task_steps;
--   drop table if exists public.agent_tasks;
