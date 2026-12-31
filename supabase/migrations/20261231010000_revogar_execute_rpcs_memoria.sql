-- Revoga EXECUTE público das RPCs de memória/busca (verificação 2026-12-30:
-- match_memories e search_conversations estavam executáveis por anon/PUBLIC
-- via PostgREST, ou seja, qualquer um com a anon key podia chamar com um
-- user_id arbitrário e ler conteúdo de conversas de outro usuário).
--
-- Chamadores reais no repo (conferido em 2026-12-30): somente Edge Functions
-- com service_role — chat/index.ts (match_memories via svc) e
-- conversations/index.ts (search_conversations via svc). Nenhum chamador
-- anon/authenticated no frontend. Por isso revoga também de authenticated.
--
-- NÃO APLICADA automaticamente: aplicar manualmente após revisar, junto do
-- deploy das funções desta frente. Rollback em
-- supabase/rollback/20261231010000_revogar_execute_rpcs_memoria_rollback.sql
-- (fora de migrations/ para nunca rodar sozinho).
--
-- Dinâmico por pg_proc: cobre qualquer assinatura/overload existente e o
-- schema onde o tipo vector estiver (public ou extensions), sem depender
-- de escrever a assinatura à mão. Idempotente.

do $$
declare
  fn record;
  achou boolean := false;
begin
  for fn in
    select p.oid::regprocedure as assinatura
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('match_memories', 'search_conversations')
  loop
    achou := true;
    execute format('revoke all on function %s from public, anon, authenticated', fn.assinatura);
    execute format('grant execute on function %s to service_role', fn.assinatura);
  end loop;
  if not achou then
    raise exception 'match_memories/search_conversations não encontradas em public — nada revogado, revisar antes de aplicar';
  end if;
end $$;
