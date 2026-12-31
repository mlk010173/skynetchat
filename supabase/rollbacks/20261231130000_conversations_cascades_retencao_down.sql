-- Rollback de 20261231130000_conversations_cascades_retencao.sql
-- Desagenda o cron, derruba RPCs/trigger/constraint e as FKs criadas por
-- aquela migration (pelos nomes dela; FK pré-existente de produção, com
-- outro nome, NÃO é tocada; se a FK de produção já tinha exatamente um
-- destes nomes antes da migration, confira pg_constraint antes de rodar). Não restaura mensagens órfãs já limpas pelo
-- cron nem a coluna payload (dona dela é a 20261231030000).

do $$
declare
  existing_job bigint;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      select jobid into existing_job from cron.job
       where jobname = 'limpar-mensagens-orfas' limit 1;
      if existing_job is not null then
        perform cron.unschedule(existing_job);
      end if;
    exception when undefined_table or undefined_function then
      raise notice 'pg_cron indisponivel: nada a desagendar';
    end;
  end if;
end $$;

drop function if exists public.limpar_mensagens_orfas(integer, integer);
drop function if exists public.apagar_conversa(uuid, uuid, uuid);

drop trigger if exists trg_touch_conversation on public.messages;
drop function if exists public.touch_conversation();

alter table public.messages
  drop constraint if exists messages_payload_objeto_teto;
alter table public.messages
  drop constraint if exists messages_conversation_id_fkey;
alter table public.conversations
  drop constraint if exists conversations_account_id_fkey;
alter table public.conversations
  drop constraint if exists conversations_user_id_fkey;
