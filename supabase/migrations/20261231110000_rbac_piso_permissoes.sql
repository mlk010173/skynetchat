-- RBAC Computador/Codex + piso de permissões (frente backend/banco 6/10).
--
-- 1) Domínio fechado de tier/role/politica: valor fora do conjunto não
--    entra mais por escrita nova (fail-closed no banco, não só na edge).
--    NOT VALID de propósito: linha antiga fora do domínio não trava a
--    migration; ela continua valendo para INSERT/UPDATE novos. Depois de
--    conferir/limpar linhas antigas, o dono valida com:
--      alter table public.accounts validate constraint accounts_tier_dominio;
--      alter table public.accounts validate constraint accounts_role_dominio;
--      alter table public.acc_permissoes validate constraint acc_permissoes_politica_dominio;
-- 2) acc_permissoes.politica default 'livre' -> 'critico': insert sem
--    política nunca nasce liberado.
-- 3) Revoke em tabelas sensíveis sem policy (só service_role): se um dia
--    uma policy for criada por engano, anon/authenticated continuam sem
--    grant. RLS já está ligada nessas tabelas (baseline).

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'accounts_tier_dominio') then
    alter table public.accounts
      add constraint accounts_tier_dominio
      check (tier in ('free', 'pro', 'admin')) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'accounts_role_dominio') then
    alter table public.accounts
      add constraint accounts_role_dominio
      check (role is null or role in ('user', 'dev', 'admin', 'owner', 'dono')) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_permissoes_politica_dominio') then
    alter table public.acc_permissoes
      add constraint acc_permissoes_politica_dominio
      check (politica in ('livre', 'leve', 'critico', 'bloqueado')) not valid;
  end if;
end $$;

alter table public.acc_permissoes alter column politica set default 'critico';

do $$
declare
  t text;
begin
  foreach t in array array[
    'accounts', 'acc_sessions', 'acc_permissoes', 'acc_pedidos',
    'acc_memory', 'acc_uso', 'api_keys', 'api_log',
    'sandbox_arquivos', 'sandbox_historico', 'auth_codes', 'auth_attempts'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('revoke all on table public.%I from public, anon, authenticated', t);
      execute format('grant all on table public.%I to service_role', t);
    end if;
  end loop;
end $$;
