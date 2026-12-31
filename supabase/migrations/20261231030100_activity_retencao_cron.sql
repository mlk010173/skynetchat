-- ============================================================================
-- SKYNET · Activity UI — retenção AGENDADA de agent_activity_events
-- (2026-12-31, P0 backend)
-- ----------------------------------------------------------------------------
-- A migration 20261230010000 criou public.limpar_agent_activity_events(30)
-- mas SEM agendamento: a retenção de 30 dias nunca rodava sozinha e a
-- tabela cresceria sem limite. Esta migration agenda a limpeza diária via
-- pg_cron (já usado no projeto: cleanup de anon_requests/image_requests e
-- automations-tick), no mesmo padrão defensivo de
-- 20261026170000_image_rate_limit.sql.
--
-- ADITIVA, IDEMPOTENTE (rodar duas vezes não duplica o job) e REVERSÍVEL
-- (rollback em supabase/rollbacks/20261231030100_activity_retencao_cron_down.sql,
-- que só desagenda e derruba o índice — não apaga eventos).
-- NÃO aplicada em produção por esta frente: arquivo para o coordenador
-- aplicar DEPOIS de 20261230010000 e 20261231020000, nesta ordem.
--
-- Se pg_cron não estiver disponível no banco, a migration NÃO falha: emite
-- NOTICE e a retenção continua manual (alternativa honesta — conferir com
-- `select jobname, schedule, active from cron.job
--   where jobname = 'limpar-agent-activity-events';` após aplicar; sem a
-- linha, chamar select public.limpar_agent_activity_events(30); à mão ou
-- habilitar pg_cron no painel e rodar esta migration de novo).
-- ============================================================================

do $$
declare
  existing_job bigint;
begin
  -- Ordem importa: sem a função de retenção, agendar criaria um job que
  -- falha toda noite em silêncio. Falhar alto aqui é o comportamento certo.
  if to_regprocedure('public.limpar_agent_activity_events(integer)') is null then
    raise exception 'limpar_agent_activity_events(integer) nao existe: aplique 20261230010000_agent_activity_events.sql antes desta migration';
  end if;

  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      select jobid into existing_job from cron.job
       where jobname = 'limpar-agent-activity-events' limit 1;
      if existing_job is not null then
        perform cron.unschedule(existing_job);
      end if;
      -- Diário às 03:23 (horário do banco, UTC no Supabase): fora do pico,
      -- apaga eventos com mais de 30 dias e retorna a contagem no log do job.
      perform cron.schedule(
        'limpar-agent-activity-events',
        '23 3 * * *',
        'select public.limpar_agent_activity_events(30)'
      );
    exception when undefined_table or undefined_function then
      raise notice 'pg_cron indisponivel (schema cron ausente): retencao de agent_activity_events segue manual via limpar_agent_activity_events(30)';
    end;
  else
    raise notice 'extensao pg_cron ausente: retencao de agent_activity_events segue manual via limpar_agent_activity_events(30); habilite pg_cron e rode esta migration de novo para agendar';
  end if;
end $$;

-- Índice p/ o DELETE da retenção (created_at global): os índices existentes
-- são compostos com conversation/user/account e não servem à varredura por
-- idade. Guardado p/ não falhar se a tabela ainda não existir — nesse caso
-- o bloco acima já teria abortado pela função ausente.
create index if not exists agent_activity_events_created_idx
  on public.agent_activity_events (created_at);

comment on index public.agent_activity_events_created_idx is
  'Varredura da retenção diária (limpar_agent_activity_events via pg_cron, job limpar-agent-activity-events).';
