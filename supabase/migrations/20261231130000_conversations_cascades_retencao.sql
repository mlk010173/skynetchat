-- ============================================================================
-- SKYNET · Conversations/messages: cascatas, payload, updated_at e retenção
-- de órfãs (frente backend/banco 5/10, 2026-12-31)
-- ----------------------------------------------------------------------------
-- Achados que esta migration fecha (sem apagar histórico de usuário):
--  1. O baseline versionado (20261108210000, dump de produção) NÃO tem FK
--     messages.conversation_id → conversations nem conversations.account_id/
--     user_id → accounts/auth.users. A auditoria da frente excluir-conta
--     (20261231040000) diz que produção TEM cascatas — mas um ambiente
--     reconstruído do repo apagaria a conversa e deixaria mensagens órfãs
--     (conteúdo + embedding + payload) para sempre, inalcançáveis pela RLS.
--     Aqui as FKs entram de forma guardada (só se ainda não existir FK na
--     coluna) e NOT VALID quando há órfãs: a cascata passa a valer p/ os
--     próximos deletes sem a migration falhar nem apagar nada na hora.
--  2. messages.payload sem teto: check NOT VALID (objeto, ≤ 64 KiB) barra
--     escrita nova gigante; o código já limita a 32 KiB na gravação/leitura
--     (_shared/mensagens.ts). Linhas legadas não são tocadas.
--  3. conversations.updated_at nunca era atualizado por mensagem nova (o
--     trigger touch_conversation só existia em supabase/schema.sql, fora das
--     migrations): a lista ordenava por criação, não por atividade.
--  4. DELETE de conversa dependia só da cascata: RPC apagar_conversa faz o
--     delete transacional (mensagens, resumo de memória da conversa) e
--     desvincula referências de auditoria (acc_pedidos/chat_execucoes viram
--     conversa_id NULL, registro preservado). agent_activity_events fica
--     até a retenção de 30 dias — decisão documentada em 20261230010000.
--  5. Retenção: NÃO há expiração de histórico do usuário (sem política de
--     produto p/ isso, apagar conversa antiga seria perda de dados). O cron
--     só limpa mensagens ÓRFÃS (conversa inexistente) com mais de 7 dias —
--     inalcançáveis, mas com conteúdo/embedding — em lotes de 1000.
--
-- ADITIVA, IDEMPOTENTE e REVERSÍVEL (rollback em supabase/rollbacks/).
-- NÃO aplicada em produção por esta frente: aplicar depois de
-- 20261231030000 (payload) — a coluna também é criada aqui se faltar.
-- Se pg_cron não existir, emite NOTICE e a limpeza de órfãs segue manual
-- via select public.limpar_mensagens_orfas();
-- ============================================================================

-- ---- 1) payload: coluna (se a 20261231030000 não rodou) + teto ------------
alter table public.messages
  add column if not exists payload jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.messages'::regclass
       and conname = 'messages_payload_objeto_teto'
  ) then
    alter table public.messages
      add constraint messages_payload_objeto_teto
      check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) <= 65536)
      not valid;
  end if;
  -- Valida só se o legado já estiver limpo; senão fica NOT VALID (vale p/
  -- escrita nova) e o NOTICE diz o que falta — sem falhar a migration.
  begin
    alter table public.messages validate constraint messages_payload_objeto_teto;
  exception when check_violation then
    raise notice 'messages.payload tem linhas legadas fora do teto/objeto: constraint segue NOT VALID; limpar e rodar VALIDATE CONSTRAINT depois';
  end;
end $$;

-- ---- 2) FKs de cascata guardadas ------------------------------------------
-- Só cria se NÃO houver nenhuma FK na coluna (produção já tem: vira no-op).
-- NOT VALID + tentativa de VALIDATE: órfã pré-existente não trava a
-- migration nem é apagada aqui (quem apaga é o cron de órfãs, com graça).
do $$
declare
  fk record;
begin
  for fk in
    select * from (values
      ('public.messages',      'conversation_id', 'public.conversations', 'messages_conversation_id_fkey'),
      ('public.conversations', 'account_id',      'public.accounts',      'conversations_account_id_fkey'),
      ('public.conversations', 'user_id',         'auth.users',           'conversations_user_id_fkey')
    ) as t(tabela, coluna, alvo, nome)
  loop
    if to_regclass(fk.tabela) is null or to_regclass(fk.alvo) is null then
      raise notice 'FK % pulada: tabela/alvo ausente (% -> %)', fk.nome, fk.tabela, fk.alvo;
      continue;
    end if;
    if exists (
      select 1
        from pg_constraint c
        join pg_attribute a
          on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
       where c.conrelid = fk.tabela::regclass
         and c.contype = 'f'
         and a.attname = fk.coluna
    ) then
      continue; -- já existe FK nesta coluna (produção): não duplicar
    end if;
    execute format(
      'alter table %s add constraint %I foreign key (%I) references %s (id) on delete cascade not valid',
      fk.tabela, fk.nome, fk.coluna, fk.alvo
    );
    begin
      execute format('alter table %s validate constraint %I', fk.tabela, fk.nome);
    exception when foreign_key_violation then
      raise notice 'FK % criada NOT VALID: ha orfas pre-existentes; cascata vale p/ deletes novos, validar apos limpar_mensagens_orfas()', fk.nome;
    end;
  end loop;
end $$;

-- ---- 3) updated_at acompanha a última mensagem -----------------------------
create or replace function public.touch_conversation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.conversations
     set updated_at = greatest(updated_at, new.created_at)
   where id = new.conversation_id;
  return new;
end;
$$;

drop trigger if exists trg_touch_conversation on public.messages;
create trigger trg_touch_conversation
  after insert on public.messages
  for each row execute function public.touch_conversation();

-- ---- 4) apagar_conversa: delete transacional com dono conferido -----------
create or replace function public.apagar_conversa(
  p_id uuid,
  p_account_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n bigint;
  v_apagadas jsonb := '{}'::jsonb;
begin
  if p_id is null or (p_account_id is null and p_user_id is null) then
    raise exception 'apagar_conversa: id e dono sao obrigatorios' using errcode = '22023';
  end if;

  -- Trava a linha do dono: conversa de outro (ou inexistente) = ok:false,
  -- sem revelar qual dos dois. A Edge Function já conferiu; repetir aqui
  -- faz a RPC ser segura sozinha (só service_role executa, ver grants).
  perform 1 from public.conversations
   where id = p_id
     and ((p_account_id is not null and account_id = p_account_id)
       or (p_user_id is not null and user_id = p_user_id))
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'motivo', 'nao-encontrada');
  end if;

  -- Resumo de memória da conversa (FK cascade na migration dela; explícito
  -- aqui p/ funcionar mesmo sem a FK). Tabela opcional: guardada.
  if to_regclass('public.memoria_resumos') is not null then
    delete from public.memoria_resumos where conversa_id = p_id;
    get diagnostics v_n = row_count;
    v_apagadas := v_apagadas || jsonb_build_object('memoria_resumos', v_n);
  end if;

  -- Referências de auditoria sem FK: desvincula, não apaga o registro.
  if to_regclass('public.acc_pedidos') is not null then
    update public.acc_pedidos set conversa_id = null where conversa_id = p_id;
    get diagnostics v_n = row_count;
    v_apagadas := v_apagadas || jsonb_build_object('acc_pedidos_desvinculados', v_n);
  end if;
  if to_regclass('public.chat_execucoes') is not null then
    update public.chat_execucoes set conversa_id = null where conversa_id = p_id;
    get diagnostics v_n = row_count;
    v_apagadas := v_apagadas || jsonb_build_object('chat_execucoes_desvinculadas', v_n);
  end if;

  delete from public.messages where conversation_id = p_id;
  get diagnostics v_n = row_count;
  v_apagadas := v_apagadas || jsonb_build_object('messages', v_n);

  delete from public.conversations where id = p_id;
  get diagnostics v_n = row_count;
  v_apagadas := v_apagadas || jsonb_build_object('conversations', v_n);

  return jsonb_build_object('ok', true, 'apagadas', v_apagadas);
end;
$$;

revoke all on function public.apagar_conversa(uuid, uuid, uuid) from public;
revoke all on function public.apagar_conversa(uuid, uuid, uuid) from anon;
revoke all on function public.apagar_conversa(uuid, uuid, uuid) from authenticated;
grant execute on function public.apagar_conversa(uuid, uuid, uuid) to service_role;

comment on function public.apagar_conversa(uuid, uuid, uuid) is
  'Apaga UMA conversa do dono (mensagens + resumo de memoria; auditoria desvinculada). So service_role; chamada pela Edge Function conversations apos resolver a sessao.';

-- ---- 5) retenção de órfãs + cron -------------------------------------------
create or replace function public.limpar_mensagens_orfas(
  dias integer default 7,
  lote integer default 1000
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  apagadas bigint;
begin
  -- Só órfã de verdade (conversa não existe) e fora da janela de graça:
  -- mensagem de conversa viva NUNCA entra aqui, tenha a idade que tiver.
  delete from public.messages m
   where m.id in (
     select m2.id
       from public.messages m2
      where m2.created_at < now() - make_interval(days => greatest(coalesce(dias, 7), 1))
        and not exists (
          select 1 from public.conversations c where c.id = m2.conversation_id
        )
      limit greatest(coalesce(lote, 1000), 1)
   );
  get diagnostics apagadas = row_count;
  return apagadas;
end;
$$;

revoke all on function public.limpar_mensagens_orfas(integer, integer) from public;
revoke all on function public.limpar_mensagens_orfas(integer, integer) from anon;
revoke all on function public.limpar_mensagens_orfas(integer, integer) from authenticated;
grant execute on function public.limpar_mensagens_orfas(integer, integer) to service_role;

comment on function public.limpar_mensagens_orfas(integer, integer) is
  'Retencao: apaga mensagens orfas (conversa inexistente) mais velhas que `dias`, em lote. Historico de conversa viva nunca e apagado por idade.';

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
      -- Diário às 03:41 UTC (depois da retenção de activity, 03:23).
      perform cron.schedule(
        'limpar-mensagens-orfas',
        '41 3 * * *',
        'select public.limpar_mensagens_orfas(7, 1000)'
      );
    exception when undefined_table or undefined_function then
      raise notice 'pg_cron indisponivel (schema cron ausente): limpeza de mensagens orfas segue manual via limpar_mensagens_orfas()';
    end;
  else
    raise notice 'extensao pg_cron ausente: limpeza de mensagens orfas segue manual via limpar_mensagens_orfas(); habilite pg_cron e rode esta migration de novo para agendar';
  end if;
end $$;
