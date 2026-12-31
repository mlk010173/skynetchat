# Auth P0 — recuperação segura, RPC de verificação e expurgo da outbox

Frente C das correções P0 de autenticação (2026-12-31). Complementa o PR #13
(igualdade normalizada no e-mail, envio só ao endereço cadastrado/verificado,
migration `20261231030000`), sem regredir nada dele.

## O que muda

### 1. `recovery-request` não envia mais o código permanente

Antes: o pedido de recuperação decifrava `accounts.code_enc` e mandava o
código permanente por e-mail — quem lesse o e-mail (ou a `email_outbox`)
tinha acesso definitivo à conta.

Agora (`supabase/functions/auth/index.ts`):

- gera um **token temporário de 12 dígitos** com CSPRNG sem viés de módulo
  (rejection sampling: aceita byte `< 250`);
- grava em `public.recovery_tokens` **só o lookup**
  `HMAC-SHA256 hex(AUTH_CODE_PEPPER, 'recovery:' + dígitos)`, com
  `account_id`, `auth_user_id`, expiração de **30 minutos** e uso único
  (`consumed_at`);
- **invalida os tokens anteriores** não consumidos da conta — só o último
  pedido vale;
- o e-mail explica que é código temporário de uso único, válido por 30 min,
  para usar na tela de login por código e depois gerar um novo código
  permanente no painel;
- a resposta continua **neutra** em todos os desfechos (e-mail inexistente,
  não verificado, duplicado legado, conta bloqueada, falha interna).

Fail-soft sem fallback perigoso:

- **Conta legada sem `auth_user_id`**: o token é consumido pelo login do
  `auth-code`, que emite sessão do Supabase Auth; sem `auth_user_id` não há
  sessão para emitir e o token seria inútil. Nada é enviado, fica log
  (`recovery-request: conta sem auth_user_id`) e a resposta é neutra. Essas
  contas precisam de vínculo/migração assistida — **nunca** voltar a enviar
  o código permanente como paliativo.
- **`AUTH_CODE_PEPPER` ausente ou tabela `recovery_tokens` inexistente**
  (migration ainda não aplicada): log + resposta neutra, nenhum e-mail.
  Não existe fallback para o código permanente.

> Dependência: o **consumo** do token no login é da função `auth-code`
> (outra frente). Até ela reconhecer `recovery_tokens`, o token emitido não
> loga — por isso o deploy de `auth` e `auth-code` é conjunto (ver ordem
> segura abaixo).

### 2. RPC `confirm_recovery_email_verification`

A ação `recovery-email-verify` já chamava esta RPC, que não existia. A
migration `20261231040000` cria
`confirm_recovery_email_verification(p_account_id uuid, p_email text, p_code_hash text) returns text`:

- `security definer`, `search_path` fixo, tabelas qualificadas;
  `revoke` de `public`/`anon`/`authenticated`, `grant execute` só para
  `service_role`;
- busca a verificação pendente (`consumed_at is null`) com `for update`
  (e trava a conta antes, para serializar contra troca de e-mail);
- retornos: `verified` | `invalid` | `expired` | `locked` | `email_changed`;
  - e-mail divergente do `accounts.recovery_email` (ou do e-mail da
    verificação) → `email_changed`;
  - expirada → `expired`;
  - hash diferente → incrementa `attempts`; ao atingir 5 → `locked`
    (com 5 tentativas já gastas, nem o código certo entra: `locked`);
  - sucesso → `consumed_at = now()` e
    `accounts.recovery_email_verified = true` (só se o `recovery_email`
    continuar sendo o e-mail confirmado);
  - sem linha pendente / conta inexistente / parâmetros nulos → `invalid`.

A tabela `recovery_email_verifications` já existia na baseline; a migration
não a recria.

### 3. Outbox sem segredo gravado

- `enviarEmail` redige o `body` para `'[redigido apos envio]'` ao marcar
  `sent`, `failed` ou `blocked_quota` (este último já nasce redigido).
  Linha `queued` mantém o corpo, pois ainda pode ser enviada.
- `public.expurgar_email_outbox()` (`security definer`, só `service_role`):
  redige terminais e apaga linhas com mais de 30 dias, com trava explícita
  para nunca apagar linhas do dia corrente — a cota diária (5/conta,
  200 global) conta linhas criadas hoje em UTC e fica preservada.
- Cron diário `expurgar-email-outbox` (`23 3 * * *`) via pg_cron, guardado
  pela existência da extensão (padrão da migration `20261026170000`). Sem
  pg_cron, a migration só emite `notice` — agendar manualmente.
- A migration **redige imediatamente** os bodies terminais já existentes.
  Isso é **irreversível** (ver rollback).

## Ordem segura de aplicação em produção

Nada aqui é aplicado automaticamente. Sequência:

1. **Pré-checagem de duplicados** (obrigatória para a `20261231030000`):
   ```sql
   select lower(trim(recovery_email)) as email, count(*)
   from public.accounts
   where recovery_email_verified = true and recovery_email is not null
   group by 1 having count(*) > 1;
   ```
   Se houver duplicado verificado, resolver manualmente antes — a migration
   falha de propósito e não funde contas.
2. Aplicar a migration **`20261231030000`** (índice único parcial de e-mail
   verificado + normalização).
3. Aplicar a migration **`20261231040000`** (esta frente). Conferir os
   `notice`s: se pg_cron estiver indisponível, agendar
   `select public.expurgar_email_outbox();` diariamente por fora.
4. Conferir o secret **`AUTH_CODE_PEPPER`** presente e **idêntico** nas
   funções `auth` e `auth-code` (é o mesmo pepper; o lookup usa o prefixo
   `recovery:` para separar domínios). Sem ele, `recovery-request` vira
   fail-soft silencioso para o usuário.
5. **Só então** deployar as funções `auth` e `auth-code` novas, juntas:
   ```bash
   npx supabase functions deploy auth --project-ref <ref> --no-verify-jwt
   npx supabase functions deploy auth-code --project-ref <ref> --no-verify-jwt
   ```
   Deployar `auth` antes das migrations não vaza o código permanente
   (fail-soft neutro), mas a recuperação fica indisponível até a migration
   e o `auth-code` entrarem.

## Smoke tests (conta de teste, nunca conta real)

Banco (SQL editor / psql, papel com acesso):

```sql
-- estrutura e permissões
select to_regclass('public.recovery_tokens');
select proname, prosecdef from pg_proc
 where proname in ('confirm_recovery_email_verification', 'expurgar_email_outbox');
-- anon/authenticated NÃO podem executar as funções nem ler a tabela
select has_function_privilege('anon',
  'public.confirm_recovery_email_verification(uuid,text,text)', 'execute'); -- esperado: false
select has_table_privilege('authenticated', 'public.recovery_tokens', 'select'); -- esperado: false

-- nenhum body terminal legível sobrou
select count(*) from public.email_outbox
 where status in ('sent','failed','blocked_quota')
   and body <> '[redigido apos envio]'; -- esperado: 0

-- cron registrado (se pg_cron existir)
select jobname, schedule from cron.job where jobname = 'expurgar-email-outbox';
```

Fluxo (conta de teste com e-mail verificado e `auth_user_id`):

1. `recovery-request` com o e-mail cadastrado → resposta neutra; chega
   e-mail com código **temporário** (não o permanente); existe 1 linha em
   `recovery_tokens` com `expires_at` ≈ +30 min e `consumed_at` nulo; a
   linha da `email_outbox` está `sent` com body redigido.
2. Pedir de novo → token anterior fica com `consumed_at` preenchido
   (invalidado); só o novo vale.
3. Login por código com o token temporário → entra (depende do `auth-code`
   novo); repetir o mesmo token → recusado (uso único).
4. Token após 30 min → recusado.
5. `recovery-request` com e-mail inexistente / não verificado / com `_` ou
   `%` → mesma resposta neutra, nenhum e-mail, nenhum token criado.
6. Verificação de e-mail: código certo → `verified` e
   `recovery_email_verified = true`; 5 códigos errados → `locked` (o 6º,
   mesmo certo, continua `locked`); código expirado → `expired`; trocar o
   e-mail no meio → `email_changed`.
7. Estourar a cota diária de e-mails da conta de teste → linha
   `blocked_quota` nasce com body redigido.
8. `select public.expurgar_email_outbox();` → terminais redigidos, linhas
   de hoje intactas (cota preservada).

## Rollback

`supabase/rollbacks/20261231040000_auth_p0_recuperacao_down.sql` remove o
cron, as duas funções e `recovery_tokens`. **Não restaura** bodies já
redigidos nem linhas apagadas pelo expurgo, e tokens em voo deixam de
funcionar. Se as funções novas já estiverem no ar, reverter o deploy delas
antes/junto: sem tabela/RPC, `recovery-request` vira fail-soft neutro e
`recovery-email-verify` responde 500.

## Pendências de produção / fora desta frente

- Aplicar as migrations e deployar é manual, com revisão do dono; nada foi
  aplicado a partir deste trabalho local.
- **Contas legadas sem `auth_user_id`** com e-mail verificado ficam sem
  recuperação automática até o vínculo assistido existir. Contar quantas são
  antes do deploy para dimensionar o suporte:
  ```sql
  select count(*) from public.accounts
   where recovery_email_verified = true and auth_user_id is null;
  ```
- **Consumo do token** no `auth-code` (login, uso único, expiração) é de
  outra frente; o contrato é `token_lookup = HMAC-SHA256 hex(AUTH_CODE_PEPPER,
  'recovery:' + 12 dígitos)`, `consumed_at is null`, `expires_at > now()`.
- `new-code` ainda envia o código permanente por e-mail via
  `corpoRecuperacao` (outra frente) — com a redação da outbox o corpo não
  fica mais gravado, mas o e-mail em si continua carregando o permanente.
- Linha `queued` sem `RESEND_API_KEY` mantém o corpo e não há worker de
  retry: ela só some no expurgo de 30 dias. Se a fila virar caminho real de
  envio, criar o worker e/ou redigir `queued` antigos.
- Confirmar pg_cron ativo no projeto; sem ele, o expurgo depende de
  agendamento externo.
- Rate limit do `recovery-request` continua sendo o de IP (5/hora) mais a
  cota de e-mail (5/dia/conta); avaliar limite por conta/e-mail se houver
  abuso de invalidação de token alheio (pedir recuperação invalida o token
  anterior da vítima, mas não dá acesso a ninguém).
