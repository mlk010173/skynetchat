-- Rollback de 20261231060000_recuperacao_rotacao_admin_auditoria.sql.
-- ATENÇÃO: apaga o histórico de auditoria ADM e as rotações pendentes
-- (códigos já rotacionados continuam valendo; só a pendência some).
-- Restaura confirm_recovery_email_verification à versão de
-- 20261231050000 (sem sincronizar auth_codes nem recusar e-mail em uso).
-- Deployar as Edge Functions da versão anterior junto com este rollback:
-- sem a coluna/RPCs, admin-set-* responde 503 e a rotação não acontece.

drop function if exists public.admin_aplicar_mudanca(uuid, uuid, text, text);
drop function if exists public.reivindicar_rotacao_recuperacao(uuid);
drop table if exists public.admin_audit_log;
alter table public.accounts drop column if exists code_recovery_pending_at;

create or replace function public.confirm_recovery_email_verification(p_account_id uuid, p_email text, p_code_hash text)
returns text language plpgsql security definer set search_path = public as $$
declare v record;
begin
  select * into v from recovery_email_verifications
   where account_id=p_account_id and consumed_at is null
   order by created_at desc limit 1 for update;
  if not found then return 'invalid'; end if;
  if lower(v.email) <> lower(p_email) then return 'email_changed'; end if;
  if v.expires_at < now() then return 'expired'; end if;
  if v.attempts >= 5 then return 'locked'; end if;
  if v.code_hash <> p_code_hash then
    update recovery_email_verifications set attempts=attempts+1 where id=v.id;
    return case when v.attempts+1>=5 then 'locked' else 'invalid' end;
  end if;
  update recovery_email_verifications set consumed_at=now() where id=v.id;
  update accounts set recovery_email=lower(p_email), recovery_email_verified=true, updated_at=now() where id=p_account_id;
  return 'verified';
end $$;
revoke all on function public.confirm_recovery_email_verification(uuid,text,text) from public, anon, authenticated;
grant execute on function public.confirm_recovery_email_verification(uuid,text,text) to service_role;
