# Sentry — monitoramento de erros do SKYNETchat

Configurado em 2026-12-31 na organização Sentry `magik-skynet`
(https://magik-skynet.sentry.io, time `magik_skynet`). Três projetos criados:

| Projeto | Plataforma | DSN |
|---|---|---|
| `skynetchat-web` | React (frontend Vite) | `https://5737a88c9e45c80fdd668334790ec1bc@o4512676676370432.ingest.us.sentry.io/4512694348939264` |
| `skynetchat-agent` | Node (server/agent.mjs no Render) | `https://235d8e71b9522dba984f91c5fc25661d@o4512676676370432.ingest.us.sentry.io/4512694349201408` |
| `skynetchat-functions` | Deno (Supabase Edge Functions) | `https://c121a8d4c179e3583c19993c0d8d5223@o4512676676370432.ingest.us.sentry.io/4512694349398016` |

O DSN é chave de cliente (público por design), não é segredo. Nenhum token do
Sentry vai para o repositório.

## Frontend (`skynetchat-web`) — ativo

- `frontend/src/sentry.js`: `iniciarSentry()` lê `VITE_SENTRY_DSN` e só inicializa
  com DSN válido (`https://<32 hex>@<host>/<id>`); `capturarErro(erro, contexto)`
  envia exceções já tratadas. Sem DSN, nada é iniciado nem enviado.
- `frontend/src/main.jsx` chama `iniciarSentry()` antes de montar o app
  (junto de `instalarCapturaDeErros`, que continua sendo o registro local).
- `frontend/.env.production` traz `VITE_SENTRY_DSN` do projeto `skynetchat-web`
  (mesmo padrão de valor público da chave anon do Supabase).
- **Consentimento**: só inicia/captura com a categoria Analíticos aceita;
  sem aceite o SDK nem baixa (import dinâmico) e revogar fecha o cliente.
- **Crash de render**: o error boundary (`components/Guarda.jsx`) chama
  `capturarErro(erro, {origem:"render", rota})` — antes só fazia
  `console.error` e o crash era invisível (auditoria 30, agente 28).
- **Scrubbing** (`limparEvento`): URL sem query/fragmento, breadcrumbs de
  console descartados, `user` removido, contexto por allowlist e mensagem
  da exceção com e-mail/segredo mascarados e corte de 300 chars.
- Amostragem de traces: 0; `sendDefaultPii: false`.
- Testes: `frontend/src/sentry.test.js` (DSN, no-op sem DSN/consentimento, scrubbing).
- `site/` regenerado junto (regra do espelho do AGENTS.md).

## Agente Render (`skynetchat-agent`) — código pronto, falta a env var

- `server/agent.mjs` inicializa `@sentry/node` (dependência no `package.json` da
  raiz) só quando `SENTRY_DSN` existe no ambiente; o import é dinâmico para o
  agente seguir rodando sem a dependência instalada (a suite do CI roda sem
  `npm install`) e degradar com aviso se o SDK faltar.
- **Pendente (painel do Render, serviço `skynet-agent`)**: definir
  `SENTRY_DSN` com o DSN do `skynetchat-agent` (opcional: `SENTRY_ENVIRONMENT`).
  Sem isso o agente funciona igual e nada é enviado.

## Supabase Edge Functions (`skynetchat-functions`) — projeto criado, sem código

Nenhuma função importa Sentry ainda. O DSN do `skynetchat-functions` está pronto
para um wrapper em `supabase/functions/_shared/` (ex.: `npm:@sentry/deno`
envolvendo `Deno.serve` com captura de exceção) quando for decidido instrumentar
as funções — não foi feito nesta frente para não mexer nas 30 funções sem deploy
e teste ao vivo.

## GitHub (VCS)

O Sentry não tem a integração de VCS conectada nesta organização: criar projeto
com `repository: "mlk010173/skynetchat"` respondeu
`Could not find repository ... in the organization`. Para vincular commits/PRs
às issues, o dono precisa instalar o GitHub App do Sentry na organização
(Sentry → Settings → Integrations → GitHub) e então vincular o repositório ao
projeto.

## Alertas

Cada projeto nasceu com o alerta padrão do Sentry ("Send a notification for high
priority issues"), ativo, e a organização só tem ação de notificação por e-mail
(nenhum Slack/Discord/PagerDuty instalado). **Destino real do e-mail e se
alguém lê: Não medido** — confirmar no painel e, se for só e-mail, tratar
crash de render novo como alerta que exige destino vigiado (decisão do dono;
nenhum canal novo foi ligado nesta frente).
