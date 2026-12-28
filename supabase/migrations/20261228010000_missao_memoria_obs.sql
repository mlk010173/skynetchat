-- ============================================================================
-- SKYNET · MISSÃO SUPER AGENTE — memória, observabilidade e schema (2026-12-28)
-- ----------------------------------------------------------------------------
-- Auditoria completa em docs/AUDITORIA-SCHEMA-MEMORIA-OBS-2026-12-28.md.
-- Esta migration é ADITIVA e REVERSÍVEL (rollback em
-- supabase/rollbacks/20261228010000_missao_memoria_obs_down.sql) e NÃO foi
-- aplicada em produção por esta frente: é arquivo para revisão do Pedro.
--
-- O que já existia e NÃO é recriado: conversations, messages, accounts +
-- user_settings (~profiles), acc_permissoes (~agent_permissions),
-- memoria_itens/resumos/config/log (~user_memories + embedding embutido),
-- uso_modelos (~model_usage), chat_execucoes + atividades_agente (~runs),
-- automations/image_jobs (filas parciais), model_health (saúde, não registro).
--
-- O que esta migration acrescenta:
--   1) account_id + expira_em em memoria_itens/memoria_log e account_id em
--      uso_modelos/chat_execucoes/atividades_agente — o login por código
--      (accounts.id) não tem auth.users, e sem isso ele não consegue gravar
--      memória/uso. Para isso user_id de memoria_itens/memoria_log/
--      atividades_agente deixa de ser NOT NULL, com CHECK de que pelo menos
--      um dono existe. É o único passo não-puramente-aditivo (afrouxa uma
--      restrição; o rollback restaura, ver arquivo de rollback).
--   2) messages.execucao_id — correlação frontend/backend/modelo na mensagem.
--   3) agent_steps e agent_tool_calls — passos e ferramentas por execução
--      (só metadados: nome, estado, duração, hash dos argumentos; nunca o
--      conteúdo/argumento em si).
--   4) knowledge_documents / knowledge_chunks — base de conhecimento do
--      usuário com embedding pgvector (1536, igual a memoria_itens).
--   5) model_registry — registro de modelos (o catálogo em código continua
--      sendo a fonte até alguém popular; tabela nasce vazia, sem seed).
--   6) user_integrations — integrações por usuário SEM segredo: guarda só
--      estado/escopos/referência do segredo (nome no cofre), nunca o token.
--   7) task_queue — fila genérica com lease/retry (automations e image_jobs
--      continuam valendo para os casos deles).
--   8) buscar_memorias passa a aceitar account_id como dono e a ignorar
--      item expirado (expira_em), mantendo assinatura e pesos.
--
-- RLS: ligada em tudo que é novo; anon revogado; leitura/escrita do dono via
-- auth.uid() = user_id OU conta vinculada (accounts.auth_user_id). Escrita
-- operacional (steps/tool_calls/registry/integrations) é só service role.
-- Idempotente: pode rodar duas vezes sem erro.
-- ============================================================================

create schema if not exists extensions;
create extension if not exists vector with schema extensions;

-- ============================================================ 1) donos ====
-- account_id: dono do login por código. FK para accounts (baseline).
alter table public.memoria_itens
  add column if not exists account_id uuid references public.accounts (id) on delete cascade;
alter table public.memoria_itens
  add column if not exists expira_em timestamptz;
alter table public.memoria_log
  add column if not exists account_id uuid references public.accounts (id) on delete cascade;
alter table public.uso_modelos
  add column if not exists account_id uuid references public.accounts (id) on delete cascade;
alter table public.uso_modelos
  add column if not exists estado text not null default 'concluido';
alter table public.uso_modelos
  add column if not exists erro_codigo text;
alter table public.uso_modelos
  add column if not exists origem text;
alter table public.chat_execucoes
  add column if not exists account_id uuid references public.accounts (id) on delete cascade;
alter table public.chat_execucoes
  add column if not exists origem text;
alter table public.chat_execucoes
  add column if not exists modelo text;
alter table public.chat_execucoes
  add column if not exists duracao_ms integer;
alter table public.chat_execucoes
  add column if not exists erro_codigo text;
alter table public.atividades_agente
  add column if not exists account_id uuid references public.accounts (id) on delete cascade;

-- Afrouxa NOT NULL onde o dono pode ser só a conta (ver cabeçalho, item 1).
alter table public.memoria_itens alter column user_id drop not null;
alter table public.memoria_log alter column user_id drop not null;
alter table public.atividades_agente alter column user_id drop not null;

do $$
begin
  alter table public.memoria_itens
    add constraint memoria_itens_dono_check
    check (user_id is not null or account_id is not null);
exception when duplicate_object then null;
end $$;

do $$
begin
  alter table public.memoria_log
    add constraint memoria_log_dono_check
    check (user_id is not null or account_id is not null);
exception when duplicate_object then null;
end $$;

do $$
begin
  alter table public.atividades_agente
    add constraint atividades_agente_dono_check
    check (user_id is not null or account_id is not null);
exception when duplicate_object then null;
end $$;

do $$
begin
  alter table public.uso_modelos
    add constraint uso_modelos_estado_check
    check (estado in ('concluido', 'falhou', 'cancelado'));
exception when duplicate_object then null;
end $$;

create index if not exists memoria_itens_account_idx
  on public.memoria_itens (account_id, ativo, atualizado_em desc);
create index if not exists memoria_itens_expira_idx
  on public.memoria_itens (expira_em) where expira_em is not null;
-- dedupe também para dono-conta (o unique antigo é só user_id+hash)
create unique index if not exists memoria_itens_account_hash_uniq
  on public.memoria_itens (account_id, hash_conteudo) where account_id is not null;
create index if not exists uso_modelos_account_idx
  on public.uso_modelos (account_id, criado_em desc);
create index if not exists chat_execucoes_account_idx
  on public.chat_execucoes (account_id, criado_em desc);
create index if not exists atividades_agente_account_idx
  on public.atividades_agente (account_id, criado_em desc);
create index if not exists atividades_agente_execucao_idx
  on public.atividades_agente (execucao_id) where execucao_id is not null;

-- accounts tem RLS sem política (só service role): uma subquery direta nas
-- políticas abaixo voltaria sempre vazia para o usuário autenticado. Esta
-- função security definer, estreita, só responde "esta conta é do auth.uid()?".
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

-- RLS de memoria_itens/memoria_log: dono = auth uid OU conta vinculada.
-- (substitui as políticas *_own da migration de memória; rollback restaura)
drop policy if exists memoria_itens_select_own on public.memoria_itens;
create policy memoria_itens_select_own on public.memoria_itens
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(memoria_itens.account_id)
  );
drop policy if exists memoria_itens_insert_own on public.memoria_itens;
create policy memoria_itens_insert_own on public.memoria_itens
  for insert to authenticated with check (
    auth.uid() = user_id
    or public.conta_vinculada(memoria_itens.account_id)
  );
drop policy if exists memoria_itens_update_own on public.memoria_itens;
create policy memoria_itens_update_own on public.memoria_itens
  for update to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(memoria_itens.account_id)
  ) with check (
    auth.uid() = user_id
    or public.conta_vinculada(memoria_itens.account_id)
  );
drop policy if exists memoria_itens_delete_own on public.memoria_itens;
create policy memoria_itens_delete_own on public.memoria_itens
  for delete to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(memoria_itens.account_id)
  );
drop policy if exists memoria_log_select_own on public.memoria_log;
create policy memoria_log_select_own on public.memoria_log
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(memoria_log.account_id)
  );
drop policy if exists memoria_log_insert_own on public.memoria_log;
create policy memoria_log_insert_own on public.memoria_log
  for insert to authenticated with check (
    auth.uid() = user_id
    or public.conta_vinculada(memoria_log.account_id)
  );

-- leitura própria também para dono-conta em uso/atividades
drop policy if exists "uso_modelos leitura propria" on public.uso_modelos;
create policy "uso_modelos leitura propria" on public.uso_modelos
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(uso_modelos.account_id)
  );
drop policy if exists "atividades leitura propria" on public.atividades_agente;
create policy "atividades leitura propria" on public.atividades_agente
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(atividades_agente.account_id)
  );

-- ================================================= 2) correlação na msg ====
alter table public.messages
  add column if not exists execucao_id text;
create index if not exists messages_execucao_idx
  on public.messages (execucao_id) where execucao_id is not null;

-- ==================================================== 3) passos/tools ====
create table if not exists public.agent_steps (
  id uuid primary key default gen_random_uuid(),
  execucao_id text not null check (execucao_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  user_id uuid references auth.users (id) on delete cascade,
  account_id uuid references public.accounts (id) on delete cascade,
  ordem integer not null default 0,
  tipo text not null default 'etapa',
  nome text not null,
  estado text not null default 'executando'
    check (estado in ('executando', 'concluido', 'falhou', 'cancelado')),
  duracao_ms integer,
  erro_codigo text,
  -- metadados apenas (contagens, modelo); conteúdo do usuário NÃO entra
  detalhe jsonb not null default '{}'::jsonb,
  criado_em timestamptz not null default now(),
  check (user_id is not null or account_id is not null)
);
create index if not exists agent_steps_execucao_idx
  on public.agent_steps (execucao_id, ordem);
create index if not exists agent_steps_account_idx
  on public.agent_steps (account_id, criado_em desc);

create table if not exists public.agent_tool_calls (
  id uuid primary key default gen_random_uuid(),
  execucao_id text not null check (execucao_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  step_id uuid references public.agent_steps (id) on delete set null,
  user_id uuid references auth.users (id) on delete cascade,
  account_id uuid references public.accounts (id) on delete cascade,
  ferramenta text not null,
  estado text not null default 'executando'
    check (estado in ('executando', 'concluido', 'falhou', 'negado', 'cancelado')),
  duracao_ms integer,
  erro_codigo text,
  -- hash dos argumentos para correlação/dedupe; os argumentos em si não são
  -- gravados (podem conter conteúdo do usuário ou segredo)
  args_hash text,
  criado_em timestamptz not null default now(),
  check (user_id is not null or account_id is not null)
);
create index if not exists agent_tool_calls_execucao_idx
  on public.agent_tool_calls (execucao_id, criado_em);
create index if not exists agent_tool_calls_account_idx
  on public.agent_tool_calls (account_id, criado_em desc);

-- ==================================================== 4) conhecimento ====
create table if not exists public.knowledge_documents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete cascade,
  account_id uuid references public.accounts (id) on delete cascade,
  titulo text not null,
  fonte_tipo text not null default 'texto'
    check (fonte_tipo in ('texto', 'url', 'arquivo', 'conversa', 'manual')),
  fonte_ref text,
  hash_conteudo text,
  estado text not null default 'pronto'
    check (estado in ('processando', 'pronto', 'falhou')),
  expira_em timestamptz,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now(),
  check (user_id is not null or account_id is not null)
);
create index if not exists knowledge_documents_account_idx
  on public.knowledge_documents (account_id, atualizado_em desc);
create index if not exists knowledge_documents_user_idx
  on public.knowledge_documents (user_id, atualizado_em desc);

create table if not exists public.knowledge_chunks (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.knowledge_documents (id) on delete cascade,
  -- dono desnormalizado: RLS direta sem join
  user_id uuid references auth.users (id) on delete cascade,
  account_id uuid references public.accounts (id) on delete cascade,
  ordem integer not null default 0,
  conteudo text not null,
  embedding extensions.vector(1536),
  tokens_estimados integer,
  criado_em timestamptz not null default now(),
  check (user_id is not null or account_id is not null)
);
create index if not exists knowledge_chunks_document_idx
  on public.knowledge_chunks (document_id, ordem);
create index if not exists knowledge_chunks_busca_idx
  on public.knowledge_chunks using gin (to_tsvector('portuguese', conteudo));
do $$
begin
  begin
    execute 'create index if not exists knowledge_chunks_embedding_hnsw
               on public.knowledge_chunks using hnsw (embedding extensions.vector_cosine_ops)';
  exception
    when undefined_object or feature_not_supported or invalid_parameter_value then
      execute 'create index if not exists knowledge_chunks_embedding_ivfflat
                 on public.knowledge_chunks using ivfflat (embedding extensions.vector_cosine_ops) with (lists = 100)';
  end;
end $$;

-- ==================================================== 5) modelos ========
create table if not exists public.model_registry (
  modelo_id text primary key,
  provedor text not null,
  nome_exibicao text,
  capacidades jsonb not null default '{}'::jsonb,
  contexto_max integer,
  ativo boolean not null default true,
  prioridade integer not null default 100,
  custo_entrada_usd_mtok numeric(12, 6),
  custo_saida_usd_mtok numeric(12, 6),
  atualizado_em timestamptz not null default now()
);

-- ==================================================== 6) integrações ====
create table if not exists public.user_integrations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete cascade,
  account_id uuid references public.accounts (id) on delete cascade,
  provedor text not null,
  estado text not null default 'conectado'
    check (estado in ('conectado', 'expirado', 'revogado', 'erro')),
  escopos text[] not null default '{}'::text[],
  -- NOME/referência do segredo no cofre (ex.: nome do secret). O valor do
  -- token NUNCA é gravado nesta tabela.
  segredo_ref text,
  conectado_em timestamptz not null default now(),
  expira_em timestamptz,
  ultimo_uso_em timestamptz,
  check (user_id is not null or account_id is not null)
);
create unique index if not exists user_integrations_user_provedor_uniq
  on public.user_integrations (user_id, provedor) where user_id is not null;
create unique index if not exists user_integrations_account_provedor_uniq
  on public.user_integrations (account_id, provedor) where account_id is not null;

-- ==================================================== 7) fila ===========
create table if not exists public.task_queue (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete cascade,
  account_id uuid references public.accounts (id) on delete cascade,
  tipo text not null,
  payload jsonb not null default '{}'::jsonb,
  estado text not null default 'pendente'
    check (estado in ('pendente', 'executando', 'concluida', 'falhou', 'cancelada')),
  prioridade integer not null default 100,
  tentativas integer not null default 0,
  max_tentativas integer not null default 3 check (max_tentativas between 1 and 10),
  disponivel_em timestamptz not null default now(),
  lease_ate timestamptz,
  worker_id text,
  execucao_id text,
  erro_codigo text,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now(),
  concluido_em timestamptz,
  check (user_id is not null or account_id is not null)
);
-- ordem de claim do worker: pendentes disponíveis, maior prioridade primeiro
create index if not exists task_queue_claim_idx
  on public.task_queue (estado, disponivel_em, prioridade);
create index if not exists task_queue_account_idx
  on public.task_queue (account_id, criado_em desc);
create index if not exists task_queue_user_idx
  on public.task_queue (user_id, criado_em desc);

-- ================================================================= RLS ====
alter table public.agent_steps enable row level security;
alter table public.agent_tool_calls enable row level security;
alter table public.knowledge_documents enable row level security;
alter table public.knowledge_chunks enable row level security;
alter table public.model_registry enable row level security;
alter table public.user_integrations enable row level security;
alter table public.task_queue enable row level security;

revoke all on public.agent_steps from anon;
revoke all on public.agent_tool_calls from anon;
revoke all on public.knowledge_documents from anon;
revoke all on public.knowledge_chunks from anon;
revoke all on public.model_registry from anon;
revoke all on public.user_integrations from anon;
revoke all on public.task_queue from anon;

-- passos/ferramentas: dono lê; escrita só service role (sem política de escrita)
drop policy if exists agent_steps_select_own on public.agent_steps;
create policy agent_steps_select_own on public.agent_steps
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(agent_steps.account_id)
  );
drop policy if exists agent_tool_calls_select_own on public.agent_tool_calls;
create policy agent_tool_calls_select_own on public.agent_tool_calls
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(agent_tool_calls.account_id)
  );

-- conhecimento: dono gerencia os próprios documentos/chunks
drop policy if exists knowledge_documents_all_own on public.knowledge_documents;
create policy knowledge_documents_all_own on public.knowledge_documents
  for all to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(knowledge_documents.account_id)
  ) with check (
    auth.uid() = user_id
    or public.conta_vinculada(knowledge_documents.account_id)
  );
drop policy if exists knowledge_chunks_all_own on public.knowledge_chunks;
create policy knowledge_chunks_all_own on public.knowledge_chunks
  for all to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(knowledge_chunks.account_id)
  ) with check (
    auth.uid() = user_id
    or public.conta_vinculada(knowledge_chunks.account_id)
  );

-- registro de modelos: catálogo legível por logado; escrita só service role
drop policy if exists model_registry_select on public.model_registry;
create policy model_registry_select on public.model_registry
  for select to authenticated using (true);

-- integrações: dono lê e revoga (delete) as próprias; conectar/renovar é
-- service role, para o token nunca passar pelo cliente
drop policy if exists user_integrations_select_own on public.user_integrations;
create policy user_integrations_select_own on public.user_integrations
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(user_integrations.account_id)
  );
drop policy if exists user_integrations_delete_own on public.user_integrations;
create policy user_integrations_delete_own on public.user_integrations
  for delete to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(user_integrations.account_id)
  );

-- fila: dono cria, lê e cancela as próprias tarefas; claim/execução é worker
-- (service role). O WITH CHECK do update impede o cliente de forjar
-- 'executando'/'concluida' — ele só mantém pendente ou cancela.
drop policy if exists task_queue_select_own on public.task_queue;
create policy task_queue_select_own on public.task_queue
  for select to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(task_queue.account_id)
  );
drop policy if exists task_queue_insert_own on public.task_queue;
create policy task_queue_insert_own on public.task_queue
  for insert to authenticated with check (
    estado = 'pendente'
    and (auth.uid() = user_id
      or public.conta_vinculada(task_queue.account_id))
  );
drop policy if exists task_queue_update_own on public.task_queue;
create policy task_queue_update_own on public.task_queue
  for update to authenticated using (
    estado = 'pendente'
    and (auth.uid() = user_id
      or public.conta_vinculada(task_queue.account_id))
  ) with check (
    estado in ('pendente', 'cancelada')
    and (auth.uid() = user_id
      or public.conta_vinculada(task_queue.account_id))
  );
drop policy if exists task_queue_delete_own on public.task_queue;
create policy task_queue_delete_own on public.task_queue
  for delete to authenticated using (
    auth.uid() = user_id
    or public.conta_vinculada(task_queue.account_id)
  );

-- ============================================ 8) buscar_memorias v2 =====
-- Mesma assinatura/pesos da v1 (20261115000000); muda só o dono (aceita
-- account_id) e o filtro de expiração. SECURITY INVOKER como antes.
create or replace function public.buscar_memorias(
  p_user uuid,
  p_consulta text,
  p_embedding extensions.vector(1536) default null,
  p_projeto text default null,
  p_limite integer default 10
)
returns table (
  id uuid,
  tipo text,
  conteudo text,
  projeto text,
  score real
)
language sql
stable
security invoker
set search_path = public, extensions, pg_catalog
as $$
  with consulta as (
    select
      nullif(btrim(coalesce(p_consulta, '')), '') as texto,
      case
        when nullif(btrim(coalesce(p_consulta, '')), '') is null then null
        else websearch_to_tsquery('portuguese', left(btrim(p_consulta), 400))
      end as tsq
  ),
  pontuado as (
    select
      m.id,
      m.tipo,
      m.conteudo,
      m.projeto,
      case
        when p_embedding is not null and m.embedding is not null
          then (1 - (m.embedding <=> p_embedding))::real
        else 0::real
      end as sim_vetor,
      case
        when c.tsq is null or c.tsq::text = '' then 0::real
        else least(
          ts_rank_cd(to_tsvector('portuguese', coalesce(m.conteudo, '')), c.tsq)::real,
          1::real
        )
      end as rank_texto,
      exp(
        -greatest(
          extract(epoch from (now() - coalesce(m.ultimo_uso_em, m.atualizado_em, m.criado_em))) / 86400.0,
          0
        ) / 30.0
      )::real as recencia,
      (m.importancia::real / 5.0) as peso_importancia
    from public.memoria_itens m
    cross join consulta c
    where (m.user_id = p_user or m.account_id = p_user)
      and m.ativo = true
      and m.sensivel = false
      and (m.expira_em is null or m.expira_em > now())
      and (p_projeto is null or btrim(p_projeto) = '' or m.projeto = btrim(p_projeto))
      and (auth.uid() is null or m.user_id = auth.uid()
           or public.conta_vinculada(m.account_id))
  )
  select
    p.id,
    p.tipo,
    p.conteudo,
    p.projeto,
    (
      0.6 * p.sim_vetor
      + 0.3 * p.rank_texto
      + 0.1 * (0.6 * p.recencia + 0.4 * p.peso_importancia)
    )::real as score
  from pontuado p
  order by score desc, p.id
  limit greatest(1, least(coalesce(p_limite, 10), 50));
$$;

revoke all on function public.buscar_memorias(uuid, text, extensions.vector, text, integer) from public, anon;
grant execute on function public.buscar_memorias(uuid, text, extensions.vector, text, integer) to authenticated, service_role;

comment on table public.agent_steps is
  'Passos de uma execução do agente (metadados, sem conteúdo). Correlação por execucao_id.';
comment on table public.agent_tool_calls is
  'Chamadas de ferramenta por execução. args_hash apenas; argumentos não são gravados.';
comment on table public.knowledge_documents is
  'Documentos da base de conhecimento do usuário (chunks em knowledge_chunks).';
comment on table public.model_registry is
  'Registro de modelos/provedores. Nasce vazio: o catálogo em código segue sendo a fonte.';
comment on table public.user_integrations is
  'Integrações por usuário. segredo_ref é referência ao cofre; token nunca é gravado aqui.';
comment on table public.task_queue is
  'Fila genérica de tarefas com lease e retry. Claim é do worker (service role).';
comment on column public.memoria_itens.expira_em is
  'Expiração explícita do item (retenção). Nulo = sem prazo próprio.';
comment on column public.messages.execucao_id is
  'ID de correlação da execução que gerou/recebeu a mensagem (frontend/backend/modelo).';
