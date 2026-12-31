-- SKYNET · item 4: rotação de código invalida sessões/JWT anteriores.
--
-- Gap: new-code / admin-novo-codigo / rotação pós-uso revogavam só as
-- sessões opacas (acc_sessions). Um JWT do Supabase Auth emitido antes
-- da rotação continuava aceito nas Edge Functions (auth session, chat,
-- conversations, identidade...) até expirar — e o refresh token antigo
-- cunhava access tokens novos indefinidamente.
--
-- Correção em duas camadas:
-- 1) accounts.sessions_invalidated_at = instante da última rotação.
--    Toda função que aceita JWT recusa iat <= esse instante
--    (_shared/sessao-invalidacao.ts, regra pura com teste).
-- 2) RPC invalidar_sessoes_conta apaga auth.sessions do usuário (o
--    refresh token morre junto, via cascade) e revoga acc_sessions,
--    tudo na mesma transação que marca o timestamp.
--
-- ADITIVA e IDEMPOTENTE. Aplicar ANTES do deploy das functions desta
-- frente; o código degrada para "só revoga opacas" se a RPC faltar.
-- Rollback em supabase/rollbacks/20261231080000_sessoes_invalidacao_rotacao_down.sql.

alter table public.accounts
  add column if not exists sessions_invalidated_at timestamptz;

comment on column public.accounts.sessions_invalidated_at is
  'Ultima rotacao de codigo: JWT do Supabase Auth com iat anterior/igual a este instante e recusado nas Edge Functions; sessoes opacas criadas antes tambem morrem. Null = nunca rotacionou.';

create or replace function public.invalidar_sessoes_conta(p_account_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_auth_user_id uuid;
  v_agora timestamptz := now();
begin
  select a.auth_user_id into v_auth_user_id
    from public.accounts a
   where a.id = p_account_id
   for update;
  if not found then
    return null;
  end if;

  update public.accounts
     set sessions_invalidated_at = v_agora, updated_at = v_agora
   where id = p_account_id;

  update public.acc_sessions
     set revoked = true
   where account_id = p_account_id and revoked = false;

  -- Mata refresh tokens: sem a linha em auth.sessions o GoTrue recusa
  -- renovar, entao o JWT antigo nao se perpetua alem do exp.
  if v_auth_user_id is not null then
    delete from auth.sessions where user_id = v_auth_user_id;
  end if;

  return v_agora;
end $$;

revoke all on function public.invalidar_sessoes_conta(uuid) from public, anon, authenticated;
grant execute on function public.invalidar_sessoes_conta(uuid) to service_role;
