-- Rollback MANUAL da 20261231100000_rls_isolamento_hardening.sql.
-- Restaura o estado anterior aproximado (grants padrão amplos do Supabase e
-- políticas "OU" originais). Só usar se o hardening quebrar um cliente real:
-- isto REABRE os vetores descritos em docs/AUDITORIA-RLS-2026-12-31.md.
-- Não roda sozinho (fora de migrations/). Idempotente/guardado como a ida.

begin;

-- Grants: volta o padrão amplo (anon/authenticated com tudo; RLS decide).
do $$
declare
  t text;
begin
  foreach t in array array[
    'acc_memory', 'acc_pedidos', 'acc_permissoes', 'acc_sessions', 'acc_uso',
    'accounts', 'admin_audit_log', 'agent_activity_events', 'agent_memory',
    'agent_steps', 'agent_tasks', 'agent_task_steps', 'agent_tool_calls',
    'anon_requests', 'api_keys', 'api_log', 'atividades_agente',
    'auth_attempts', 'auth_codes', 'automations', 'automations_runs',
    'chat_execucoes', 'computer_sessions', 'conversations',
    'crm_atividades', 'crm_contatos', 'crm_negocios', 'email_outbox',
    'image_jobs', 'image_requests', 'knowledge_chunks',
    'knowledge_documents', 'lembretes', 'memoria_config', 'memoria_itens',
    'memoria_log', 'memoria_resumos', 'messages', 'model_health',
    'model_registry', 'notifications', 'rate_hits',
    'recovery_email_verifications', 'sandbox_arquivos', 'sandbox_historico',
    'task_queue', 'tool_executions', 'user_integrations', 'user_settings',
    'uso_modelos'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format(
        'grant all on table public.%I to anon, authenticated, service_role', t);
    end if;
  end loop;
end $$;

-- RPCs: buscar_memorias volta a authenticated; as demais já eram
-- service_role-only antes (reservar_execucao mantém o grant corrigido).
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as assinatura
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'buscar_memorias'
  loop
    execute format(
      'grant execute on function %s to authenticated, service_role',
      fn.assinatura);
  end loop;
end $$;

-- Políticas: restaura as formas originais das principais.
do $$
declare
  tem_vinculada boolean := exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'conta_vinculada'
  );
  dono text;
  r record;
begin
  if tem_vinculada then
    for r in
      select * from (values
        ('memoria_itens', true, true, true, true),
        ('memoria_log', true, true, false, false),
        ('knowledge_documents', true, true, true, true),
        ('knowledge_chunks', true, true, true, true),
        ('task_queue', true, true, true, true)
      ) as v(tabela, pode_select, pode_insert, pode_update, pode_delete)
    loop
      if to_regclass('public.' || r.tabela) is null then
        continue;
      end if;
      dono := format(
        '((select auth.uid()) = %1$I.user_id '
        || 'or public.conta_vinculada(%1$I.account_id))', r.tabela);
      if r.pode_select then
        execute format('drop policy if exists %I on public.%I',
                       r.tabela || '_select_own', r.tabela);
        execute format(
          'create policy %I on public.%I for select to authenticated '
          || 'using (%s)', r.tabela || '_select_own', r.tabela, dono);
      end if;
      if r.pode_insert then
        execute format('drop policy if exists %I on public.%I',
                       r.tabela || '_insert_own', r.tabela);
        if r.tabela = 'task_queue' then
          execute format(
            'create policy %I on public.%I for insert to authenticated '
            || 'with check (estado = ''pendente'' and %s)',
            r.tabela || '_insert_own', r.tabela, dono);
        else
          execute format(
            'create policy %I on public.%I for insert to authenticated '
            || 'with check (%s)', r.tabela || '_insert_own', r.tabela, dono);
        end if;
      end if;
      if r.pode_update then
        execute format('drop policy if exists %I on public.%I',
                       r.tabela || '_update_own', r.tabela);
        if r.tabela = 'task_queue' then
          execute format(
            'create policy %I on public.%I for update to authenticated '
            || 'using (estado = ''pendente'' and %s) '
            || 'with check (estado in (''pendente'', ''cancelada'') and %s)',
            r.tabela || '_update_own', r.tabela, dono, dono);
        else
          execute format(
            'create policy %I on public.%I for update to authenticated '
            || 'using (%s) with check (%s)',
            r.tabela || '_update_own', r.tabela, dono, dono);
        end if;
      end if;
      if r.pode_delete then
        execute format('drop policy if exists %I on public.%I',
                       r.tabela || '_delete_own', r.tabela);
        execute format(
          'create policy %I on public.%I for delete to authenticated '
          || 'using (%s)', r.tabela || '_delete_own', r.tabela, dono);
      end if;
    end loop;
  end if;

  if to_regclass('public.conversations') is not null then
    execute 'drop policy if exists dono_conversas_select '
         || 'on public.conversations';
    execute 'drop policy if exists dono_conversas_insert '
         || 'on public.conversations';
    execute 'drop policy if exists dono_conversas_update '
         || 'on public.conversations';
    execute 'drop policy if exists dono_conversas_delete '
         || 'on public.conversations';
    execute 'drop policy if exists "dono gerencia conversas" '
         || 'on public.conversations';
    execute 'create policy "dono gerencia conversas" '
         || 'on public.conversations for all to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.agent_memory') is not null then
    execute 'drop policy if exists agent_memory_select_own '
         || 'on public.agent_memory';
    execute 'drop policy if exists agent_memory_owner on public.agent_memory';
    execute 'create policy agent_memory_owner on public.agent_memory '
         || 'for all to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.automations_runs') is not null then
    execute 'drop policy if exists "dono le automations_runs" '
         || 'on public.automations_runs';
    execute 'drop policy if exists "dono gerencia automations_runs" '
         || 'on public.automations_runs';
    execute 'create policy "dono gerencia automations_runs" '
         || 'on public.automations_runs for all to authenticated '
         || 'using (exists (select 1 from public.automations a '
         || 'where a.id = automations_runs.automation_id '
         || 'and a.user_id = (select auth.uid()))) '
         || 'with check (exists (select 1 from public.automations a '
         || 'where a.id = automations_runs.automation_id '
         || 'and a.user_id = (select auth.uid())))';
  end if;

  if to_regclass('public.image_jobs') is not null then
    execute 'drop policy if exists image_jobs_insercao_dono '
         || 'on public.image_jobs';
    execute 'drop policy if exists image_jobs_atualizacao_dono '
         || 'on public.image_jobs';
    execute 'create policy image_jobs_insercao_dono on public.image_jobs '
         || 'for insert to authenticated '
         || 'with check ((select auth.uid()) = user_id)';
    execute 'create policy image_jobs_atualizacao_dono on public.image_jobs '
         || 'for update to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id)';
  end if;
end $$;

-- Default privileges: volta a conceder ao cliente em objetos futuros.
alter default privileges in schema public
  grant all on tables to anon, authenticated;
alter default privileges in schema public
  grant all on sequences to anon, authenticated;
alter default privileges in schema public
  grant execute on functions to public, anon, authenticated;

commit;
