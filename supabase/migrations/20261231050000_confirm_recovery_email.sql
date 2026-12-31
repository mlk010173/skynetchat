-- RPC chamada por auth recovery-email-verify; faltava no banco (verificar sempre 500).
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
