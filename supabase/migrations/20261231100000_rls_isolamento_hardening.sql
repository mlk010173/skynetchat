-- ============================================================================
-- SKYNET · RLS / policies / grants de RPC — isolamento entre contas
-- (frente 4/10 backend/banco, auditoria em docs/AUDITORIA-RLS-2026-12-31.md)
-- ----------------------------------------------------------------------------
-- NÃO aplicada automaticamente: revisar e aplicar manualmente, DEPOIS das
-- migrations anteriores (a ordem do nome garante isso no `supabase db push`).
-- Idempotente e guardada: tabela/função/coluna ausente é pulada, então pode
-- rodar num banco onde alguma frente anterior ainda não foi aplicada.
-- Rollback em supabase/rollbacks/20261231100000_rls_isolamento_hardening_down.sql
--
-- O que corrige (detalhe e evidências no doc da auditoria):
--  1. Tabelas só-do-servidor (accounts, acc_sessions, auth_codes, api_keys…)
--     dependiam SÓ da RLS sem política: os grants padrão do Supabase davam
--     acesso total a anon/authenticated se a RLS caísse ou uma política
--     permissiva entrasse. Agora: revoke total do cliente, service_role só.
--  2. Tabelas do cliente tinham grants além do uso real (ex.: TRUNCATE/
--     REFERENCES/TRIGGER, que a RLS não cobre). Agora cada uma recebe só as
--     operações que o frontend/contrato usa; anon não recebe nada.
--  3. Políticas "dono = auth.uid() OU conta_vinculada(account_id)" deixavam
--     gravar linha com user_id de OUTRA pessoa (bastava o account_id ser
--     próprio) e vice-versa — contaminação cruzada (memória, fila,
--     conhecimento, conversas com account_id alheio aparecendo na lista da
--     vítima). Agora os dois donos precisam ser consistentes: nenhum dos
--     dois pode apontar para outra conta.
--  4. Escrita direta do cliente onde só o servidor escreve: agent_memory
--     (campo email plantável na memória alheia), automations_runs (run
--     forjada) e image_jobs (storage_path/estado forjáveis) viram SELECT.
--  5. memoria_resumos aceitava conversa_id de outra conta (PK bloqueava o
--     resumo da vítima); knowledge_chunks aceitava document_id alheio.
--  6. RPCs: buscar_memorias perde o EXECUTE de authenticated (só chamador
--     real é a Edge Function com service_role); reservar_execucao ganha o
--     grant de service_role que faltava; funções de trigger perdem EXECUTE
--     público e ganham search_path fixo (on_new_user é SECURITY DEFINER).
--  7. Bucket skynet-imagens forçado privado; default privileges futuros
--     fail-closed (tabela/função nova nasce sem acesso do cliente).
--
-- service_role continua ignorando RLS (é o desenho): o isolamento dele é
-- cada Edge Function filtrar pelo dono da sessão — auditado no doc.
-- ============================================================================

begin;

-- Classificação das tabelas de manutenção (20270102010000, posterior):
-- 'manutencao_estado' = leitura pública SOMENTE via policy/grant próprios
-- da migration dela (estado do site, sem dado de usuário); escrita só pela
-- RPC 'manutencao_definir' (service_role). 'manutencao_historico' = só
-- servidor (lista 1a; no-op aqui se ainda não existe).
-- ============================================================ 1) grants ====
-- 1a) Só servidor: nenhuma política de cliente, nenhum grant de cliente.
do $$
declare
  t text;
begin
  foreach t in array array[
    'acc_memory', 'acc_pedidos', 'acc_permissoes', 'acc_sessions', 'acc_uso',
    'accounts', 'admin_audit_log', 'anon_requests', 'api_keys', 'api_log',
    'auth_attempts', 'auth_codes', 'chat_execucoes', 'computer_sessions',
    'crm_atividades', 'crm_contatos', 'crm_negocios', 'email_outbox',
    'image_requests', 'lembretes', 'manutencao_historico', 'rate_hits',
    'recovery_email_verifications', 'sandbox_arquivos', 'sandbox_historico'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format(
        'revoke all on table public.%I from public, anon, authenticated', t);
      execute format('grant all on table public.%I to service_role', t);
    end if;
  end loop;
end $$;

-- 1b) Cliente autenticado: só as operações do contrato (frontend direto no
-- PostgREST + leitura do dono). anon: nada, em nenhuma tabela.
do $$
declare
  r record;
begin
  for r in
    select * from (values
      ('conversations',        'select, insert, update, delete'),
      ('messages',             'select'),
      ('automations',          'select, insert, update, delete'),
      ('automations_runs',     'select'),
      ('notifications',        'select, update'),
      ('user_settings',        'select, insert, update'),
      ('agent_memory',         'select'),
      ('memoria_itens',        'select, insert, update, delete'),
      ('memoria_resumos',      'select, insert, update, delete'),
      ('memoria_config',       'select, insert, update, delete'),
      ('memoria_log',          'select, insert'),
      ('uso_modelos',          'select'),
      ('atividades_agente',    'select'),
      ('image_jobs',           'select'),
      ('agent_steps',          'select'),
      ('agent_tool_calls',     'select'),
      ('knowledge_documents',  'select, insert, update, delete'),
      ('knowledge_chunks',     'select, insert, update, delete'),
      ('model_registry',       'select'),
      ('model_health',         'select'),
      ('user_integrations',    'select, delete'),
      ('task_queue',           'select, insert, update, delete'),
      ('agent_tasks',          'select'),
      ('agent_task_steps',     'select'),
      ('tool_executions',      'select'),
      ('agent_activity_events','select')
    ) as v(tabela, ops)
  loop
    if to_regclass('public.' || r.tabela) is not null then
      execute format(
        'alter table public.%I enable row level security', r.tabela);
      execute format(
        'revoke all on table public.%I from public, anon, authenticated',
        r.tabela);
      execute format(
        'grant %s on table public.%I to authenticated', r.ops, r.tabela);
      execute format(
        'grant all on table public.%I to service_role', r.tabela);
    end if;
  end loop;
end $$;

-- 1c) Sequências de public: cliente não mexe (identity não precisa de grant
-- de sequência para o INSERT do dono funcionar).
do $$
declare
  r record;
begin
  for r in
    select c.relname as nome
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'S'
  loop
    execute format(
      'revoke all on sequence public.%I from public, anon, authenticated',
      r.nome);
    execute format('grant all on sequence public.%I to service_role', r.nome);
  end loop;
end $$;

-- 1d) View de resumo: security_invoker (RLS de uso_modelos vale), sem anon.
do $$
begin
  if to_regclass('public.uso_modelos_resumo') is not null then
    execute 'alter view public.uso_modelos_resumo '
         || 'set (security_invoker = true)';
    execute 'revoke all on table public.uso_modelos_resumo '
         || 'from public, anon, authenticated';
    execute 'grant select on table public.uso_modelos_resumo '
         || 'to authenticated, service_role';
  end if;
end $$;

-- =============================================================== 2) RPCs ====
-- Só service_role executa RPC de negócio. Cobre qualquer assinatura/overload
-- existente (pg_proc), igual à 20261231010000. buscar_memorias entra aqui:
-- o único chamador é supabase/functions/memorias (service_role); o EXECUTE
-- de authenticated era superfície desnecessária com p_user arbitrário.
-- reservar_execucao entra e GANHA o grant que a migration dela esqueceu.
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as assinatura
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'acc_consumir_mensagem', 'admin_aplicar_mudanca', 'buscar_memorias',
        'confirm_recovery_email_verification', 'consume_image_quota',
        'excluir_minha_conta', 'image_quota_restante',
        'invalidar_sessoes_conta', 'limpar_agent_activity_events',
        'match_memories', 'rate_bater', 'rate_contar', 'refund_image_quota',
        'reivindicar_rotacao_recuperacao', 'registrar_saude_modelo',
        'reservar_execucao', 'search_conversations',
        -- criadas depois (20261231130000): loop é no-op se ainda não existem;
        -- a migration delas já revoga, aqui fica a classificação
        'apagar_conversa', 'limpar_mensagens_orfas', 'manutencao_definir'
      )
  loop
    execute format(
      'revoke all on function %s from public, anon, authenticated',
      fn.assinatura);
    execute format(
      'grant execute on function %s to service_role', fn.assinatura);
  end loop;
end $$;

-- conta_vinculada é a única RPC do cliente: as políticas a chamam e ela só
-- responde "esta conta é do auth.uid() de quem pergunta" (sem oráculo sobre
-- terceiros). anon fora.
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as assinatura
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'conta_vinculada'
  loop
    execute format(
      'revoke all on function %s from public, anon', fn.assinatura);
    execute format(
      'grant execute on function %s to authenticated, service_role',
      fn.assinatura);
  end loop;
end $$;

-- Funções de trigger não são RPC: sem EXECUTE para o cliente (o trigger
-- continua disparando) e search_path fixo — on_new_user é SECURITY DEFINER
-- com tabelas sem schema, o clássico vetor de search_path hijack.
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as assinatura
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'image_jobs_touch', 'memoria_tocar', 'on_new_user', 'touch_conversation'
      )
  loop
    execute format(
      'revoke all on function %s from public, anon, authenticated',
      fn.assinatura);
    execute format(
      'alter function %s set search_path = public, pg_catalog', fn.assinatura);
  end loop;
end $$;

-- ============================================================ 3) policies ====
-- Expressão de dono consistente p/ tabelas com user_id + account_id:
--   (user_id nulo ou meu) AND (account_id nulo ou da minha conta)
--   AND (user_id meu OU account_id da minha conta)
-- Sem a coluna account_id (migration da missão não aplicada) ou sem
-- conta_vinculada, cai para user_id = auth.uid() (fail-closed).
do $$
declare
  tem_vinculada boolean := exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'conta_vinculada'
  );
  r record;
  dono text;
  extra text;
begin
  for r in
    select * from (values
      -- tabela,              select, insert, update, delete
      ('memoria_itens',       true,   true,   true,   true),
      ('memoria_log',         true,   true,   false,  false),
      ('uso_modelos',         true,   false,  false,  false),
      ('atividades_agente',   true,   false,  false,  false),
      ('agent_steps',         true,   false,  false,  false),
      ('agent_tool_calls',    true,   false,  false,  false),
      ('knowledge_documents', true,   true,   true,   true),
      ('knowledge_chunks',    true,   true,   true,   true),
      ('user_integrations',   true,   false,  false,  true),
      ('task_queue',          true,   true,   true,   true),
      ('agent_activity_events', true, false,  false,  false)
    ) as v(tabela, pode_select, pode_insert, pode_update, pode_delete)
  loop
    if to_regclass('public.' || r.tabela) is null then
      continue;
    end if;

    if tem_vinculada and exists (
      select 1 from pg_attribute a
      where a.attrelid = ('public.' || r.tabela)::regclass
        and a.attname = 'account_id' and not a.attisdropped
    ) then
      dono := format(
        '((%1$I.user_id is null or %1$I.user_id = (select auth.uid())) '
        || 'and (%1$I.account_id is null '
        || '     or public.conta_vinculada(%1$I.account_id)) '
        || 'and ((select auth.uid()) = %1$I.user_id '
        || '     or public.conta_vinculada(%1$I.account_id)))',
        r.tabela);
    else
      dono := format('((select auth.uid()) = %I.user_id)', r.tabela);
    end if;

    -- chunk só entra em documento do próprio dono (document_id alheio não)
    extra := '';
    if r.tabela = 'knowledge_chunks'
       and to_regclass('public.knowledge_documents') is not null then
      if tem_vinculada then
        extra := ' and exists (select 1 from public.knowledge_documents d '
              || 'where d.id = knowledge_chunks.document_id '
              || 'and ((select auth.uid()) = d.user_id '
              || '     or public.conta_vinculada(d.account_id)))';
      else
        extra := ' and exists (select 1 from public.knowledge_documents d '
              || 'where d.id = knowledge_chunks.document_id '
              || 'and d.user_id = (select auth.uid()))';
      end if;
    end if;

    if r.pode_select then
      execute format('drop policy if exists %I on public.%I',
                     r.tabela || '_select_own', r.tabela);
      -- nomes legados de select dessas tabelas
      execute format('drop policy if exists %I on public.%I',
                     r.tabela || ' leitura propria', r.tabela);
      -- nome legado divergente da 20261115010000/20261228010000
      if r.tabela = 'atividades_agente' then
        execute 'drop policy if exists "atividades leitura propria" '
             || 'on public.atividades_agente';
      end if;
      execute format(
        'create policy %I on public.%I for select to authenticated using (%s)',
        r.tabela || '_select_own', r.tabela, dono);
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
          || 'with check (%s%s)',
          r.tabela || '_insert_own', r.tabela, dono, extra);
      end if;
    end if;
    if r.pode_update then
      execute format('drop policy if exists %I on public.%I',
                     r.tabela || '_update_own', r.tabela);
      execute format('drop policy if exists %I on public.%I',
                     r.tabela || '_all_own', r.tabela);
      if r.tabela = 'task_queue' then
        execute format(
          'create policy %I on public.%I for update to authenticated '
          || 'using (estado = ''pendente'' and %s) '
          || 'with check (estado in (''pendente'', ''cancelada'') and %s)',
          r.tabela || '_update_own', r.tabela, dono, dono);
      else
        execute format(
          'create policy %I on public.%I for update to authenticated '
          || 'using (%s) with check (%s%s)',
          r.tabela || '_update_own', r.tabela, dono, dono, extra);
      end if;
    end if;
    if r.pode_delete then
      execute format('drop policy if exists %I on public.%I',
                     r.tabela || '_delete_own', r.tabela);
      execute format('drop policy if exists %I on public.%I',
                     r.tabela || '_all_own', r.tabela);
      execute format(
        'create policy %I on public.%I for delete to authenticated using (%s)',
        r.tabela || '_delete_own', r.tabela, dono);
    end if;
  end loop;
end $$;

-- Conversas/mensagens: account_id não pode apontar para conta alheia
-- (a Edge Function lista por account_id na sessão por código: conversa
-- plantada aparecia na lista da vítima). Leitura aceita conta vinculada;
-- escrita exige user_id próprio + account_id consistente.
do $$
declare
  tem_vinculada boolean := exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'conta_vinculada'
  );
  tem_account boolean := false;
  leitura text;
  escrita text;
begin
  if to_regclass('public.conversations') is not null then
    tem_account := exists (
      select 1 from pg_attribute a
      where a.attrelid = 'public.conversations'::regclass
        and a.attname = 'account_id' and not a.attisdropped
    );
    if tem_vinculada and tem_account then
      leitura := '((select auth.uid()) = conversations.user_id '
              || 'or public.conta_vinculada(conversations.account_id))';
      escrita := '((select auth.uid()) = conversations.user_id '
              || 'and (conversations.account_id is null '
              || '     or public.conta_vinculada(conversations.account_id)))';
    else
      leitura := '((select auth.uid()) = conversations.user_id)';
      escrita := leitura;
    end if;
    execute 'drop policy if exists "dono gerencia conversas" '
         || 'on public.conversations';
    execute 'drop policy if exists dono_conversas_select '
         || 'on public.conversations';
    execute 'drop policy if exists dono_conversas_insert '
         || 'on public.conversations';
    execute 'drop policy if exists dono_conversas_update '
         || 'on public.conversations';
    execute 'drop policy if exists dono_conversas_delete '
         || 'on public.conversations';
    execute format(
      'create policy dono_conversas_select on public.conversations '
      || 'for select to authenticated using (%s)', leitura);
    execute format(
      'create policy dono_conversas_insert on public.conversations '
      || 'for insert to authenticated with check (%s)', escrita);
    execute format(
      'create policy dono_conversas_update on public.conversations '
      || 'for update to authenticated using (%s) with check (%s)',
      leitura, escrita);
    execute format(
      'create policy dono_conversas_delete on public.conversations '
      || 'for delete to authenticated using (%s)', leitura);
  end if;

  if to_regclass('public.messages') is not null then
    if tem_vinculada and tem_account then
      leitura := 'exists (select 1 from public.conversations c '
              || 'where c.id = messages.conversation_id '
              || 'and ((select auth.uid()) = c.user_id '
              || '     or public.conta_vinculada(c.account_id)))';
    else
      leitura := 'exists (select 1 from public.conversations c '
              || 'where c.id = messages.conversation_id '
              || 'and c.user_id = (select auth.uid()))';
    end if;
    execute 'drop policy if exists "dono le mensagens" on public.messages';
    execute format(
      'create policy "dono le mensagens" on public.messages '
      || 'for select to authenticated using (%s)', leitura);
  end if;
end $$;

-- Políticas de dono único (recriadas p/ garantir existência e forma) e os
-- três rebaixamentos de escrita do cliente (agent_memory, automations_runs,
-- image_jobs: SELECT apenas; escrita é do servidor).
do $$
begin
  if to_regclass('public.automations') is not null then
    execute 'drop policy if exists "dono gerencia automations" '
         || 'on public.automations';
    execute 'create policy "dono gerencia automations" '
         || 'on public.automations for all to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.automations_runs') is not null then
    execute 'drop policy if exists "dono gerencia automations_runs" '
         || 'on public.automations_runs';
    execute 'drop policy if exists "dono le automations_runs" '
         || 'on public.automations_runs';
    execute 'create policy "dono le automations_runs" '
         || 'on public.automations_runs for select to authenticated '
         || 'using (exists (select 1 from public.automations a '
         || 'where a.id = automations_runs.automation_id '
         || 'and a.user_id = (select auth.uid())))';
  end if;

  if to_regclass('public.agent_memory') is not null then
    execute 'drop policy if exists agent_memory_owner on public.agent_memory';
    execute 'drop policy if exists agent_memory_select_own '
         || 'on public.agent_memory';
    execute 'create policy agent_memory_select_own on public.agent_memory '
         || 'for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.image_jobs') is not null then
    execute 'drop policy if exists image_jobs_insercao_dono '
         || 'on public.image_jobs';
    execute 'drop policy if exists image_jobs_atualizacao_dono '
         || 'on public.image_jobs';
    execute 'drop policy if exists image_jobs_leitura_dono '
         || 'on public.image_jobs';
    execute 'create policy image_jobs_leitura_dono on public.image_jobs '
         || 'for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.notifications') is not null then
    execute 'drop policy if exists notifications_select_own '
         || 'on public.notifications';
    execute 'drop policy if exists notifications_update_own '
         || 'on public.notifications';
    execute 'create policy notifications_select_own on public.notifications '
         || 'for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
    execute 'create policy notifications_update_own on public.notifications '
         || 'for update to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.user_settings') is not null then
    execute 'drop policy if exists user_settings_select_own '
         || 'on public.user_settings';
    execute 'drop policy if exists user_settings_upsert_own '
         || 'on public.user_settings';
    execute 'drop policy if exists user_settings_update_own '
         || 'on public.user_settings';
    execute 'create policy user_settings_select_own on public.user_settings '
         || 'for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
    execute 'create policy user_settings_upsert_own on public.user_settings '
         || 'for insert to authenticated '
         || 'with check ((select auth.uid()) = user_id)';
    execute 'create policy user_settings_update_own on public.user_settings '
         || 'for update to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.memoria_config') is not null then
    execute 'drop policy if exists memoria_config_select_own '
         || 'on public.memoria_config';
    execute 'drop policy if exists memoria_config_insert_own '
         || 'on public.memoria_config';
    execute 'drop policy if exists memoria_config_update_own '
         || 'on public.memoria_config';
    execute 'drop policy if exists memoria_config_delete_own '
         || 'on public.memoria_config';
    execute 'create policy memoria_config_select_own '
         || 'on public.memoria_config for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
    execute 'create policy memoria_config_insert_own '
         || 'on public.memoria_config for insert to authenticated '
         || 'with check ((select auth.uid()) = user_id)';
    execute 'create policy memoria_config_update_own '
         || 'on public.memoria_config for update to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id)';
    execute 'create policy memoria_config_delete_own '
         || 'on public.memoria_config for delete to authenticated '
         || 'using ((select auth.uid()) = user_id)';
  end if;

  -- Resumo só da própria conversa (conversa_id é PK: plantar na conversa
  -- alheia bloqueava/envenenava o resumo da vítima).
  if to_regclass('public.memoria_resumos') is not null then
    execute 'drop policy if exists memoria_resumos_select_own '
         || 'on public.memoria_resumos';
    execute 'drop policy if exists memoria_resumos_insert_own '
         || 'on public.memoria_resumos';
    execute 'drop policy if exists memoria_resumos_update_own '
         || 'on public.memoria_resumos';
    execute 'drop policy if exists memoria_resumos_delete_own '
         || 'on public.memoria_resumos';
    execute 'create policy memoria_resumos_select_own '
         || 'on public.memoria_resumos for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
    execute 'create policy memoria_resumos_insert_own '
         || 'on public.memoria_resumos for insert to authenticated '
         || 'with check ((select auth.uid()) = user_id and exists '
         || '(select 1 from public.conversations c '
         || 'where c.id = memoria_resumos.conversa_id '
         || 'and c.user_id = (select auth.uid())))';
    execute 'create policy memoria_resumos_update_own '
         || 'on public.memoria_resumos for update to authenticated '
         || 'using ((select auth.uid()) = user_id) '
         || 'with check ((select auth.uid()) = user_id and exists '
         || '(select 1 from public.conversations c '
         || 'where c.id = memoria_resumos.conversa_id '
         || 'and c.user_id = (select auth.uid())))';
    execute 'create policy memoria_resumos_delete_own '
         || 'on public.memoria_resumos for delete to authenticated '
         || 'using ((select auth.uid()) = user_id)';
  end if;

  if to_regclass('public.agent_tasks') is not null then
    execute 'drop policy if exists "agent_tasks leitura propria" '
         || 'on public.agent_tasks';
    execute 'create policy "agent_tasks leitura propria" '
         || 'on public.agent_tasks for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
  end if;
  if to_regclass('public.agent_task_steps') is not null then
    execute 'drop policy if exists "agent_task_steps leitura propria" '
         || 'on public.agent_task_steps';
    execute 'create policy "agent_task_steps leitura propria" '
         || 'on public.agent_task_steps for select to authenticated '
         || 'using (exists (select 1 from public.agent_tasks t '
         || 'where t.id = agent_task_steps.task_id '
         || 'and t.user_id = (select auth.uid())))';
  end if;
  if to_regclass('public.tool_executions') is not null then
    execute 'drop policy if exists "tool_executions leitura propria" '
         || 'on public.tool_executions';
    execute 'create policy "tool_executions leitura propria" '
         || 'on public.tool_executions for select to authenticated '
         || 'using ((select auth.uid()) = user_id)';
  end if;

  -- Catálogos legíveis por logado (sem escrita do cliente). model_health
  -- expõe last_error truncado (180 chars do provedor) a logado: resíduo
  -- baixo registrado no doc; escrita continua só do servidor.
  if to_regclass('public.model_health') is not null then
    execute 'drop policy if exists "model_health leitura" '
         || 'on public.model_health';
    execute 'create policy "model_health leitura" on public.model_health '
         || 'for select to authenticated using (true)';
  end if;
  if to_regclass('public.model_registry') is not null then
    execute 'drop policy if exists model_registry_select '
         || 'on public.model_registry';
    execute 'create policy model_registry_select on public.model_registry '
         || 'for select to authenticated using (true)';
  end if;
end $$;

-- ============================================================== 4) storage =
-- Bucket de imagens é privado por desenho (URL assinada + policy por
-- prefixo {auth.uid()}/ da 20261115020000): se alguém o tornou público no
-- painel, volta a privado. Outros buckets: conferir com a query do doc.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    execute 'update storage.buckets set public = false '
         || 'where id = ''skynet-imagens'' and public';
  end if;
end $$;

-- ================================================= 5) futuro fail-closed ==
-- Objeto novo criado pela role das migrations em public nasce SEM acesso de
-- anon/authenticated: quem criar tabela/RPC de cliente concede explicitamente
-- na própria migration (como esta faz). Vale para a role que roda isto.
alter default privileges in schema public
  revoke all on tables from anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from anon, authenticated;
alter default privileges in schema public
  revoke execute on functions from public, anon, authenticated;

commit;
