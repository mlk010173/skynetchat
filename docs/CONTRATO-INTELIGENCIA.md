# Contrato de inteligência e execução (frontend ↔ backend)

Frente D da missão Super Agente (2026-12-28), branch `missao/frontend-ci`.
Vale para `frontend/src/inteligencia.js`, `frontend/src/execucao.js`,
`frontend/src/lib.js` e `frontend/src/pages/Home.jsx`.

## Modos de inteligência

O usuário escolhe **Automático / Leve / Máximo** no painel do motor (aba
Inteligência) ou em `/settings`. A preferência fica em
`localStorage["skynet-inteligencia"]` e é transmitida a cada pedido ao chat:

```jsonc
POST /functions/v1/chat
{
  "content": "…",
  "modo": "automatico" | "leve" | "maximo" | "especifico",
  "model": "auto" | "melhor" | "<id do modelo>"
}
```

| modo         | `model` enviado hoje | Semântica |
|--------------|----------------------|-----------|
| `automatico` | `auto`               | Roteador escolhe por saúde/latência (comportamento atual). |
| `maximo`     | `melhor`             | Fila começa pelos tiers `potente`/`raciocinio`. |
| `leve`       | id do modelo `rapido` habilitado mais saudável do `GET /models` (maior taxa de sucesso, menor latência, fora de cooldown) | Resposta rápida/econômica. Sem leve habilitado, degrada para o melhor `equilibrado` ou `auto` **com nota visível na tela**. |
| `especifico` | id fixado na área avançada | Pedido explícito; o roteador mantém reservas atrás dele. |

O backend atual ignora o campo `modo` e já honra `model`, então a
preferência funciona sem deploy novo. Quando a função `chat` passar a ler
`modo`, ela pode montar a fila direto pelo modo (ex.: `leve` = só tiers
`rapido`/`equilibrado` mesmo para pedidos longos) sem mudar o frontend.

## Área avançada (modelos e uso)

- `GET /functions/v1/models` → modelos habilitados: `id`, `label`, `tier`,
  `provider`, `latencia_ms`, `taxa_sucesso`, `em_cooldown`.
- `GET /functions/v1/status` → disponibilidade medida
  (`modelos.detalhe[]`: `ok`, `ms`, `falhas`, `em_espera`, `visto`) e uso
  (`uso_24h`: `chamadas_api`, `erros`, `taxa_erro`).
- Modelo sem medição aparece como **"sem medição"** — nunca como online.
  Erro de consulta mostra estado de erro com "Tentar de novo".

## Execução do agente na tela

Consumindo os eventos reais já emitidos pelo SSE do chat:

- **Etapas/ferramentas**: quadros `2:[{"tipo":"etapa",…}]` viram a trilha
  "Etapas e ferramentas" com nome da ferramenta, estado
  (executando/concluída/falhou/cancelada), tempo e progresso
  (`role="progressbar"`, percentual = etapas finais/total).
- **Modelo usado**: evento `2:[{"tipo":"modelo","modelo":"<id>","tentativas":[…]}]`
  e/ou a meta do fim do stream. `auto`/`melhor` são pedidos, não modelos:
  se o servidor não informar o id real, a tela mostra
  "modelo não informado" em vez de inventar.
- **Fontes**: `fontes` das etapas e citações dos eventos canônicos são
  normalizadas (índice, título, domínio, favicon) e deduplicadas por URL.
- **Cancelar tarefa**: aborta o fetch do stream de verdade; etapas em
  andamento viram "cancelada" e a mensagem fica marcada como interrompida,
  com opção de continuar.
- **Raciocínio privado não é exibido**: quadros `tipo:"raciocinio"` só
  acendem o estado "analisando o pedido"; o conteúdo não é guardado nem
  renderizado.
- **Sem carregamento infinito**: timeout de primeiro byte (60s),
  ociosidade do stream (90s), reconexão única só quando nada chegou
  (mesma `execucaoId`, sem duplicar texto) e estado "incompleta" com
  continuar quando a conexão cai no meio.

## Produção: skynetchat.net × Vercel × Pages (2026-12-28)

Verificado ao vivo, sem alterar domínio:

- `https://skynetchat-xi.vercel.app` e `https://mlk010173.github.io/skynetchat/`
  servem **exatamente** o espelho `site/` deste repo (md5 do `index.html`
  idêntico ao ETag da Vercel; bundle `assets/index-D_mACUkE.js`).
- `https://skynetchat.net` responde 200 atrás da Cloudflare
  (NS `etta.ns.cloudflare.com`, A `104.21.32.19`/`172.67.182.71`) servindo
  **outro aplicativo**: HTML de ~49,7 KB com bundles SvelteKit
  `/_app/immutable/…` e título "SKYNETchat — Chat de IA em português" —
  é o site original de referência (ver `mirror/README.md`), não este repo.

Conclusão: não é cache nem bundle velho; o domínio `.net` simplesmente não
aponta para o projeto Vercel deste repo. Para unificar, o dono precisa
adicionar `skynetchat.net` como domínio do projeto na Vercel e apontar o
DNS (Cloudflare) para lá — decisão e acesso do Pedro, fora do código.

## CI e espelho

`.github/workflows/ci.yml` (novo; `pages.yml` e `platform-smoke.yml`
intactos): testes do frontend, build, espelho `site/` conferindo com o
build, verificação de segredos no bundle
(`scripts/verificar-bundle.mjs` — a chave anon pública passa; JWT
`service_role`, `nvapi-`, `sk-`, tokens GitHub/AWS e chaves privadas
falham), testes do servidor (`tests/agent|computer|agent-security`) e do
roteador (`tests/router|models.mts`, Node 24).

Regenerar o espelho depois de mexer no frontend:

```bash
cd frontend && npm test
VITE_BASE="./" npm run build -- --outDir ../site/app --emptyOutDir
rsync -a --delete --exclude app ../site/app/ ../site/
node ../scripts/verificar-bundle.mjs ../site
```

## Atualização 2026-12-31 (frente widgets + modos)

- **Só três modos na UI**: o seletor legado 4.0/4.5 saiu da barra do topo e
  do painel do motor; restam Automático/Leve/Máximo (barra + aba
  Inteligência, que abre primeiro) e o modelo fixado só na área avançada.
  Migração honesta: quem tinha `skynet-modo` = `4.0` cai em **Leve**,
  `4.5`/`4.5pro` em **Máximo** (`lerModoInteligencia` grava a chave nova e
  mantém a antiga intacta); preferência nova já salva sempre vence. O
  backend também normaliza `modo:"4.0"|"4.5"|"4.5pro"` para leve/máximo
  (`agent-core/modos.ts`). Modelo efetivo e fallback já apareciam na bolha
  (evento `modelo` + `resumoFallback`) e continuam.
- **Widgets na conversa**: além do quadro `clima` (Open-Meteo), o chat agora
  entrega quadros estruturados `conversor` (ferramenta moeda real; pedido
  "converter 100 dólares para reais" leva valor/par) e `relogio` (ferramenta
  hora do servidor), persistidos no payload da mensagem e redesenhados na
  abertura do histórico (`conversas.js`). Na tela
  (`frontend/src/widgets/chat-widgets.jsx`): conversor editável com taxa ao
  vivo (open.er-api.com, mesma fonte do agente), relógio andando a partir do
  instante do servidor, clima com "Atualizar" real (Open-Meteo) — todos com
  carregando/erro honesto/"Tentar de novo", sem número inventado. Lógica
  pura em `_shared/widget-chat.ts` (backend) e `widgets/chat-widgets.js`.
