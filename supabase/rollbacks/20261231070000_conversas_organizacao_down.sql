-- Rollback de 20261231070000_conversas_organizacao.sql.
-- Perde fixadas/arquivadas/pastas (só organização; conversas e mensagens
-- ficam). A edge conversations volta a degradar para a lista básica.
drop index if exists public.conversations_organizacao_idx;
drop index if exists public.conversations_organizacao_user_idx;
alter table public.conversations
  drop column if exists pinned_at,
  drop column if exists archived_at,
  drop column if exists folder;
