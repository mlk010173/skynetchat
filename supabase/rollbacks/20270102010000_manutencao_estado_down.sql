-- Rollback de 20270102010000_manutencao_estado.sql.
-- Remove RPC, histórico e estado. A Edge Function `manutencao` volta
-- ao fail-open "não medido/indisponível" (GET 200, POST 503) — o site
-- não trava. O histórico de auditoria é perdido: exportar antes se
-- importar.
drop function if exists public.manutencao_definir(text, text, timestamptz, timestamptz, jsonb, uuid, text);
drop table if exists public.manutencao_historico;
drop table if exists public.manutencao_estado;
