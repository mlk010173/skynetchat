# Auditoria RLS / policies / RPC / service_role — 2026-12-31 (frente 4/10)

Escopo: `supabase/migrations/*`, `supabase/schema.sql`, uso direto do
PostgREST pelo frontend, chamadores de RPC e exposição de `service_role`
(frontend, `site/`, `.env.production`, Edge Functions, `server/`).
**Nada foi aplicado em produção.** Correção preparada em branch:
`supabase/migrations/20261231100000_rls_isolamento_hardening.sql`
(+ rollback em `supabase/rollbacks/…_down.sql`, testes em
`tests/rls-isolamento.test.mjs`).

## Resumo

O desenho geral estava certo (RLS ligada em tudo, dono nas políticas,
RPCs sensíveis revogadas, `service_role` fora do bundle), mas havia
vetores reais de **contaminação cruzada entre contas** e uma dependência
frágil: tabelas sensíveis protegidas *só* pela ausência de política,
com os grants padrão amplos do Supabase por baixo.

## Achados e correção

### 1. Alto — dono duplo com `OR` permitia plantar linha na conta alheia
Políticas do padrão `auth.uid() = user_id OR conta_vinculada(account_id)`
(ex.: `20261228010000_missao_memoria_obs.sql:150-184,390-475`,
`20261230010000_agent_activity_events.sql:88-92`) aceitam INSERT/UPDATE
com **um** dos donos próprio e o outro de outra pessoa:
`user_id = vítima, account_id = minha` passa no WITH CHECK e a linha
passa a ser lida pela vítima (memória envenenada, tarefa na fila,
documento/chunk de conhecimento). O inverso também.
Mesmo problema em `conversations`: a política só olhava `user_id`
(`20261108210000_baseline_schema.sql:390`), então dava para gravar
`account_id` de outra conta — e a Edge Function lista por `account_id`
na sessão por código (`supabase/functions/conversations/index.ts`,
`dono()`), ou seja, conversa plantada aparecia na lista da vítima.
**Correção:** dono consistente — `(user_id nulo ou meu) AND
(account_id nulo ou da minha conta) AND (pelo menos um meu)`; em
conversas, escrita exige `user_id` próprio + `account_id` consistente
(leitura continua aceitando conta vinculada).

### 2. Alto — tabelas sensíveis só com RLS-sem-política e grant padrão
`accounts` (code_enc), `acc_sessions` (token de sessão), `auth_codes`,
`api_keys`, `recovery_email_verifications`, `email_outbox`, `crm_*`,
`sandbox_*`, `acc_*`, `lembretes`, `rate_hits`, `anon_requests` etc.
tinham RLS ligada sem política (nega tudo hoje), mas **nenhum revoke**:
pelos default privileges do Supabase, `anon`/`authenticated` mantêm
grants amplos (incl. TRUNCATE/REFERENCES/TRIGGER, que a RLS não cobre).
Se a RLS fosse desligada ou uma política permissiva entrasse por engano,
era acesso total com a anon key pública.
**Correção:** revoke total de `public/anon/authenticated` nas 24 tabelas
só-do-servidor; nas 26 do cliente, grant só das operações do contrato
(anon: nada em nenhuma); sequências idem; default privileges futuros
fail-closed (objeto novo nasce sem acesso do cliente).

### 3. Médio — escrita direta do cliente onde só o servidor escreve
- `agent_memory` era `FOR ALL` do dono (`baseline:383`): dava para
  inserir com `email` = id/e-mail de outra pessoa; a função `memorias`
  filtra também por `email`, então a memória plantada aparecia para a
  vítima. Vira **SELECT** (escrita é das Edge Functions).
- `automations_runs` era `FOR ALL` via automação própria
  (`baseline:385`): run forjada (e o índice único de "executando" virava
  trava). Frontend só lê → **SELECT**.
- `image_jobs` aceitava INSERT/UPDATE do dono
  (`20261115020000_imagens_jobs.sql:122,131-139`): `estado` e
  `storage_path` forjáveis. Nenhum chamador no repo grava direto →
  **SELECT**.
- `memoria_resumos.conversa_id` é PK e a política não conferia a
  conversa: plantar resumo na conversa alheia bloqueava/envenenava o
  resumo da vítima. WITH CHECK agora exige conversa própria.
- `knowledge_chunks.document_id` idem: chunk só em documento próprio.

### 4. Médio — grants de RPC
- `buscar_memorias` tinha EXECUTE para `authenticated`
  (`20261115000000…:357`, `20261228010000…:557`). A função se protege
  (`security invoker` + `auth.uid()` no WHERE), mas o único chamador
  real é `supabase/functions/memorias` com service_role: superfície
  desnecessária com `p_user` arbitrário. Revogado de
  `public/anon/authenticated`, como já feito para
  `match_memories`/`search_conversations` na `20261231010000` (o
  hardening reafirma as três, cobrindo qualquer overload via `pg_proc`).
- `reservar_execucao` foi revogada de todos **sem** grant para
  service_role (`20261115010000_uso_e_execucoes.sql:37`): nem o servidor
  executava. Grant corrigido.
- `conta_vinculada(uuid)` continua executável por `authenticated`
  (as políticas precisam) e é segura: só responde se a conta é do
  `auth.uid()` de quem pergunta — sem oráculo sobre terceiros.
- Funções de trigger (`on_new_user`, `touch_conversation`,
  `memoria_tocar`, `image_jobs_touch`) perdem EXECUTE do cliente e
  ganham `search_path = public, pg_catalog` — `on_new_user` é
  SECURITY DEFINER com tabelas sem schema (`supabase/schema.sql:149-160`),
  o vetor clássico de search_path hijack.
- Todas as demais RPCs de negócio já estavam service_role-only e
  conferem: `rate_*`, `acc_consumir_mensagem`, `consume/refund/
  image_quota_restante`, `limpar_agent_activity_events`,
  `excluir_minha_conta`, `confirm_recovery_email_verification`,
  `reivindicar_rotacao_recuperacao`, `admin_aplicar_mudanca`,
  `invalidar_sessoes_conta`. Chamadores no repo: só Edge Functions com
  cliente service_role (conferido por grep de `.rpc(`).

### 5. service_role — exposição
- **Frontend/bundle limpos:** nenhum JWT com `role=service_role` em
  `frontend/src`, `site/` ou `frontend/.env.production` (só `anon`,
  público por desenho); `scripts/verificar-bundle.mjs site` aprova.
  Teste novo trava isso em CI.
- `service_role` só aparece via variável de ambiente em
  `supabase/functions/*` e `server/agent.mjs`. Identidade interna exige
  a chave exata (`_shared/identidade.ts:80-104`); funções auditadas por
  amostragem (`memorias`, `sandbox`, `conversations`, `crm`,
  `lembretes`) filtram pelo dono da sessão, não por id do corpo.
- Resíduos baixos (não alterados nesta frente):
  - anon key hardcoded como fallback em `automations-tick/run`
    (é a mesma chave pública do bundle; problema é rotação, não sigilo)
    e fallback silencioso para anon quando falta service_role
    (`automations-tick:109`, `server/agent.mjs:21`) — degrada fechado
    (RLS nega), mas esconde erro de configuração. Recomendado remover.
  - `model_health` legível por logado inclui `last_error` (erro do
    provedor truncado em 180 chars); `user_integrations` expõe ao dono
    o `segredo_ref` (nome/referência, não o token); item `sensivel` de
    `memoria_itens` é legível pelo próprio dono via PostgREST direto
    (a busca o ignora). Aceitos e registrados.
  - Storage: bucket `skynet-imagens` privado + policy por prefixo
    `{auth.uid()}/` conferem; a migration força `public=false` nele.
    Outros buckets do projeto (a `20261231040000` cita 3) precisam da
    conferência da query abaixo — não dá para afirmar daqui.
  - Realtime (`conversations`, `messages`, `notifications` na
    publicação) respeita as políticas de SELECT do dono. OK.
  - View `uso_modelos_resumo` já era `security_invoker`; hardening
    reafirma e tira o anon.

## Inventário (50 tabelas, 21 funções)

Classificação completa está na própria migration (blocos 1a/1b/2) e o
teste `tests/rls-isolamento.test.mjs` falha se uma tabela/função nova
das migrations ficar sem classificação. Uso direto do frontend
(conferido): `agent_activity_events` (select), `automations` (CRUD),
`automations_runs` (select), `messages`/`conversations` (select),
`notifications` (select/update), `user_settings` (select/upsert) —
todos preservados.

## Antes/depois de aplicar (produção, só leitura)

O estado real do banco pode divergir do repo (nem toda migration foi
aplicada). Rodar antes e depois, guardar a saída:

```sql
-- tabelas public sem RLS ou sem política
select c.relname, c.relrowsecurity, count(p.polname) as politicas
from pg_class c join pg_namespace n on n.oid = c.relnamespace
left join pg_policy p on p.polrelid = c.oid
where n.nspname = 'public' and c.relkind = 'r'
group by 1, 2 order by 1;

-- grants de cliente por tabela (anon deve sumir; authenticated só o contrato)
select table_name, grantee, string_agg(privilege_type, ',' order by 1)
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated', 'PUBLIC')
group by 1, 2 order by 1, 2;

-- funções executáveis pelo cliente (esperado: só conta_vinculada)
select p.proname, p.proacl from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and (p.proacl is null or p.proacl::text ~ '(anon|authenticated|PUBLIC)=');

-- views e buckets
select c.relname, c.reloptions from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'v';
select id, public from storage.buckets;
```

## Teste manual pós-apply (dois usuários A/B, sem segredo no chat)

Com JWT de A e de B (sessões de teste), via PostgREST com a anon key:
1. A lê `conversations/messages/notifications/user_settings` só dele;
   `GET /rest/v1/accounts`, `acc_sessions`, `auth_codes`, `api_keys`
   → 401/403 ou vazio para A, B e anon.
2. A tenta `POST /rest/v1/memoria_itens` com `user_id` de B +
   `account_id` de A → 403 (antes: 201). Idem `conversations` com
   `account_id` de B, `memoria_resumos` com `conversa_id` de B,
   `knowledge_chunks` com `document_id` de B.
3. A tenta `POST /rest/v1/agent_memory`, `automations_runs`,
   `image_jobs` → 403; SELECT dos próprios continua 200.
4. `POST /rest/v1/rpc/buscar_memorias` com JWT de A → 403;
   função `memorias` (service_role) continua buscando.
5. Smoke do app: automações (criar/pausar/apagar), notificações,
   configurações, histórico de conversa e replay de atividade.

## Aplicação

Ordem: migrations anteriores → esta. É guardada/idempotente (pula o que
não existe), mas o ideal é aplicar com o schema completo para as
políticas novas substituírem as antigas de uma vez. Rollback manual em
`supabase/rollbacks/20261231100000_rls_isolamento_hardening_down.sql`
(reabre os vetores — só emergência). Sem Postgres local neste ambiente,
a validação foi: parse SQL (pglast), suíte Node completa e o teste
estático novo; o teste com dois usuários acima é o fechamento em
produção/staging.
