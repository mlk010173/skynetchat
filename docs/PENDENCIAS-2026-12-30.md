# Pendências de configuração — verificação 2026-12-30 (frente C, item 8)

Nada aqui foi aplicado: sem deploy, sem migração aplicada, sem secret
criado/apagado. Cada item diz o estado real no repo/produção, o que falta
e quem precisa agir (dono, no painel — nenhum valor de secret vai no repo
nem em chat).

## 1. `POLLINATIONS_KEY` — secret órfão, fallback pode estar morto

- Nenhum código lê `POLLINATIONS_KEY` direto. O único caminho é a config
  `SKYNET_PROVIDERS` com `keyEnv: "POLLINATIONS_KEY"` (docs/MODELOS.md):
  `_shared/router.ts` (`providerOf`) devolve `null` se o env do `keyEnv`
  estiver ausente — ou seja, se `POLLINATIONS_KEY` não existir no painel,
  o provedor Pollinations do roteador **nunca é usado**, mesmo configurado.
  (O fallback de imagem e o provedor do agent-core chamam a Pollinations
  sem chave e não dependem disso.)
- Decisão do dono, uma das duas:
  a. manter o fallback de texto: criar o secret `POLLINATIONS_KEY` com
     qualquer valor não-vazio (o serviço ignora o header; docs/MODELOS.md
     já sugeria `public`); ou
  b. não querer o fallback: remover a entrada Pollinations de
     `SKYNET_PROVIDERS` no painel para a config não fingir um fallback
     que não roda.
- Não dá para confirmar daqui qual das duas é a intenção; por isso nada
  foi mexido em código.

## 2. Gmail sem refresh — código pronto (branch fix/gmail-refresh), BLOQUEADO por secret novo (OAuth do dono)

- `supabase/functions/email` usa só `GMAIL_ACCESS_TOKEN`, que expira em
  ~1h. Sem refresh, o e-mail do dono volta a `token_expirado` sozinho.
- Refresh de verdade exige secrets novos que só o dono pode gerar no
  Google Cloud: `GMAIL_REFRESH_TOKEN` + `GMAIL_CLIENT_ID` +
  `GMAIL_CLIENT_SECRET` (fluxo OAuth com consentimento da conta dona,
  escopo Gmail). **Atualização 2026-12-31 (frente 4):** o código de
  refresh foi implementado e testado com mock rotulado
  (`_shared/gmail.ts`, `tests/gmail-refresh.test.mts`), pronto para a
  credencial, com erro honesto enquanto ela não existe. Passo exato
  do dono: `docs/GMAIL-REFRESH.md`. O bloqueio que resta é só gerar
  os três secrets.
- Quando o dono gerar os três secrets no painel do Supabase, a
  implementação é pequena: em `email/index.ts`, trocar o token fixo por
  uma função que, em 401 (ou antes, com cache do expiry), faz POST em
  `https://oauth2.googleapis.com/token` com
  `grant_type=refresh_token` e repete a chamada uma vez. Testar com a
  allowlist admin ativa. Até lá, o estado honesto continua
  `pendente_configuracao`/`token_expirado`, sem fingir envio.

## 3. `video` e `mock-llm` — 404 em produção (não deployadas)

- As duas existem no repo (`supabase/functions/video`,
  `supabase/functions/mock-llm`) mas **não** estão entre as 28 funções
  ACTIVE de produção; chamar qualquer uma devolve 404. Por isso também
  saíram do `supabase/config.toml` (que agora espelha só as 28 reais).
- `video`: código pronto e honesto (503 `endpoint_nao_provisionado` se a
  conta NVIDIA não tiver o Cosmos3 provisionado; quota 2/hora por IP).
  Deployar é decisão do dono: antes, confirmar provisionamento/custo na
  conta NVIDIA; depois `supabase functions deploy video` +
  `[functions.video] verify_jwt = false` no config + teste real de
  geração. Sem isso, a UI não deve anunciar vídeo como funcionando.
- `mock-llm`: emulador OpenAI-compatível **sem autenticação nenhuma**,
  feito para teste local/E2E. **Não deployar em produção** — viraria um
  endpoint público fingindo ser LLM. Se um dia precisar em ambiente de
  teste, deployar só num projeto Supabase separado, nunca no de produção.

## 4. `HF_TOKEN` ausente — não criar

- A etapa Hugging Face foi removida da cadeia de imagem
  (`imagem/index.ts`: NVIDIA flux → Pollinations; `hf`/`huggingface`
  caem no Pollinations). Nenhum código lê `HF_TOKEN`; a única menção era
  o campo `chaves.huggingface` do `status` público, removido nesta
  frente. Não há o que configurar: se o secret existir no painel, pode
  ser apagado; se não existir, está certo assim.

## 5. `TURNSTILE_SECRET` ausente — não setar sozinho

- `auth-code` só exige Turnstile **se** `TURNSTILE_SECRET` existir
  (`_shared/firebase.ts`: `turnstileAtivo`), e o frontend **não** tem o
  widget nem envia token do Turnstile hoje. Setar o secret sozinho
  quebraria o signup (toda tentativa sem token seria recusada).
- Para ativar de verdade, na ordem: criar o site no Cloudflare Turnstile
  (sitekey pública no frontend + secret no painel), renderizar o widget
  no cadastro e enviar o token no corpo do `signup`, e só então setar
  `TURNSTILE_SECRET`. Enquanto isso, ausente = desligado, que é o estado
  correto e já tratado no código.

## Resumo do que depende do dono

| Item | Ação | Urgência |
|---|---|---|
| POLLINATIONS_KEY | criar secret `public` **ou** tirar Pollinations do `SKYNET_PROVIDERS` | média (fallback de texto) |
| Gmail refresh | gerar refresh token + client id/secret no Google e pôr no painel | alta se usa o e-mail do dono |
| video | decidir deploy + confirmar provisionamento NVIDIA | baixa |
| mock-llm | nada (não deployar em produção) | — |
| HF_TOKEN | nada (pode apagar se existir) | — |
| TURNSTILE_SECRET | só junto do widget no frontend | baixa |
