-- ============================================================================
-- ROLLBACK de 20261231030100_activity_retencao_cron.sql
-- ----------------------------------------------------------------------------
-- Desagenda a retenção diária e derruba o índice de varredura. NÃO apaga
-- eventos nem a função limpar_agent_activity_events (ela é da migration
-- 20261230010000; sem o job, a retenção volta a ser manual). Idempotente e
-- seguro sem pg_cron instalado.
-- ============================================================================

do $$
declare
  existing_job bigint;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      select jobid into existing_job from cron.job
       where jobname = 'limpar-agent-activity-events' limit 1;
      if existing_job is not null then
        perform cron.unschedule(existing_job);
      end if;
    exception when undefined_table or undefined_function then
      raise notice 'pg_cron indisponivel: nenhum job para desagendar';
    end;
  end if;
end $$;

drop index if exists public.agent_activity_events_created_idx;
