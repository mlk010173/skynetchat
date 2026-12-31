# Gmail com refresh automático — o que falta (só o dono gera)

## Estado real (verificado 2026-12-31, só nomes de secrets)

- Produção (Supabase `rkgwhhtenfozdwzpvxjj`) tem **só**
  `GMAIL_ACCESS_TOKEN` — access token fixo, expira em ~1h. Por isso a
  função `email` volta sozinha para `token_expirado`.
- **Não existem** `GMAIL_REFRESH_TOKEN`, `GMAIL_CLIENT_ID` nem
  `GMAIL_CLIENT_SECRET` no painel. Sem esse trio não há refresh
  possível — nenhum código contorna isso, e nenhum segredo deve ser
  mandado em chat.
- O código já está pronto para a credencial
  (`supabase/functions/_shared/gmail.ts`, usado por `email` e refletido
  em `integracoes`): com o trio presente, renova sozinho via
  `POST https://oauth2.googleapis.com/token`
  (`grant_type=refresh_token`), com cache até ~60s antes do expiry e
  retry único em 401. Sem o trio, mantém o comportamento atual e o
  erro honesto lista os nomes que faltam. Testes com mock rotulado do
  endpoint do Google: `tests/gmail-refresh.test.mts` (nenhuma chamada
  real ao Google foi feita nesta frente).

## Passo exato do dono (Pedro) — gerar o trio

Tudo na conta Google dona da caixa que o SKYNETchat lê. Os valores vão
**direto do Google para o painel do Supabase** — nunca colar em chat,
código ou print.

1. **Google Cloud Console** (console.cloud.google.com) → criar ou
   escolher um projeto (ex.: `skynetchat`).
2. **APIs e serviços → Biblioteca** → ativar **Gmail API**.
3. **APIs e serviços → Tela de consentimento OAuth**:
   - Tipo **Externo** (ou Interno, se a conta for Workspace).
   - Nome do app: `SKYNETchat`; e-mail de suporte: o da própria conta.
   - **Publicar o app** (status "Em produção"). ⚠️ Se ficar em
     "Teste", o Google expira o refresh token em **7 dias** e o
     problema volta. App não verificado usado só pela própria conta
     funciona; na autorização aparece um aviso "app não verificado" →
     *Avançado → Acessar SKYNETchat*.
4. **APIs e serviços → Credenciais → Criar credenciais → ID do cliente
   OAuth** → tipo **Aplicativo da Web**, nome `skynetchat-gmail`, e em
   **URIs de redirecionamento autorizados** adicionar exatamente:
   `https://developers.google.com/oauthplayground`
   → Criar. Guardar o **Client ID** e o **Client Secret** mostrados
   (vão virar `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET`).
5. **OAuth Playground** (developers.google.com/oauthplayground):
   - Engrenagem (canto superior direito) → marcar *Use your own OAuth
     credentials* → colar o Client ID e o Client Secret do passo 4.
   - No campo de escopos (passo 1, "Input your own scopes"), colar
     exatamente os dois escopos mínimos que o código usa
     (listar/ler + rascunho/enviar):
     ```
     https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose
     ```
   - *Authorize APIs* → entrar com a conta dona da caixa → aceitar.
   - Passo 2 → *Exchange authorization code for tokens* → copiar o
     **Refresh token** (vira `GMAIL_REFRESH_TOKEN`). Ele só aparece
     nessa troca; se perder, revogar o acesso em
     myaccount.google.com/permissions e repetir os passos 5.
6. **Supabase** → projeto `rkgwhhtenfozdwzpvxjj` → **Edge Functions →
   Secrets** → criar os três secrets, colando cada valor só ali:
   `GMAIL_REFRESH_TOKEN`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`.
   O `GMAIL_ACCESS_TOKEN` antigo pode ficar por enquanto (o código
   prefere o refresh); depois do teste abaixo, pode apagar.
7. Avisar o Muse ("secrets do Gmail criados") — **sem colar valor
   nenhum**. Aí a publicação coordenada faz deploy de `email` +
   `integracoes` e testa de verdade: `integracoes` deve mostrar
   "Refresh automatico configurado" e `email` (list) deve responder
   `ok:true` mesmo com o access token antigo expirado.

## Segurança

- Refresh token + client secret = acesso à caixa nos escopos acima.
  Tratar como senha: só no painel do Supabase, nunca em chat/repo.
- Se vazar ou trocar de conta: revogar em
  myaccount.google.com/permissions, apagar os três secrets e repetir
  o passo a passo. O erro honesto do código nesse caso é
  `refresh_falhou` (`invalid_grant`), sem vazar segredo.
- Escopos são os mínimos do uso atual (`email`: list/search/read =
  `gmail.readonly`; draft/send = `gmail.compose`). Não usar
  `gmail.modify`/`mail.google.com` (full) sem necessidade nova.
