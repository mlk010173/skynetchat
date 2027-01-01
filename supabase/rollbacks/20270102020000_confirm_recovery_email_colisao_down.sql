-- Rollback de 20270102020000_confirm_recovery_email_colisao.sql.
-- Restaura confirm_recovery_email_verification à versão de
-- 20261231060000 (sem liberar e-mail não verificado de outra conta,
-- sem 'not_found', sem tratar unique_violation — ou seja, volta o bug
-- do 500 genérico quando outra conta detém o e-mail sem verificar).
-- O índice accounts_recovery_email_unico NÃO é removido: ele já
-- existia em produção antes desta migration (drift versionado por ela).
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
