-- Rollback de 20261231050000_auth_unificacao_indices.sql
-- Remove apenas o índice criado por ela (auth_codes_user_id_key).
-- accounts_auth_user_id_key é do baseline (20261108210000) e NÃO é
-- removido aqui.
drop index if exists public.auth_codes_user_id_key;
