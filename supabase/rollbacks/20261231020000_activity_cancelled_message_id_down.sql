-- Rollback de 20261231020000_activity_cancelled_message_id.sql
-- Atenção: voltar o CHECK exige não haver linhas com status cancelled/pending.
drop index if exists public.agent_activity_events_message_idx;
alter table public.agent_activity_events drop column if exists message_id;
alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_status_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_status_check
  check (status in ('running','completed','failed','waiting','retrying'));
