-- Frente RECUPERAÇÃO+ADM (2026-12-31). Aplicar ANTES de deployar as
-- Edge Functions auth/auth-code desta frente (admin-set-* sem esta
-- migration responde 503 honesto em vez de mudar sem auditoria; a
-- rotação pós-uso degrada para "login normal, sem rotacionar").
--
-- 1) Rotação pós-uso da recuperação: code_recovery_pending_at é marcado
--    quando o e-mail com o código é enviado e reivindicado (claim
--    atômico) pelo primeiro login que usa o código — aí o código usado
--    morre e um novo é gerado/sincronizado (accounts + auth_codes).
-- 2) Troca de e-mail segura: o e-mail novo só entra em accounts quando
--    o código de 8 dígitos confirma (RPC abaixo, agora também
--    sincronizando auth_codes.recovery_email e recusando e-mail já
--    verificado em OUTRA conta). Antes disso o atual fica intacto.
-- 3) Painel ADM: admin_audit_log (quem/quando/de→para) gravado na mesma
--    transação da mudança de tier/role (RPC admin_aplicar_mudanca),
--    com lock contra rebaixar o último admin / auto-rebaixamento.

alter table public.accounts
  add column if not exists code_recovery_pending_at timestamptz;

comment on column public.accounts.code_recovery_pending_at is
  'Recuperacao por e-mail enviada: o proximo login com o codigo rotaciona o codigo (o usado morre, novo sincronizado accounts+auth_codes). Null = sem rotacao pendente.';

-- ---------------------------------------------------------------- auditoria
create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_account_id uuid references public.accounts(id) on delete set null,
  target_account_id uuid references public.accounts(id) on delete set null,
  action text not null check (action in ('set_tier', 'set_role', 'novo_codigo')),
  field text,
  from_value text,
  to_value text,
  created_at timestamptz not null default now()
);
create index if not exists admin_audit_log_created_idx
  on public.admin_audit_log (created_at desc);
create index if not exists admin_audit_log_target_idx
  on public.admin_audit_log (target_account_id, created_at desc);

alter table public.admin_audit_log enable row level security;
-- Sem policies: só service_role (Edge Function auth, atrás de role=admin).
revoke all on table public.admin_audit_log from public, anon, authenticated;
grant all on table public.admin_audit_log to service_role;

-- ------------------------------------------------- claim da rotação (1 só)
-- Devolve o timestamp reivindicado, ou null se não havia pendência
-- (outro login já rotacionou / nunca houve recuperação). Quem reivindica
-- e falhar ao rotacionar restaura a pendência (a Edge Function faz isso);
-- o login em si nunca é bloqueado pela rotação.
create or replace function public.reivindicar_rotacao_recuperacao(p_account_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pendente timestamptz;
begin
  select a.code_recovery_pending_at into v_pendente
    from public.accounts a
   where a.id = p_account_id
   for update;
  if not found or v_pendente is null then
    return null;
  end if;
  update public.accounts
     set code_recovery_pending_at = null, updated_at = now()
   where id = p_account_id;
  return v_pendente;
end $$;

revoke all on function public.reivindicar_rotacao_recuperacao(uuid) from public, anon, authenticated;
grant execute on function public.reivindicar_rotacao_recuperacao(uuid) to service_role;

-- ------------------------------------------- mudança ADM atômica + auditoria
-- Retorna jsonb {status, from, to, audit_id} com status em:
-- ok | unchanged | not_admin | not_found | invalid | self_demote | last_admin
create or replace function public.admin_aplicar_mudanca(
  p_actor_id uuid,
  p_target_id uuid,
  p_field text,
  p_value text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ator public.accounts%rowtype;
  v_alvo public.accounts%rowtype;
  v_de text;
  v_audit uuid;
  v_admins integer;
begin
  if p_field not in ('tier', 'role') then
    return jsonb_build_object('status', 'invalid');
  end if;
  if p_field = 'tier' and p_value not in ('free', 'pro') then
    return jsonb_build_object('status', 'invalid');
  end if;
  if p_field = 'role' and p_value not in ('user', 'dev', 'admin') then
    return jsonb_build_object('status', 'invalid');
  end if;

  select * into v_ator from public.accounts where id = p_actor_id for update;
  if not found or coalesce(v_ator.role, 'user') <> 'admin' then
    return jsonb_build_object('status', 'not_admin');
  end if;

  select * into v_alvo from public.accounts where id = p_target_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  v_de := case when p_field = 'tier' then v_alvo.tier else coalesce(v_alvo.role, 'user') end;
  if v_de = p_value then
    return jsonb_build_object('status', 'unchanged', 'from', v_de, 'to', p_value);
  end if;

  if p_field = 'role' and p_value <> 'admin' then
    if p_target_id = p_actor_id then
      return jsonb_build_object('status', 'self_demote', 'from', v_de, 'to', p_value);
    end if;
    if coalesce(v_alvo.role, 'user') = 'admin' then
      -- Trava TODAS as linhas admin antes de contar: dois rebaixamentos
      -- simultâneos não conseguem zerar os admins entre si.
      perform 1 from public.accounts where role = 'admin' order by id for update;
      select count(*) into v_admins from public.accounts where role = 'admin';
      if v_admins <= 1 then
        return jsonb_build_object('status', 'last_admin', 'from', v_de, 'to', p_value);
      end if;
    end if;
  end if;

  if p_field = 'tier' then
    update public.accounts set tier = p_value, updated_at = now() where id = p_target_id;
  else
    update public.accounts set role = p_value, updated_at = now() where id = p_target_id;
  end if;

  insert into public.admin_audit_log
    (actor_account_id, target_account_id, action, field, from_value, to_value)
  values
    (p_actor_id, p_target_id,
     case when p_field = 'tier' then 'set_tier' else 'set_role' end,
     p_field, v_de, p_value)
  returning id into v_audit;

  return jsonb_build_object('status', 'ok', 'from', v_de, 'to', p_value, 'audit_id', v_audit);
end $$;

revoke all on function public.admin_aplicar_mudanca(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.admin_aplicar_mudanca(uuid, uuid, text, text) to service_role;

-- ------------------------------- confirmação do e-mail (troca só ao confirmar)
-- Substitui a versão de 20261231050000: mesma assinatura e mesmos status,
-- mais 'email_in_use' (e-mail já verificado em outra conta) e a
-- sincronização de auth_codes.recovery_email na mesma transação.
-- accounts.recovery_email/verified SÓ mudam aqui, após o código conferir:
-- pedir a troca não desverifica nem substitui o e-mail atual.
create or replace function public.confirm_recovery_email_verification(
  p_account_id uuid, p_email text, p_code_hash text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v record;
  v_auth_user_id uuid;
begin
  select * into v from public.recovery_email_verifications
   where account_id = p_account_id and consumed_at is null
   order by created_at desc limit 1 for update;
  if not found then return 'invalid'; end if;
  if lower(v.email) <> lower(p_email) then return 'email_changed'; end if;
  if v.expires_at < now() then return 'expired'; end if;
  if v.attempts >= 5 then return 'locked'; end if;
  if v.code_hash <> p_code_hash then
    update public.recovery_email_verifications set attempts = attempts + 1 where id = v.id;
    return case when v.attempts + 1 >= 5 then 'locked' else 'invalid' end;
  end if;
  -- Serializa confirmações do mesmo e-mail em contas diferentes.
  perform pg_advisory_xact_lock(hashtext('recovery_email:' || lower(p_email)));
  if exists (
    select 1 from public.accounts a
     where a.id <> p_account_id
       and a.recovery_email_verified = true
       and lower(a.recovery_email) = lower(p_email)
  ) then
    return 'email_in_use';
  end if;
  update public.recovery_email_verifications set consumed_at = now() where id = v.id;
  update public.accounts
     set recovery_email = lower(p_email),
         recovery_email_verified = true,
         updated_at = now()
   where id = p_account_id
   returning auth_user_id into v_auth_user_id;
  if v_auth_user_id is not null then
    update public.auth_codes
       set recovery_email = lower(p_email)
     where user_id = v_auth_user_id;
  end if;
  return 'verified';
end $$;

revoke all on function public.confirm_recovery_email_verification(uuid, text, text) from public, anon, authenticated;
grant execute on function public.confirm_recovery_email_verification(uuid, text, text) to service_role;
