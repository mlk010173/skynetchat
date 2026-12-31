-- Excluir a própria conta (frente excluir-conta, 2026-12-31).
--
-- Auditoria do schema vivo (2026-12-31, projeto rkgwhhtenfozdwzpvxjj):
--   * auth.users: 164 linhas; public.accounts: 19, TODAS com auth_user_id NULL
--     (conta por código e usuário do Auth são identidades separadas hoje;
--     esta RPC apaga os dois lados quando o vínculo existe, e só o lado
--     apresentado quando não existe — nunca inventa vínculo).
--   * FKs ON DELETE CASCADE: 17 para accounts(id), 31 para auth.users(id)
--     (conversations/messages, automations/runs, agent_tasks/steps, ...).
--   * Resíduos SEM FK (dono em texto, ora account.id ora auth uid, conforme
--     o caminho de login — ver lembretes/crm/sandbox): apagados explicitamente
--     abaixo, pelos dois ids.
--   * storage.objects: 0 objetos (3 buckets) — nada a apagar no Storage hoje.
--   * Espelho Firestore (accounts/<id>): tratado na Edge Function
--     conta-excluir ANTES desta RPC (apaga ou aborta sem tocar no banco).
--
-- Segurança: SECURITY DEFINER com search_path vazio, EXECUTE só para
-- service_role. anon/authenticated NÃO chamam: quem chama é a Edge Function
-- conta-excluir, depois de resolver a identidade da sessão (JWT ou
-- x-session) e recusar id no corpo, chamada interna e conta admin.
-- A RPC repete as recusas críticas (admin, par account/auth divergente)
-- para não depender só da função.

create or replace function public.excluir_minha_conta(
  p_account_id uuid,
  p_auth_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conta public.accounts%rowtype;
  v_auth_email text;
  v_auth_confirmado boolean := false;
  v_ids text[] := '{}';
  v_emails text[] := '{}';
  v_residuos jsonb := '{}'::jsonb;
  v_n bigint;
begin
  if p_account_id is null and p_auth_user_id is null then
    raise exception 'excluir_minha_conta: nenhum id informado' using errcode = '22023';
  end if;

  -- Resolve a conta: pelo id apresentado ou pelo vínculo com o Auth.
  if p_account_id is not null then
    select * into v_conta from public.accounts where id = p_account_id for update;
    if not found then
      raise exception 'excluir_minha_conta: conta nao encontrada' using errcode = 'P0002';
    end if;
  elsif p_auth_user_id is not null then
    select * into v_conta from public.accounts where auth_user_id = p_auth_user_id for update;
  end if;

  -- Par divergente = tentativa de apagar conta de outro: recusa.
  if v_conta.id is not null
     and p_auth_user_id is not null
     and v_conta.auth_user_id is not null
     and v_conta.auth_user_id <> p_auth_user_id then
    raise exception 'excluir_minha_conta: conta e usuario divergem' using errcode = '42501';
  end if;

  -- Admin não se autoexclui por aqui (evita travar o projeto sem dono).
  if v_conta.id is not null and (v_conta.role = 'admin' or v_conta.tier = 'admin') then
    raise exception 'excluir_minha_conta: conta admin nao pode ser excluida por aqui'
      using errcode = '42501';
  end if;

  -- Completa o lado que faltava a partir do vínculo gravado.
  if p_auth_user_id is null then
    p_auth_user_id := v_conta.auth_user_id;
  end if;
  if p_account_id is null then
    p_account_id := v_conta.id;
  end if;

  if p_auth_user_id is not null then
    select email, email_confirmed_at is not null
      into v_auth_email, v_auth_confirmado
      from auth.users where id = p_auth_user_id for update;
    if not found and p_account_id is null then
      raise exception 'excluir_minha_conta: usuario nao encontrado' using errcode = 'P0002';
    end if;
  end if;

  if p_account_id is not null then v_ids := v_ids || p_account_id::text; end if;
  if p_auth_user_id is not null then v_ids := v_ids || p_auth_user_id::text; end if;

  -- E-mails só entram como chave de resíduo se VERIFICADOS e não
  -- compartilhados com outra conta/usuário que continua existindo.
  if v_conta.id is not null and v_conta.recovery_email_verified
     and coalesce(v_conta.recovery_email, '') <> '' then
    if not exists (
      select 1 from public.accounts a
      where a.id <> v_conta.id
        and lower(a.recovery_email) = lower(v_conta.recovery_email)
    ) then
      v_emails := v_emails || lower(v_conta.recovery_email);
    end if;
  end if;
  if v_auth_confirmado and coalesce(v_auth_email, '') <> '' then
    if not exists (
      select 1 from auth.users u
      where u.id <> p_auth_user_id and lower(u.email) = lower(v_auth_email)
    ) and not (lower(v_auth_email) = any (v_emails)) then
      v_emails := v_emails || lower(v_auth_email);
    end if;
  end if;

  -- ---- resíduos sem FK (dono em texto: account.id OU auth uid) ----
  delete from public.lembretes where dono = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('lembretes', v_n);

  delete from public.crm_atividades where dono = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('crm_atividades', v_n);
  delete from public.crm_negocios where dono = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('crm_negocios', v_n);
  delete from public.crm_contatos where dono = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('crm_contatos', v_n);

  delete from public.sandbox_arquivos where conta = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('sandbox_arquivos', v_n);
  delete from public.sandbox_historico where conta = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('sandbox_historico', v_n);

  delete from public.acc_pedidos where dono = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('acc_pedidos', v_n);
  delete from public.acc_permissoes where dono = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('acc_permissoes', v_n);

  delete from public.computer_sessions where account_id = any (v_ids);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('computer_sessions', v_n);

  -- ---- resíduos sem FK (account_id uuid) ----
  if p_account_id is not null then
    delete from public.acc_memory where account_id = p_account_id;
    get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('acc_memory', v_n);
    delete from public.acc_uso where account_id = p_account_id;
    get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('acc_uso', v_n);
    delete from public.api_log where account_id = p_account_id;
    get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('api_log', v_n);
  end if;

  -- agent_memory: chave é user_id, account.id, auth uid ou e-mail verificado
  -- (mesmas chaves que a função memorias usa para filtrar o dono).
  delete from public.agent_memory
   where (p_auth_user_id is not null and user_id = p_auth_user_id)
      or email = any (v_ids)
      or lower(email) = any (v_emails);
  get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('agent_memory', v_n);

  -- Fila de e-mail órfã (account_id null) para o e-mail verificado: o corpo
  -- pode conter o código de acesso, então não pode sobrar.
  if array_length(v_emails, 1) is not null then
    delete from public.email_outbox
     where account_id is null and lower(to_email) = any (v_emails);
    get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('email_outbox_orfa', v_n);
  end if;

  -- ---- os dois lados (cascatas cuidam do resto) ----
  if p_account_id is not null then
    delete from public.accounts where id = p_account_id;
    get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('accounts', v_n);
  end if;
  if p_auth_user_id is not null then
    delete from auth.users where id = p_auth_user_id;
    get diagnostics v_n = row_count; v_residuos := v_residuos || jsonb_build_object('auth_users', v_n);
  end if;

  return jsonb_build_object('ok', true, 'residuos', v_residuos);
end;
$$;

revoke all on function public.excluir_minha_conta(uuid, uuid) from public;
revoke all on function public.excluir_minha_conta(uuid, uuid) from anon;
revoke all on function public.excluir_minha_conta(uuid, uuid) from authenticated;
grant execute on function public.excluir_minha_conta(uuid, uuid) to service_role;

comment on function public.excluir_minha_conta(uuid, uuid) is
  'Apaga a conta (accounts + auth.users + residuos sem FK). So service_role; chamada pela Edge Function conta-excluir apos resolver a sessao.';
