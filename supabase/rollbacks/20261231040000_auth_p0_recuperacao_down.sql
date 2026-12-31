-- Rollback de 20261231040000_auth_p0_recuperacao.sql
--
-- Remove: cron 'expurgar-email-outbox', public.expurgar_email_outbox(),
-- public.confirm_recovery_email_verification(...) e public.recovery_tokens.
--
-- IRREVERSÍVEL / NÃO restaurado por este rollback:
--   * bodies de email_outbox já redigidos ('[redigido apos envio]') — os
--     textos originais (que continham códigos) foram destruídos de propósito
--     e não voltam;
--   * linhas de email_outbox com mais de 30 dias já apagadas pelo expurgo;
--   * tokens de recuperação em voo: ao dropar recovery_tokens, qualquer
--     código temporário já enviado deixa de funcionar (o usuário pede outro
--     depois que o desenho novo voltar, ou usa o fluxo antigo se as funções
--     também forem revertidas).
--
-- Atenção à ordem: se as funções auth/auth-code novas já estiverem no ar,
-- reverta o deploy delas ANTES (ou junto) deste rollback — sem a tabela e
-- sem a RPC, recovery-request vira fail-soft neutro (não envia nada) e
-- recovery-email-verify passa a responder erro 500.

-- Cron primeiro, guardado pela existência do pg_cron (padrão da migration).
do $$
declare
  existing_job bigint;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      select jobid into existing_job from cron.job where jobname = 'expurgar-email-outbox' limit 1;
      if existing_job is not null then perform cron.unschedule(existing_job); end if;
    exception when undefined_table or undefined_function or insufficient_privilege then
      raise notice 'pg_cron indisponivel; remover o job expurgar-email-outbox manualmente, se existir';
    end;
  end if;
end $$;

drop function if exists public.expurgar_email_outbox();
drop function if exists public.confirm_recovery_email_verification(uuid, text, text);
drop table if exists public.recovery_tokens;
