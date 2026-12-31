# Auth P0 — unificação dos códigos (frente B)

Estado: implementado localmente (branch `fix/auth-p0-local`), **não**
deployado. Coordenador integra com as frentes A (signup), C
(recuperação/outbox) e D (frontend).

## Os dois sistemas

| | `auth_codes` (função `auth-code`) | `accounts` (função `auth`) |
|---|---|---|
| Papel | **fonte da verdade do login** (frontend) | painel/conta, sessão opaca `acc_sessions` |
| Verificação | bcrypt `code_hash` + lookup HMAC-SHA256 (`AUTH_CODE_PEPPER`) | decifra e compara |
| `code_enc` | base64(iv‖ct) AES-GCM, chave = `PEPPER[0:32]` | `v1:iv:ct` AES-256-GCM, chave `CODE_ENC_KEY` (base64) |
| Ligação | `auth_codes.user_id` = usuário Supabase | `accounts.auth_user_id` = mesmo usuário |

Helper único: `supabase/functions/_shared/codigo-conta.ts` (geração sem
viés por rejection sampling, os dois formatos de cifra, lookup HMAC,
rotação sincronizada, revogação de sessões Supabase). Não lê `Deno.env`
nem importa bcrypt — chaves e hash entram por parâmetro (testável em
Node: `tests/codigo-conta.test.mjs`).

## O que mudou

1. **Rotação sincronizada** (`new-code`, `admin-novo-codigo`): gera um
   código e grava em `accounts` **e** `auth_codes` (hash bcrypt, lookup,
   `code_enc`) quando há `auth_user_id` com linha em `auth_codes`.
   - Sem `AUTH_CODE_PEPPER` (ou `auth_codes` inacessível): **falha
     fechada antes de alterar qualquer tabela** (HTTP 503,
     `codigoErro: "pepper_ausente"`, código atual continua válido).
     Exceções — nada para divergir: conta legada sem `auth_user_id`
     (`escopo: "somente-accounts-legado"`) e conta com `auth_user_id`
     mas comprovadamente sem linha em `auth_codes`
     (`escopo: "somente-accounts-sem-auth-codes"`).
   - Sem transação entre tabelas: grava `auth_codes` primeiro; se
     `accounts` falhar, restaura `auth_codes`. Se a restauração também
     falhar, erro `divergencia_critica` dizendo que o código novo vale
     para o login.
   - O e-mail sintético `skynet.<lookup16>@auth.skynet.chat` **não**
     muda: é só o identificador do usuário; o login resolve pelo
     `code_lookup` e emite sessão para `auth_codes.email`.
2. **Revogação de sessões na rotação**: `acc_sessions` (já existia) +
   Supabase, best-effort: senha do usuário sintético rotacionada
   (`admin.updateUserById`, só se e-mail `@auth.skynet.chat`) e
   `DELETE {SUPABASE_URL}/auth/v1/admin/users/{id}/sessions` com
   service_role. A resposta traz `sessoesRevogadas` honesto
   (`parcial: true` se algo falhar; access tokens JWT já emitidos podem
   valer até expirar) e o aviso de que **a sessão atual cai** — entrar
   de novo com o código novo (frontend, frente D). Nenhuma sessão nova é
   emitida aqui (o frontend usa JWT Supabase; sessão opaca seria
   incompatível).
   - O envio de e-mail existente do `new-code` foi **mantido** (código
     novo para o e-mail verificado + na resposta); frente C decide o
     outbox/recuperação.
3. **`contaDaRequisicao`** (auto-criação de `accounts` para JWT sem
   conta): se existe `auth_codes`, copia o **mesmo** código (decifra com
   PEPPER, cifra com `CODE_ENC_KEY`). Sem PEPPER/`code_enc`, comportamento
   antigo (gera outro) com log. Se `accounts` já existe mas diverge de
   `auth_codes`: leitura **não sobrescreve** — loga (no máx. 1×/10min por
   conta/isolate) e a próxima rotação sincronizada resolve.
4. **Legado marcado**: `access-code` (cadastro só-accounts) e `login`
   (accounts → sessão opaca) continuam para contas antigas, marcados
   como legado no código; `access-code` responde `legado: true`.
   - No `login` accounts, conta com `auth_user_id` + linha em
     `auth_codes` só entra se o código for o mesmo de `auth_codes`
     (comparação pelo lookup HMAC). Divergente → recusa com o mesmo erro
     genérico de "não encontrado" + log. **Fail-soft deliberado**: sem
     PEPPER ou com `auth_codes` indisponível, permite com log — a sessão
     é só do painel e trancar tiraria o caminho de rotação que resolve a
     divergência. (O login real, `auth-code`, já exige PEPPER.)
5. **Migration** `20261231050000_auth_unificacao_indices.sql` (+ rollback):
   garante o índice único parcial `accounts(auth_user_id)` (já existia no
   baseline) e cria `auth_codes(user_id)` único. Duplicado legado →
   `WARNING` e pula aquele índice, sem abortar nem trancar ninguém.

## Plano de migração das contas existentes (sem trancar ninguém)

Ordem: **migration → deploy de `auth` + `auth-code` juntos** (a rotação
sincronizada pressupõe o helper; deployar só um lado recria divergência).

1. Pré-checagens em produção (somente leitura): duplicados de
   `accounts.auth_user_id` e `auth_codes.user_id`; contagem de contas
   legadas sem `auth_user_id`; contas com `auth_user_id` sem linha em
   `auth_codes` e vice-versa.
2. Confirmar secrets presentes nas funções: `AUTH_CODE_PEPPER` (32+
   bytes) e `CODE_ENC_KEY` (base64 de 32 bytes) — **os mesmos** nas duas
   funções. Sem PEPPER, a rotação de conta sincronizada passa a recusar
   (503) em vez de divergir: conferir ANTES do deploy.
3. Aplicar a migration (manual). Se sair `WARNING` de duplicado,
   resolver manualmente e reexecutar; o resto segue funcionando.
4. Deploy `auth` e `auth-code` na mesma janela.
5. Sincronização oportunista, sem ação em massa:
   - signup novo (frente A) já nasce sincronizado;
   - JWT sem `accounts` ganha `accounts` com o mesmo código no primeiro
     acesso ao painel;
   - conta divergente se unifica na próxima rotação (`new-code`/admin);
   - legado só-accounts continua entrando pelo caminho antigo até ser
     migrado por decisão separada (não há migração automática: criar
     usuário Supabase para ele é decisão de produto).
6. Monitorar logs `[auth] divergência...` e `[codigo-conta] revogação...`
   nos primeiros dias.

## Pendências de produção (confirmar antes do deploy)

- [ ] `AUTH_CODE_PEPPER` e `CODE_ENC_KEY` presentes (e idênticos) nos
      secrets das funções `auth` e `auth-code`.
- [ ] Endpoint GoTrue `DELETE /auth/v1/admin/users/{id}/sessions`
      confirmado na versão do Supabase do projeto (a revogação é
      best-effort e a resposta reporta `parcial` se ele não existir,
      mas confirmar evita revogação silenciosamente incompleta).
- [ ] Duplicados legados das pré-checagens acima.
- [ ] Frontend (frente D) tratando `sessoesRevogadas.aviso`/`parcial` e
      o 503 `pepper_ausente` no `new-code`.
