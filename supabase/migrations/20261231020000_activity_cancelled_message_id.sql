-- SKYNET · Activity UI patch (2026-12-31): status 'cancelled' + message_id.
-- 1) O CHECK original de agent_activity_events não aceitava 'cancelled', por
--    isso o chat persistia agent.cancelled com status 'failed' e o replay
--    mostrava falha. Esta migration libera 'cancelled' (e 'pending').
-- 2) message_id (nullable, sem FK) para associação durável evento->mensagem
--    no replay, quando o backend passar a conhecê-lo; hoje fica null e o
--    casamento por task_id/tempo continua valendo. Nada é inventado.
-- ADITIVA, IDEMPOTENTE, reversível (rollback ao lado). NÃO aplicada em
-- produção por esta frente: arquivo para revisão/aprovação do Pedro.

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_status_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_status_check
  check (status in ('pending','running','completed','failed','cancelled','waiting','retrying'));

alter table public.agent_activity_events
  add column if not exists message_id uuid;

create index if not exists agent_activity_events_message_idx
  on public.agent_activity_events (message_id, seq)
  where message_id is not null;

comment on column public.agent_activity_events.message_id is
  'Mensagem do assistente dona da execução, quando conhecida; null = casamento por task_id/tempo no replay.';
