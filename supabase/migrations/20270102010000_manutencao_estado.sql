-- SKYNET · telas de manutenção: fonte real de verdade do estado.
--
-- Antes desta migration NÃO existia estado de manutenção em lugar
-- nenhum (busca por manutencao/maintenance/somente_leitura em
-- supabase/, frontend/src, docs/, tests/, server/ na main 07bb012:
-- zero ocorrências) — qualquer tela seria simulada. Esta migration
-- cria a fonte real:
--
-- 1) manutencao_estado: linha única (singleton id=1) com o modo atual
--    (normal | manutencao | somente_leitura | degradado), mensagem
--    pública, início, previsão de retorno OPCIONAL (null = sem
--    previsão; nunca inventar ETA) e componentes afetados.
--    Leitura pública via RLS (anon/authenticated só SELECT);
--    escrita NENHUMA por PostgREST — só a RPC abaixo, executável
--    apenas por service_role (a Edge Function `manutencao`, atrás do
--    RBAC admin existente: _shared/identidade.ts ehAdmin).
-- 2) manutencao_historico: auditoria de quem ligou/desligou/mudou,
--    gravada na MESMA transação da mudança (RPC). Sem policies:
--    só service_role lê (GET ?historico=1 da função, só admin).
-- 3) RPC manutencao_definir: valida, atualiza o singleton e grava o
--    histórico atomicamente. Sem mudança real = 'unchanged', sem
--    linha de auditoria ruidosa.
--
-- ADITIVA e IDEMPOTENTE. NÃO aplicar fora da fila (P0 primeiro) e
-- aplicar ANTES do deploy da função `manutencao`: sem a migration a
-- função responde GET fail-open "não medido/indisponível" (não trava
-- o site) e POST 503 honesto. Timestamp 20270102010000 coordenado na fila única
-- (frente D): único, sem colidir com as migrations de 20261231.
-- Rollback em supabase/rollbacks/20270102010000_manutencao_estado_down.sql.

-- ---------------------------------------------------------------- estado
create table if not exists public.manutencao_estado (
  id integer primary key check (id = 1),
  modo text not null default 'normal'
    check (modo in ('normal', 'manutencao', 'somente_leitura', 'degradado')),
  mensagem text check (mensagem is null or char_length(mensagem) <= 500),
  inicio timestamptz,
  previsao_retorno timestamptz,
  -- prazo duro de auto-desligar: vencido, o modo efetivo volta a
  -- normal (calculado no servidor; sem cron). null = sem prazo.
  expira_em timestamptz,
  componentes jsonb not null default '[]'::jsonb
    check (jsonb_typeof(componentes) = 'array'),
  versao bigint not null default 1,
  atualizado_por uuid references public.accounts(id) on delete set null,
  atualizado_em timestamptz not null default now(),
  -- coerência: normal não carrega início/previsão; fora do normal a
  -- mensagem pública é obrigatória (tela sem explicação não vale)
  check (modo <> 'normal' or (inicio is null and previsao_retorno is null and expira_em is null)),
  check (modo = 'normal' or (mensagem is not null and btrim(mensagem) <> ''))
);

comment on table public.manutencao_estado is
  'Singleton (id=1) do estado de manutencao do SKYNETchat. Leitura publica via RLS; escrita so pela RPC manutencao_definir (service_role, Edge Function manutencao atras de ehAdmin). previsao_retorno null = sem previsao (nunca inventar ETA).';

insert into public.manutencao_estado (id, modo)
values (1, 'normal')
on conflict (id) do nothing;

alter table public.manutencao_estado enable row level security;

drop policy if exists manutencao_estado_leitura_publica on public.manutencao_estado;
create policy manutencao_estado_leitura_publica
  on public.manutencao_estado
  for select
  to anon, authenticated
  using (true);
-- Sem policy de insert/update/delete: PostgREST não escreve aqui.
revoke all on table public.manutencao_estado from public, anon, authenticated;
grant select on table public.manutencao_estado to anon, authenticated;
grant all on table public.manutencao_estado to service_role;

-- ------------------------------------------------------------- histórico
create table if not exists public.manutencao_historico (
  id uuid primary key default gen_random_uuid(),
  modo_de text not null
    check (modo_de in ('normal', 'manutencao', 'somente_leitura', 'degradado')),
  modo_para text not null
    check (modo_para in ('normal', 'manutencao', 'somente_leitura', 'degradado')),
  mensagem text,
  previsao_retorno timestamptz,
  expira_em timestamptz,
  componentes jsonb not null default '[]'::jsonb,
  ator_account_id uuid references public.accounts(id) on delete set null,
  ator_rotulo text,
  criado_em timestamptz not null default now()
);
create index if not exists manutencao_historico_criado_idx
  on public.manutencao_historico (criado_em desc);

comment on table public.manutencao_historico is
  'Auditoria das mudancas de manutencao (quem ligou/desligou, de->para, quando). Gravada na mesma transacao pela RPC manutencao_definir. Sem policies: so service_role le.';

alter table public.manutencao_historico enable row level security;
-- Sem policies: histórico é interno (pode conter e-mail do admin).
revoke all on table public.manutencao_historico from public, anon, authenticated;
grant all on table public.manutencao_historico to service_role;

-- ------------------------------------------------------------------- RPC
-- Retorna jsonb {status: ok|unchanged|invalid, estado: {...}}.
-- Só service_role executa; o portão admin (ehAdmin: role/tier admin
-- ou e-mail verificado em ADMIN_EMAILS) é da Edge Function, mesmo
-- padrão das demais escritas administrativas via função.
create or replace function public.manutencao_definir(
  p_modo text,
  p_mensagem text,
  p_previsao_retorno timestamptz,
  p_expira_em timestamptz,
  p_componentes jsonb,
  p_ator_account_id uuid,
  p_ator_rotulo text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_atual public.manutencao_estado%rowtype;
  v_mensagem text := nullif(btrim(coalesce(p_mensagem, '')), '');
  v_componentes jsonb := coalesce(p_componentes, '[]'::jsonb);
  v_inicio timestamptz;
  v_estado jsonb;
  v_modo_de text;
begin
  if p_modo not in ('normal', 'manutencao', 'somente_leitura', 'degradado') then
    return jsonb_build_object('status', 'invalid', 'erro', 'modo invalido');
  end if;
  if v_mensagem is not null and char_length(v_mensagem) > 500 then
    return jsonb_build_object('status', 'invalid', 'erro', 'mensagem longa demais (max 500)');
  end if;
  if p_modo <> 'normal' and v_mensagem is null then
    return jsonb_build_object('status', 'invalid', 'erro', 'mensagem obrigatoria fora do modo normal');
  end if;
  if p_modo = 'normal' then
    v_mensagem := null;
    p_previsao_retorno := null;
    p_expira_em := null;
    v_componentes := '[]'::jsonb;
  elsif p_previsao_retorno is not null and p_previsao_retorno <= now() then
    return jsonb_build_object('status', 'invalid', 'erro', 'previsao_retorno precisa estar no futuro');
  end if;
  if p_modo <> 'normal' and p_expira_em is not null
     and (p_expira_em <= now() or p_expira_em > now() + interval '7 days') then
    return jsonb_build_object('status', 'invalid', 'erro', 'expira_em precisa estar no futuro, no max 7 dias');
  end if;
  -- anti-XSS também no banco: mensagem é texto puro, sem marcação
  if v_mensagem is not null and v_mensagem ~ '[<>]' then
    return jsonb_build_object('status', 'invalid', 'erro', 'mensagem precisa ser texto puro (sem < >)');
  end if;
  if jsonb_typeof(v_componentes) <> 'array'
     or jsonb_array_length(v_componentes) > 12
     or exists (
       select 1 from jsonb_array_elements(v_componentes) as e
        where jsonb_typeof(e) <> 'string'
           or e #>> '{}' !~ '^[a-z0-9_-]{1,40}$'
     ) then
    return jsonb_build_object('status', 'invalid', 'erro', 'componentes invalidos');
  end if;

  insert into public.manutencao_estado (id, modo) values (1, 'normal')
  on conflict (id) do nothing;
  select * into v_atual from public.manutencao_estado where id = 1 for update;

  if v_atual.modo = p_modo
     and v_atual.mensagem is not distinct from v_mensagem
     and v_atual.previsao_retorno is not distinct from p_previsao_retorno
     and v_atual.expira_em is not distinct from p_expira_em
     and v_atual.componentes = v_componentes then
    return jsonb_build_object('status', 'unchanged', 'estado', to_jsonb(v_atual));
  end if;

  -- Início honesto: sair do normal marca agora; mudar de modo dentro
  -- da manutenção mantém o início original; voltar ao normal limpa.
  v_inicio := case
    when p_modo = 'normal' then null
    when v_atual.modo = 'normal' or v_atual.inicio is null then now()
    else v_atual.inicio
  end;

  v_modo_de := v_atual.modo;

  update public.manutencao_estado
     set modo = p_modo,
         mensagem = v_mensagem,
         inicio = v_inicio,
         previsao_retorno = p_previsao_retorno,
         expira_em = p_expira_em,
         componentes = v_componentes,
         versao = versao + 1,
         atualizado_por = p_ator_account_id,
         atualizado_em = now()
   where id = 1
  returning * into v_atual;

  insert into public.manutencao_historico
    (modo_de, modo_para, mensagem, previsao_retorno, expira_em, componentes,
     ator_account_id, ator_rotulo)
  values
    (v_modo_de, p_modo, v_mensagem, p_previsao_retorno, p_expira_em, v_componentes,
     p_ator_account_id, left(nullif(btrim(coalesce(p_ator_rotulo, '')), ''), 200));

  v_estado := to_jsonb(v_atual);
  return jsonb_build_object('status', 'ok', 'estado', v_estado);
end $$;

revoke all on function public.manutencao_definir(text, text, timestamptz, timestamptz, jsonb, uuid, text)
  from public, anon, authenticated;
grant execute on function public.manutencao_definir(text, text, timestamptz, timestamptz, jsonb, uuid, text)
  to service_role;
