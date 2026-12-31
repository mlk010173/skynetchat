-- Rollback de 20261231080000_sessoes_invalidacao_rotacao.sql.
-- Remove a RPC e a coluna. Sessões auth.sessions já apagadas não voltam
-- (usuário entra de novo); JWTs antigos voltam a valer até expirar.
drop function if exists public.invalidar_sessoes_conta(uuid);
alter table public.accounts drop column if exists sessions_invalidated_at;
