-- SKYNET · organização de conversas (item 6 da reconstrução, 2026-12-31).
--
-- Fixar / arquivar / pastas no histórico. ADITIVA e IDEMPOTENTE: três
-- colunas anuláveis em public.conversations; conversa antiga nasce não
-- fixada, não arquivada, sem pasta. A edge `conversations` degrada
-- honestamente sem esta migration (lista básica + 503 no PATCH de
-- organização), então pode aplicar antes ou depois do deploy da função.
-- Rollback em supabase/rollbacks/20261231070000_conversas_organizacao_down.sql.

alter table public.conversations
  add column if not exists pinned_at timestamptz,
  add column if not exists archived_at timestamptz,
  add column if not exists folder text;

comment on column public.conversations.pinned_at is
  'Quando a conversa foi fixada no histórico (null = não fixada).';
comment on column public.conversations.archived_at is
  'Quando a conversa foi arquivada (null = ativa; arquivada sai da lista principal, não apaga).';
comment on column public.conversations.folder is
  'Nome da pasta do histórico escolhida pelo dono (null = sem pasta).';

-- lista do histórico: fixadas primeiro, depois recentes, por dono
create index if not exists conversations_organizacao_idx
  on public.conversations (account_id, pinned_at desc nulls last, updated_at desc);
create index if not exists conversations_organizacao_user_idx
  on public.conversations (user_id, pinned_at desc nulls last, updated_at desc);
