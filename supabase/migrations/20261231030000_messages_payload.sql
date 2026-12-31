-- SKYNET · corrige HTTP 500 ao abrir conversa do histórico (2026-12-31).
--
-- Causa raiz: o commit 416eeb8 (2026-11-07, "player volta ao reabrir a
-- conversa") passou a selecionar messages.payload em
-- supabase/functions/conversations/index.ts e a gravar payload
-- ({midia}|{quadro}) no insert da resposta direta em
-- supabase/functions/chat/index.ts, mas nenhuma migration criou a coluna.
-- Conferido em produção (information_schema, 2026-12-31): public.messages
-- tem id, conversation_id, role, content, model, created_at, search_text,
-- embedding, execucao_id — sem payload. Resultado: GET conversations?id=
-- sempre 500 "Falha ao carregar mensagens." (Postgres 42703) e respostas
-- diretas com mídia/clima nunca eram gravadas.
--
-- ADITIVA e IDEMPOTENTE. Aplicar ANTES ou junto do deploy das funções
-- conversations/chat: com a coluna criada, até a função atual em produção
-- volta a abrir o histórico. Rollback em supabase/rollbacks/.

alter table public.messages
  add column if not exists payload jsonb not null default '{}'::jsonb;

comment on column public.messages.payload is
  'Extras de exibição da mensagem (ex.: {midia:{...}} player, {quadro:{tipo:"clima",dados:{...}}}); {} quando não há.';
