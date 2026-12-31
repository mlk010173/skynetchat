-- Rollback de 20261231040000_excluir_minha_conta.sql: remove só a RPC.
-- (Não ressuscita conta já excluída; exclusão é irreversível por desenho.)
drop function if exists public.excluir_minha_conta(uuid, uuid);
