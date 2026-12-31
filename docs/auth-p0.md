# Auth P0 — `auth-code` e Turnstile

> Seção da frente `auth-code` (função `supabase/functions/auth-code/index.ts`
> + helper puro `supabase/functions/_shared/auth-code-helpers.ts`).
> Outras frentes podem acrescentar suas seções neste arquivo na integração.
> Nenhum valor de segredo neste documento — só nomes de variáveis.

## Diagnóstico de cadastro/login (correlation_id)

Toda tentativa de `signup`/`login` gera um `correlation_id` (UUID).

- **Log do servidor** (`console.error`/`console.warn`, JSON estruturado):
  `nivel`, `funcao: "auth-code"`, `etapa`, `correlation_id` e
  `erro: { codigo, status, nome }` extraídos do erro do provedor/banco.
  A mensagem crua do erro **nunca** é logada (pode conter e-mail), e código
  de acesso, senha gerada e segredos também não.
  Etapas principais: `user_create`, `code_store`, `code_lookup`,
  `session_link`, `session_verify`, `rollback_usuario_orfao`,
  `accounts_sync*`, `recovery_token_*`, `login_code_lookup`, `code_collision`.
- **Resposta ao cliente** em falha: mensagem amigável em pt-BR em
  `error`/`message` + `correlation_id` para cruzar com o log. Código interno
  cru (`user_create`, `code_store`, `session_link`…) não é mais devolvido.

## Senha do usuário interno

O usuário criado no Supabase Auth recebe senha gerada com CSPRNG
(`crypto.getRandomValues` + rejection sampling): 40 caracteres com
maiúscula, minúscula, dígito e símbolo. Ela nunca é exibida nem logada;
serve só para a política de senha do provedor não derrubar o cadastro.

## Rollback e sessão pendente no signup

- Se gravar o código em `auth_codes` falhar depois de criar o usuário, o
  usuário órfão é apagado (`admin.auth.admin.deleteUser`, best-effort, com
  log). Colisão de unicidade (corrida) tenta outro código.
- Se a conta e o código foram criados mas a emissão de sessão falhar, a
  conta **não** é apagada: a resposta é `200` com `code`,
  `session: null`, `session_pending: true`, aviso em pt-BR e
  `correlation_id`. A pessoa entra depois pelo login com o código.

## Login com token de recuperação de uso único

Se os 12 dígitos do `login` não casarem com um código em `auth_codes`, a
função procura em `public.recovery_tokens` por
`token_lookup = HMAC-SHA256 hex (AUTH_CODE_PEPPER) sobre "recovery:" + dígitos`
(o token em claro nunca é gravado nem logado). Token válido e não expirado:

1. busca o e-mail interno em `auth_codes` por `user_id = auth_user_id`
   (antes de consumir, para não queimar o token se a conta não existir);
2. consome atomicamente (`update consumed_at = now()` onde `id` confere,
   `consumed_at is null` e ainda dentro da validade; sem linha afetada =
   já consumido/expirado numa corrida);
3. emite a sessão e responde com `recovery: true`, para o frontend orientar
   a gerar um código novo no painel.

Token inválido, expirado ou já consumido recebe o mesmo erro genérico de
código inválido (`401`), sem revelar qual caso foi. Se a emissão de sessão
falhar depois do consumo, o consumo é revertido best-effort (nenhuma sessão
foi entregue) para a pessoa poder tentar de novo.

**Fail-soft pré-migration:** se `recovery_tokens` ainda não existir em
produção, o erro dessa consulta é logado (`recovery_token_consulta`) e
tratado como "sem token" — o login normal não quebra. A tabela
(`id`, `account_id`, `auth_user_id`, `token_lookup` único, `expires_at`,
`consumed_at`, `created_at`) é criada pela migration da frente de
recuperação; esta função não a cria.

## Signup sincroniza `accounts`

Após criar usuário + código, o signup tenta criar a linha em `accounts`
vinculada por `auth_user_id`, com `code_enc` no formato `v1:iv:ct`
(AES-256-GCM, chave `CODE_ENC_KEY` em base64 de 32 bytes, texto claro =
código só com dígitos — mesmo formato que a função `auth` lê/grava),
`code_hint` (últimos 4 dígitos), `recovery_email` normalizado
(trim + minúsculas) e `recovery_email_verified: false`.

É best-effort: sem `CODE_ENC_KEY`, com chave fora do formato ou com qualquer
falha de banco, loga (`accounts_sync*`) e o cadastro segue — o painel
sincroniza depois. Se já existir `accounts` com esse `auth_user_id`, não
duplica.

## Turnstile — ordem de ativação (fail-safe)

A verificação no signup só é exigida quando `TURNSTILE_SECRET` está setado
no backend; sem ele, o cadastro funciona (fail-open) e o limite por IP
continua valendo. O `GET` de health da função expõe `turnstile_ativo`
(boolean) para conferir o estado sem expor segredo.

> ⚠️ **Antes** de ligar `TURNSTILE_SECRET` no backend, o frontend deployado
> já precisa enviar o token do Turnstile (build com
> `VITE_TURNSTILE_SITE_KEY`). Ligar o secret primeiro faz todo cadastro
> falhar na verificação de segurança. Ordem segura:
> 1. deploy do frontend com `VITE_TURNSTILE_SITE_KEY` e envio do token;
> 2. conferir cadastro funcionando (ainda sem secret);
> 3. só então setar `TURNSTILE_SECRET` e conferir `turnstile_ativo: true`
>    no health + um cadastro de teste.

## Variáveis envolvidas (nomes)

`AUTH_CODE_PEPPER` (HMAC do código e do token de recuperação),
`CODE_ENC_KEY` (AES-256-GCM de `accounts.code_enc`; base64 de 32 bytes),
`TURNSTILE_SECRET` (backend) / `VITE_TURNSTILE_SITE_KEY` (frontend).

## Integração das frentes (coordenador)

Documentos complementares: `docs/auth-p0-unificacao.md` (rotação
sincronizada `accounts`+`auth_codes`, revogação de sessões, legado) e
`docs/auth-p0-recuperacao.md` (token temporário, RPC
`confirm_recovery_email_verification`, redação/expurgo da outbox).

Ordem segura resumida: pré-checagem de duplicados → migrations
`20261231030000` (PR #13), `20261231040000`, `20261231050000` →
conferir `AUTH_CODE_PEPPER`/`CODE_ENC_KEY` idênticos nos secrets de
`auth` e `auth-code` → deploy conjunto de `auth` + `auth-code` →
frontend (com espelho `site/` regenerado) → smoke tests. Turnstile:
CSP já libera `challenges.cloudflare.com` (script/frame); ainda falta
criar o widget, por `VITE_TURNSTILE_SITE_KEY` no build e só então
ligar `TURNSTILE_SECRET` no backend.
