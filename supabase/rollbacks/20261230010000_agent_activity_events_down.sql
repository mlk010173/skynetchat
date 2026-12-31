-- ============================================================================
-- ROLLBACK de 20261230010000_agent_activity_events.sql
-- ----------------------------------------------------------------------------
-- Desfaz SOMENTE o que aquela migration criou. ATENÇÃO: derrubar a tabela
-- apaga os eventos de atividade gravados (timeline/replay). Rode só com
-- decisão do Pedro. O chat continua emitindo os eventos ao vivo; o insert
-- passa a falhar em silêncio (fail-soft), sem derrubar o stream.
--
-- public.conta_vinculada NÃO é derrubada: ela já existia (migration
-- 20261228010000_missao_memoria_obs.sql) e outras políticas dependem dela.
-- ============================================================================

drop function if exists public.limpar_agent_activity_events(integer);

drop policy if exists agent_activity_events_select_own on public.agent_activity_events;

-- índices e constraints caem junto com a tabela
drop table if exists public.agent_activity_events;
