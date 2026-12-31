-- Recuperação segura (P0): token temporário, RPC de verificação e expurgo
-- da fila de e-mails.
--
-- Contexto (auditoria 2026-12-31): o recovery-request enviava o código
-- PERMANENTE da conta por e-mail e o corpo ficava gravado em email_outbox
-- para sempre. Esta migration sustenta o novo desenho:
--
--   1. public.recovery_tokens — token temporário de 12 dígitos, uso único,
--      30 min. No banco vai só o lookup HMAC-SHA256 (AUTH_CODE_PEPPER sobre
--      'recovery:' + dígitos), nunca o token em texto puro. Quem consome é
--      o login do auth-code; quem emite é o recovery-request do auth.
--   2. public.confirm_recovery_email_verification(...) — confirmação atômica
--      do código de verificação do e-mail de recuperação (a função auth já
--      chama esta RPC; ela não existia). Retorna text:
--      'verified' | 'invalid' | 'expired' | 'locked' | 'email_changed'.
--   3. public.expurgar_email_outbox() + cron diário — redige o body das
--      linhas terminais (sent/failed/blocked_quota) e apaga linhas com mais
--      de 30 dias. A redação imediata dos bodies terminais existentes roda
--      nesta migration (IRREVERSÍVEL: ver rollback).
--
-- ORDEM SEGURA: aplicar as migrations 20261231030000 e 20261231040000 ANTES
-- de deployar as funções auth/auth-code novas. Detalhe e smoke tests em
-- docs/auth-p0-recuperacao.md.
--
-- Idempotente: pode rodar de novo sem efeito colateral além de re-redigir.
-- NÃO aplicada automaticamente; aplicar manualmente com revisão do dono.
-- Rollback: supabase/rollbacks/20261231040000_auth_p0_recuperacao_down.sql

-- ---------------------------------------------------------------------------
-- 1. recovery_tokens
-- ---------------------------------------------------------------------------
create table if not exists public.recovery_tokens (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  auth_user_id uuid,
  token_lookup text not null unique,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

-- No máximo um token pendente por conta (mesmo padrão de
-- recovery_email_verifications): pedidos concorrentes não deixam dois
-- tokens válidos; o recovery-request invalida o anterior antes de inserir.
create unique index if not exists recovery_tokens_one_pending_per_account
  on public.recovery_tokens (account_id)
  where consumed_at is null;

create index if not exists recovery_tokens_expires_idx
  on public.recovery_tokens (expires_at);

alter table public.recovery_tokens enable row level security;
-- Sem policies públicas: só o service_role (edge functions) acessa.
revoke all on public.recovery_tokens from public, anon, authenticated;
grant select, insert, update, delete on public.recovery_tokens to service_role;

comment on table public.recovery_tokens is
  'Token temporário de recuperação (12 dígitos, uso único, 30 min). Só o HMAC (token_lookup) é gravado; acesso apenas via service_role.';

-- ---------------------------------------------------------------------------
-- 2. confirm_recovery_email_verification
-- ---------------------------------------------------------------------------
-- security definer com search_path fixo e tabelas qualificadas: a RPC roda
-- com o dono da função, mas só o service_role pode executá-la.
create or replace function public.confirm_recovery_email_verification(
  p_account_id uuid,
  p_email text,
  p_code_hash text
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_recovery_email text;
  v_id uuid;
  v_email text;
  v_code_hash text;
  v_expires_at timestamptz;
  v_attempts integer;
begin
  if p_account_id is null
     or p_email is null or length(trim(p_email)) = 0
     or p_code_hash is null or length(p_code_hash) = 0 then
    return 'invalid';
  end if;

  -- Trava a conta primeiro: serializa contra troca concorrente do
  -- recovery_email enquanto a verificação é confirmada.
  select a.recovery_email into v_recovery_email
    from public.accounts a
   where a.id = p_account_id
     for update;
  if not found then
    return 'invalid';
  end if;

  -- Verificação pendente da conta (índice único parcial garante no máximo 1).
  select v.id, v.email, v.code_hash, v.expires_at, v.attempts
    into v_id, v_email, v_code_hash, v_expires_at, v_attempts
    from public.recovery_email_verifications v
   where v.account_id = p_account_id
     and v.consumed_at is null
     for update;
  if not found then
    return 'invalid';
  end if;

  -- O e-mail confirmado precisa ser o que está cadastrado na conta E o da
  -- verificação pendente; qualquer divergência invalida o código emitido.
  if v_recovery_email is null
     or lower(trim(v_recovery_email)) <> lower(trim(p_email))
     or lower(trim(v_email)) <> lower(trim(p_email)) then
    return 'email_changed';
  end if;

  if v_expires_at <= now() then
    return 'expired';
  end if;

  -- Teto de tentativas já atingido: nem o código certo entra; é preciso
  -- solicitar um novo código de verificação.
  if v_attempts >= 5 then
    return 'locked';
  end if;

  if v_code_hash <> p_code_hash then
    update public.recovery_email_verifications
       set attempts = attempts + 1
     where id = v_id
     returning attempts into v_attempts;
    if v_attempts >= 5 then
      return 'locked';
    end if;
    return 'invalid';
  end if;

  update public.recovery_email_verifications
     set consumed_at = now()
   where id = v_id;

  update public.accounts
     set recovery_email_verified = true,
         updated_at = now()
   where id = p_account_id
     and lower(trim(recovery_email)) = lower(trim(p_email));

  return 'verified';
end;
$function$;

revoke all on function public.confirm_recovery_email_verification(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.confirm_recovery_email_verification(uuid, text, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- 3. Expurgo da email_outbox
-- ---------------------------------------------------------------------------
-- Redige terminais e apaga linhas com mais de 30 dias. A cota diária conta
-- linhas criadas hoje (UTC) em email_outbox, então apagar só linhas antigas
-- — com a trava explícita de nunca tocar no dia corrente — preserva a cota.
create or replace function public.expurgar_email_outbox()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
begin
  update public.email_outbox
     set body = '[redigido apos envio]'
   where status in ('sent', 'failed', 'blocked_quota')
     and body <> '[redigido apos envio]';

  delete from public.email_outbox
   where created_at < now() - interval '30 days'
     and created_at < (date_trunc('day', now() at time zone 'utc') at time zone 'utc');
end;
$function$;

revoke all on function public.expurgar_email_outbox()
  from public, anon, authenticated;
grant execute on function public.expurgar_email_outbox()
  to service_role;

-- Redação imediata dos bodies terminais já existentes (códigos permanentes
-- enviados no passado não podem continuar legíveis na fila).
-- IRREVERSÍVEL: o rollback não restaura esses corpos.
update public.email_outbox
   set body = '[redigido apos envio]'
 where status in ('sent', 'failed', 'blocked_quota')
   and body <> '[redigido apos envio]';

-- Cron diário quando pg_cron existe (mesmo padrão guardado da migration
-- 20261026170000); sem a extensão, a migration não falha — só avisa.
do $$
declare
  existing_job bigint;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      select jobid into existing_job from cron.job where jobname = 'expurgar-email-outbox' limit 1;
      if existing_job is not null then perform cron.unschedule(existing_job); end if;
      perform cron.schedule(
        'expurgar-email-outbox',
        '23 3 * * *',
        'select public.expurgar_email_outbox()'
      );
    exception when undefined_table or undefined_function or insufficient_privilege then
      raise notice 'pg_cron indisponivel; agendar public.expurgar_email_outbox() diariamente de forma manual';
    end;
  else
    raise notice 'pg_cron indisponivel; agendar public.expurgar_email_outbox() diariamente de forma manual';
  end if;
end $$;
