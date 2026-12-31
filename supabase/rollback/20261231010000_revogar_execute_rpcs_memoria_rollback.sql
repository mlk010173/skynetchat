-- Rollback de 20261231010000_revogar_execute_rpcs_memoria.sql.
-- Restaura o estado anterior (EXECUTE para public/anon/authenticated).
-- ATENÇÃO: isso reabre a leitura de conversas/memórias de qualquer usuário
-- por quem tiver a anon key + um user_id. Só usar se a revogação quebrar
-- um chamador legítimo desconhecido, e revogar de novo assim que ele for
-- migrado para service_role. Rodar manualmente; nunca via migrations/.

do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as assinatura
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('match_memories', 'search_conversations')
  loop
    execute format('grant execute on function %s to public, anon, authenticated', fn.assinatura);
  end loop;
end $$;
