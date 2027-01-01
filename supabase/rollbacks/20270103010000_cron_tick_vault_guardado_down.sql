-- Rollback de 20270103010000_cron_tick_vault_guardado.sql
-- Manual, fora de migrations/, só na janela do operador.
--
-- NÃO restaura o comando antigo: ele continha o segredo em texto puro e
-- o valor antigo deve ser tratado como vazado/revogado. O rollback
-- apenas desagenda os dois jobs; automações/keepalive param até a
-- correção (chat/site não dependem deles). Para religar, reaplicar a
-- migration guardada com o Vault correto.
--
-- Guarda igual à da migration: declarar a janela na mesma sessão:
--   set skynet.cron_vault_janela = 'aprovada';

do $$
begin
  if coalesce(current_setting('skynet.cron_vault_janela', true), '') <> 'aprovada' then
    raise exception 'cron/Vault rollback: janela nao declarada; nada foi alterado';
  end if;
  if exists (select 1 from cron.job where jobname = 'skynet-automacoes') then
    perform cron.unschedule('skynet-automacoes');
  end if;
  if exists (select 1 from cron.job where jobname = 'skynet-keepalive') then
    perform cron.unschedule('skynet-keepalive');
  end if;
end $$;
