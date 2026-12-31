-- Unificação auth_codes/accounts (frente B): índices únicos que a
-- sincronização pressupõe.
--
-- Estado conferido no repo (2026-12-31):
--  * accounts.auth_user_id: índice único parcial JÁ existe no baseline
--    (accounts_auth_user_id_key, 20261108210000). Aqui só garantimos.
--  * auth_codes.user_id: só índice comum (idx_auth_codes_user_id) —
--    nada impede duas linhas para o mesmo usuário, e a sincronização
--    usa maybeSingle() por user_id. code_lookup já é UNIQUE.
--
-- Duplicado legado NÃO pode derrubar a migration nem trancar ninguém:
-- se houver duplicados, emite WARNING com a contagem e PULA a criação
-- daquele índice (resolver manualmente; ver docs/auth-p0-unificacao.md).
-- Pré-checagem manual opcional:
--   select auth_user_id, count(*) from public.accounts
--    where auth_user_id is not null group by 1 having count(*) > 1;
--   select user_id, count(*) from public.auth_codes
--    group by 1 having count(*) > 1;
--
-- NÃO aplicada automaticamente; aplicar manualmente.
-- Rollback: supabase/rollbacks/20261231050000_auth_unificacao_indices_down.sql

do $$
declare
  duplicados int;
begin
  select count(*) into duplicados from (
    select auth_user_id from public.accounts
    where auth_user_id is not null
    group by auth_user_id having count(*) > 1
  ) d;
  if duplicados > 0 then
    raise warning 'accounts.auth_user_id: % valor(es) duplicado(s); índice único parcial NÃO criado/garantido. Resolver manualmente antes de reexecutar.', duplicados;
  else
    create unique index if not exists accounts_auth_user_id_key
      on public.accounts (auth_user_id)
      where auth_user_id is not null;
  end if;

  select count(*) into duplicados from (
    select user_id from public.auth_codes
    group by user_id having count(*) > 1
  ) d;
  if duplicados > 0 then
    raise warning 'auth_codes.user_id: % usuário(s) com mais de uma linha; índice único NÃO criado. A sincronização usa maybeSingle() e pode falhar para esses usuários até resolver.', duplicados;
  else
    create unique index if not exists auth_codes_user_id_key
      on public.auth_codes (user_id);
  end if;
end $$;
