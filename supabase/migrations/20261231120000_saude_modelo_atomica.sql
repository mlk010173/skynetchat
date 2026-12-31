-- Saúde de modelo atômica (frente backend 2026-12-31).
--
-- Problema: _shared/router.ts registrava saúde com ler-modificar-escrever
-- (select + upsert). Sob respostas simultâneas, duas escritas liam a mesma
-- linha e a segunda apagava a primeira: ok/fail, avg_ms e cooldown ficavam
-- errados justamente nos modelos mais usados.
--
-- Esta migration:
--   1) cria a coluna consec_fail (o contador de falhas consecutivas viajando
--      embutido em last_error "[consec=N]" deixa de ser necessário);
--   2) cria a RPC registrar_saude_modelo: um único INSERT ... ON CONFLICT
--      DO UPDATE, com a mesma conta de calcularRegistroSaude no router
--      (EWMA de latência alfa=1/min(ok,10), cooldown 30s/120s/600s por
--      falhas consecutivas, sucesso zera contador e last_error).
--
-- Compatibilidade: o código chama a RPC e, se ela ainda não existir
-- (PGRST202/42883), cai para o caminho legado — deploy da função pode vir
-- antes ou depois desta migration. NÃO aplicada automaticamente: aplicar
-- manualmente após revisão, como as demais. Rollback em
-- supabase/rollbacks/20261231120000_saude_modelo_atomica_down.sql.

alter table public.model_health
  add column if not exists consec_fail integer not null default 0;

-- Backfill do contador embutido em last_error ("... [consec=N]"), uma vez:
update public.model_health
set consec_fail = coalesce(
      (regexp_match(coalesce(last_error, ''), '\[consec=(\d+)\]$'))[1]::integer, 0)
where consec_fail = 0 and last_error like '%[consec=%';

create or replace function public.registrar_saude_modelo(
  p_model_id text,
  p_sucesso boolean,
  p_ms integer,
  p_erro text
)
returns void
language plpgsql
security invoker
set search_path = public, pg_temp
as $function$
declare
  v_ms integer := case when p_ms is null or p_ms <= 0 then 0
                       else least(p_ms, 120000) end;
begin
  if p_model_id is null or length(p_model_id) < 1 or length(p_model_id) > 200 then
    return;
  end if;

  insert into public.model_health as mh
    (model_id, ok, fail, avg_ms, cooldown_until, last_error, consec_fail, updated_at)
  values (
    p_model_id,
    case when p_sucesso then 1 else 0 end,
    case when p_sucesso then 0 else 1 end,
    case when p_sucesso then v_ms else 0 end,
    case when p_sucesso then null else now() + interval '30 seconds' end,
    case when p_sucesso then null
         else left(coalesce(p_erro, 'erro'), 180) || ' [consec=1]' end,
    case when p_sucesso then 0 else 1 end,
    now()
  )
  on conflict (model_id) do update set
    ok = mh.ok + case when p_sucesso then 1 else 0 end,
    fail = mh.fail + case when p_sucesso then 0 else 1 end,
    -- EWMA: alfa = 1/min(ok_novo, 10); falha ou ms desconhecido não mexe
    avg_ms = case
      when not p_sucesso or v_ms = 0 then mh.avg_ms
      when mh.avg_ms = 0 then v_ms
      else round(
        mh.avg_ms * (1 - 1.0 / least(greatest(mh.ok + 1, 1), 10))
        + v_ms * (1.0 / least(greatest(mh.ok + 1, 1), 10))
      )::integer
    end,
    consec_fail = case when p_sucesso then 0 else mh.consec_fail + 1 end,
    cooldown_until = case
      when p_sucesso then null
      when mh.consec_fail + 1 >= 3 then now() + interval '600 seconds'
      when mh.consec_fail + 1 = 2 then now() + interval '120 seconds'
      else now() + interval '30 seconds'
    end,
    last_error = case
      when p_sucesso then null
      else left(coalesce(p_erro, 'erro'), 180)
           || ' [consec=' || (mh.consec_fail + 1)::text || ']'
    end,
    updated_at = now();
end;
$function$;

-- Só o backend (service_role) registra saúde; nada de anon/authenticated
-- envenenando o roteador via PostgREST.
revoke all on function public.registrar_saude_modelo(text, boolean, integer, text)
  from public, anon, authenticated;
grant execute on function public.registrar_saude_modelo(text, boolean, integer, text)
  to service_role;
