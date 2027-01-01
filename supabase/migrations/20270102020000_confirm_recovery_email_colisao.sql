-- Bug 2027-01-01: código de 8 dígitos correto -> "Não foi possível
-- confirmar o código." (500 genérico), em loop até expirar.
--
-- Causa raiz (medida em produção, somente leitura, sem expor e-mail):
--   * existe em produção o índice único
--     accounts_recovery_email_unico ON accounts (lower(recovery_email))
--     WHERE recovery_email IS NOT NULL — criado fora do repo (drift:
--     nenhuma migration o cria; docs/AUDITORIA-BANCO-2026-12-31.md o
--     cita). Ele vale para e-mail verificado OU NÃO.
--   * a conta logada (vinculada ao Auth) pediu a troca para o e-mail do
--     dono, mas uma conta antiga só-código (sem auth_user_id) já detém
--     esse e-mail como recovery_email NÃO verificado.
--   * o envio (auth recovery-email) só bloqueia e-mail já VERIFICADO em
--     outra conta, e a RPC de 20261231060000 idem ('email_in_use').
--     Então o código é enviado, o hash confere, e o UPDATE em accounts
--     viola o índice único (23505): a RPC levanta, a transação volta
--     atrás (attempts/consumed_at intactos) e a Edge Function devolvia
--     o 500 genérico. Redigitar o código certo nunca confirmava.
--
-- Correção: prova de controle da caixa (código de 8 dígitos conferido)
-- vence reivindicação NÃO verificada de outra conta: a RPC libera o
-- e-mail da(s) conta(s) não verificada(s) (accounts + auth_codes) na
-- mesma transação e só então grava o verificado. E-mail já VERIFICADO
-- em outra conta continua recusado ('email_in_use'), sem tocar nela.
-- Qualquer unique_violation residual (corrida com outro escritor, ex.:
-- signup gravando o mesmo e-mail entre a liberação e o UPDATE) vira
-- 'email_in_use' em vez de exceção/500. Sem pendência vira 'not_found'
-- (antes era 'invalid', misturado com código errado).
--
-- Também versiona o índice único (no-op onde já existe, como em
-- produção). Se algum ambiente tiver duplicados, a criação do índice é
-- pulada com NOTICE em vez de derrubar a correção da RPC — limpar os
-- duplicados continua sendo decisão separada do dono.
--
-- Aplicar ANTES ou DEPOIS do deploy da Edge Function auth: os dois
-- lados toleram a ordem (a função nova traduz 23505 da RPC antiga para
-- a recusa honesta; a RPC nova devolve os mesmos status de antes, mais
-- 'not_found', que a função antiga trata como código inválido).
-- Rollback em supabase/rollbacks/20270102020000_confirm_recovery_email_colisao_down.sql

create or replace function public.confirm_recovery_email_verification(
  p_account_id uuid, p_email text, p_code_hash text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v record;
  v_auth_user_id uuid;
begin
  select * into v from public.recovery_email_verifications
   where account_id = p_account_id and consumed_at is null
   order by created_at desc limit 1 for update;
  if not found then return 'not_found'; end if;
  if lower(v.email) <> lower(p_email) then return 'email_changed'; end if;
  if v.expires_at < now() then return 'expired'; end if;
  if v.attempts >= 5 then return 'locked'; end if;
  if v.code_hash <> p_code_hash then
    update public.recovery_email_verifications set attempts = attempts + 1 where id = v.id;
    return case when v.attempts + 1 >= 5 then 'locked' else 'invalid' end;
  end if;

  -- Daqui em diante o código CONFERIU: quem chamou provou a caixa.
  -- Serializa confirmações do mesmo e-mail em contas diferentes.
  perform pg_advisory_xact_lock(hashtext('recovery_email:' || lower(p_email)));

  -- E-mail já verificado em OUTRA conta: recusa sem tocar em nada.
  if exists (
    select 1 from public.accounts a
     where a.id <> p_account_id
       and a.recovery_email_verified = true
       and lower(a.recovery_email) = lower(p_email)
  ) then
    return 'email_in_use';
  end if;

  begin
    -- Libera reivindicações NÃO verificadas do mesmo e-mail em outras
    -- contas (ex.: conta antiga só-código do próprio dono). Sem isto o
    -- índice único accounts_recovery_email_unico barra o UPDATE abaixo
    -- com 23505 mesmo com o código certo. auth_codes acompanha.
    with liberadas as (
      update public.accounts a
         set recovery_email = null,
             recovery_email_verified = false,
             updated_at = now()
       where a.id <> p_account_id
         and a.recovery_email_verified is not true
         and lower(a.recovery_email) = lower(p_email)
      returning a.auth_user_id
    )
    update public.auth_codes c
       set recovery_email = null
     where c.user_id in (
       select l.auth_user_id from liberadas l where l.auth_user_id is not null
     );

    update public.recovery_email_verifications set consumed_at = now() where id = v.id;
    update public.accounts
       set recovery_email = lower(p_email),
           recovery_email_verified = true,
           updated_at = now()
     where id = p_account_id
     returning auth_user_id into v_auth_user_id;
    if v_auth_user_id is not null then
      update public.auth_codes
         set recovery_email = lower(p_email)
       where user_id = v_auth_user_id;
    end if;
  exception
    when unique_violation then
      -- Corrida residual com outro escritor do mesmo e-mail: a
      -- subtransação volta atrás (nada foi liberado/consumido) e a
      -- resposta é a recusa honesta, nunca exceção virando 500.
      return 'email_in_use';
  end;
  return 'verified';
end $$;

revoke all on function public.confirm_recovery_email_verification(uuid, text, text) from public, anon, authenticated;
grant execute on function public.confirm_recovery_email_verification(uuid, text, text) to service_role;

-- Versiona o índice que já existe em produção (drift). Guardado: se o
-- ambiente tiver e-mails duplicados, avisa e segue — a RPC acima já
-- resolve a colisão não verificada na confirmação.
do $$
begin
  create unique index if not exists accounts_recovery_email_unico
    on public.accounts (lower(recovery_email))
    where recovery_email is not null;
exception
  when unique_violation then
    raise notice 'accounts_recovery_email_unico nao criado: ha recovery_email duplicado; limpar duplicados e recriar o indice';
end $$;
