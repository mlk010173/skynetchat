-- P0 cron/Vault — PREPARADA E GUARDADA, NÃO EXECUTAR FORA DA JANELA.
-- Fila P0 2027-01-01 (item d). Esta migration NÃO rotaciona segredo
-- nenhum por si só e ABORTA sem tocar nos jobs se qualquer guarda
-- faltar. Aplicar só na janela aprovada pelo Pedro, por um publicador.
--
-- Diagnóstico (medido 2026-12-31, só booleano; valor nunca lido/exposto):
--   cron.job 'skynet-automacoes' e 'skynet-keepalive' (*/5) têm
--   credencial em texto puro na definição do comando; vault.secrets = 0.
--   Quem lê cron.job (backup, dump, painel, log) lê o token de tick e
--   pode disparar automations-tick à vontade.
--
-- PRÉ-CONDIÇÕES DO OPERADOR (fora do repo; valor nunca em chat/commit):
--   1. Gerar segredo novo forte e rotacionar TICK_TOKEN no secret da
--      Edge Function automations-tick (o atual esteve em definição
--      legível: tratar como vazado). Ideal: aceitar antigo+novo por
--      janela curta se a function suportar; senão, troca com cron
--      pausado e prova imediata (ver docs do plano de rotação).
--   2. Criar no Vault o secret 'skynet_tick_token' com o MESMO valor
--      novo (vault.create_secret pelo painel/CLI do executor).
--   3. Confirmar que keepalive é pública (verify_jwt=false, sem auth no
--      código): esta migration chama sem credencial, igual às sondas
--      públicas. Se houver outro uso da credencial, PARAR e revisar.
--   4. Na MESMA sessão que aplicar esta migration, declarar a janela:
--        set skynet.cron_vault_janela = 'aprovada';
--      Sem isso ela aborta (proteção contra aplicação em lote acidental
--      junto de outras migrations).
--
-- O que ela faz (só com as guardas acima): recria os dois jobs com o
-- MESMO schedule atual, lendo o token do Vault em tempo de execução —
-- cron.job.command deixa de conter o valor. Rollback em
-- supabase/rollbacks/20270103010000_cron_tick_vault_guardado_down.sql
-- (desagenda; NUNCA restaura o comando com segredo em texto puro).

do $$
declare
  sched_automacoes text;
  sched_keepalive text;
begin
  -- Guarda 1: janela explicitamente aprovada nesta sessão.
  if coalesce(current_setting('skynet.cron_vault_janela', true), '') <> 'aprovada' then
    raise exception 'cron/Vault: janela nao declarada (set skynet.cron_vault_janela = ''aprovada'' na sessao do operador); nada foi alterado';
  end if;

  -- Guarda 2: secret novo já existe no Vault (rotação é pré-condição).
  if not exists (select 1 from vault.secrets where name = 'skynet_tick_token') then
    raise exception 'cron/Vault: vault secret skynet_tick_token ausente; rotacionar TICK_TOKEN e criar o secret antes (ver cabecalho); nada foi alterado';
  end if;

  -- Guarda 3: os dois jobs existem (preserva o schedule real de cada um;
  -- se o nome/schedule mudou em produção, parar e revisar, não inventar).
  select schedule into sched_automacoes
    from cron.job where jobname = 'skynet-automacoes';
  select schedule into sched_keepalive
    from cron.job where jobname = 'skynet-keepalive';
  if sched_automacoes is null or sched_keepalive is null then
    raise exception 'cron/Vault: job skynet-automacoes/skynet-keepalive nao encontrado; conferir cron.job (so jobname/schedule) e revisar; nada foi alterado';
  end if;

  -- automações: token lido do Vault na execução, nunca na definição.
  perform cron.unschedule('skynet-automacoes');
  perform cron.schedule(
    'skynet-automacoes',
    sched_automacoes,
    $job$
    select net.http_post(
      url := 'https://rkgwhhtenfozdwzpvxjj.supabase.co/functions/v1/automations-tick',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-tick-token', (select decrypted_secret from vault.decrypted_secrets
                          where name = 'skynet_tick_token')
      ),
      body := '{}'::jsonb
    );
    $job$
  );

  -- keepalive: função pública; sem credencial no comando.
  perform cron.unschedule('skynet-keepalive');
  perform cron.schedule(
    'skynet-keepalive',
    sched_keepalive,
    $job$
    select net.http_post(
      url := 'https://rkgwhhtenfozdwzpvxjj.supabase.co/functions/v1/keepalive',
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body := '{}'::jsonb
    );
    $job$
  );
end $$;

-- Verificação pós-janela (booleano apenas, nunca exibir o comando):
--   select jobname, schedule, active,
--          (command like '%vault.decrypted_secrets%') as usa_vault
--     from cron.job
--    where jobname in ('skynet-automacoes', 'skynet-keepalive');
-- Esperado: automacoes usa_vault=true; keepalive usa_vault=false e sem
-- header de credencial. Depois: 1 tick controlado + cron.job_run_details
-- succeeded nos dois; tick 401 = Vault != secret da function (corrigir o
-- Vault/TICK_TOKEN, nunca voltar ao texto puro). Só então revogar o
-- segredo antigo em qualquer outro lugar e registrar data/jobname/nome
-- do secret (sem valores) no inventário.
