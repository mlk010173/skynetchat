-- Rollback de 20261231030000_messages_payload.sql.
-- ATENÇÃO: sem a coluna, conversations/chat antigos voltam ao HTTP 500 ao
-- abrir o histórico; só rode junto do rollback das funções para uma versão
-- que não selecione/grave payload (ou com o fallback de _shared/mensagens.ts).
alter table public.messages drop column if exists payload;
