# Conectores: da vitrine (568 `catalog_only`) ao status honesto

Auditoria e ativação de 2026-12-31 (branch `missao/conectores-reais`, sem merge/deploy).

## Onde o catálogo vivia

- `frontend/src/data/connectors.json` e `integrations/registry.json` — cópias idênticas,
  568 entradas, 24 categorias, **todas** `catalog_only`, só 18 marcadas sem credencial,
  485 sem link de documentação. UI: `ConnectorExplorer.jsx` (lazy) em `/integracoes`,
  rotulando tudo "CATÁLOGO · não conectado".
- A classificação antiga errava nos dois sentidos: APIs públicas sem chave
  (Frankfurter, CoinGecko, Crossref, brapi…) estavam como "exige credencial", e
  `openrouteservice` estava como sem credencial mas responde **401** sem chave.

## Números exatos depois da auditoria (soma = 568)

| Status | Qtd | Significado |
|---|---:|---|
| `ativo` (= `available`) | **32** | adaptadores públicos sem chave, um a um só com teste real passando |
| `requer_chave` | **441** | precisa de API key/OAuth do usuário em secret no backend — **não conectado** |
| `requer_instancia` | **84** | software/lib/protocolo em servidor/instância do usuário — **não conectado** |
| `invalido` | **7** | serviço encerrado ou entrada duplicada (evidência abaixo) |
| `catalog_only` | **2** | genéricos sem adaptador seguro (`webhooks`, `http-api`) |
| `capacidade_interna` | **2** | `mcp-server`, `cron-scheduler` — operam no produto, não são serviços |

Reproduzível: `node scripts/classificar-conectores.mjs` (idempotente, reescreve os dois JSONs).

## Ativos de verdade (32 novos, sem chave)

Adaptadores em `supabase/functions/_shared/conectores-publicos.ts`, expostos pela nova
Edge Function `supabase/functions/conectores` (`GET` lista; `POST {id, params}` executa;
`verify_jwt=true`, igual a `integracoes` — não é proxy público aberto). A UI ganhou filtro
por status, badge por status e botão **"Testar de verdade"** nos ativos, que faz a chamada
real e mostra o resultado ou o erro honesto (inclusive "deploy pendente" antes do merge).

**Entram no ar após merge + deploy da função `conectores`** (esta frente não faz deploy).
Até lá a nota de cada ativo no catálogo diz isso explicitamente.

Teste real de cada ativado (`node scripts/testar-conectores-publicos.mjs`, 2026-12-31,
chamada real → resposta real, **32/32 OK**):

```
wikipedia-api      5877 resultado(s) | 1º: Inteligência artificial
open-meteo         São Paulo/BR: 26.7°C (sensação 28.4°C, umidade 57%)
nominatim          Avenida Paulista, Consolação, São Paulo, 01310-300
openstreetmap      node 123 em lat 59.9503286, lon 10.7899198
wikidata           Brazil (Q155)
pubmed-entrez      5970 artigo(s) | 1º: PMID 40006967
europe-pmc         106900 resultado(s)
arxiv-api          5 preprint(s)
open-library       88 livro(s) | 1º: Dom Casmurro
internet-archive   728 item(ns)
bbc-rss            10 manchete(s) da BBC Brasil
google-news-rss    10 notícia(s)
rss-atom           10 item(ns) no feed informado
frankfurter-fx     1 USD = 5.6718 BRL (BCE)
exchangerate-api   1 USD = 5.685033 BRL
coingecko          bitcoin = 290630 BRL
binance-api        BTCUSDT = 50909.58 (via data-api.binance.vision; api.binance.com deu 451 geo)
kraken-api         XXBTZUSD último 50847.10
coinbase-api       1 BTC = 290741.92 BRL
sec-edgar          Apple Inc. (AAPL) — Electronic Computers
crossref           3166512 trabalho(s)
ipapi / ipinfo     8.8.8.8: Mountain View/California, US
mastodon           tags em alta em mastodon.social
bluesky            5 perfil(is) (AppView público; timeline exige login)
gitlab             gitlab-org/gitlab ★ 6251
docker-hub         library/node ★ 14215
hugging-face       5 modelo(s) (leitura pública; inferência exige chave)
brapi              PETR4 R$ 41.8
wordpress          2183 post(s) (API pública WordPress.com)
discourse          tópicos recentes em meta.discourse.org
coursera-dados-públicos  4 de 50 do catálogo (API não busca no servidor: 405; filtro local)
```

`mcp-server` e `cron-scheduler` operam no produto, mas são capacidades genéricas/internas
(decisão do Pedro, item D): status `capacidade_interna`, fora da contagem de ativos.
Open-Meteo/Wikipédia já eram usados no chat/agente; agora também são conectores executáveis.

## Ordem implementada (decisão do Pedro, 2026-12-31)

1. **Metadados/condições primeiro**: OpenRouteService corrigido p/ `requer_chave` (401 real);
   protocolos genéricos separados (`capacidade_interna`/`catalog_only`); condições de uso
   no campo `condicoes` do catálogo e na UI — Open-Meteo, BBC RSS e Google News RSS marcados
   **NÃO COMERCIAL** (Google News: pessoal/não comercial), Nominatim com teto de 1 req/s e
   política estrita, OSM com atribuição ODbL. Incluídos mesmo não-comerciais, com a condição
   visível; se o SKYNETchat virar comercial, esses três precisam plano/licença ou sair.
2. **Onda leitura atrás de camada comum**: timeout 12s, cache em memória (TTL por
   provedor), fila serial com intervalo mínimo por provedor (arXiv 3s, Nominatim 1s,
   PubMed/Open Library ~340ms, Wikimedia 300ms…), User-Agent identificado e erro honesto.
   Cache/fila são por isolate da Edge Function — não garantia global entre isolates.
3. **arXiv** com fila serial própria (3s) + cache de 30min. **RSS genérico** só com a
   proteção SSRF (https público, sem IP literal/localhost/credencial, redirect validado,
   teto de tamanho/timeout).
4. **Status `ativo` um a um**, só após teste real (32/32 ao vivo abaixo) + testes de
   sucesso, timeout, 429 e payload inválido em `tests/conectores.test.mts`.

Segurança dos adaptadores: parâmetros validados por formato, timeout 12s, teto de 512 KB,
redirect só para https público, `rss-atom`/instâncias com anti-SSRF (sem IP literal,
localhost ou credencial na URL). Nenhuma chave em código, frontend ou repo.

## Requer chave (441) — evidências de teste

Além do padrão (API key/OAuth do fornecedor), testados ao vivo sem chave em 2026-12-31:
`openrouteservice` 401, `newsapi` 401, `gnews` 400, `the-guardian-api` 401 (chave `test`
morta), `reddit-api` 403, `github` 403 (rate limit sem token), `openalex` 429 e
`semantic-scholar` 429 (orçamento compartilhado sem chave), `alpha-vantage` só `demo`.
A nota de cada um no catálogo registra a evidência. **Nenhum está conectado**; ativar =
usuário fornece a chave → secret no Supabase → adaptador + teste, um a um (priorizar os
que ele já usa: GitHub, Vercel, Render, Supabase, NVIDIA, Hugging Face inferência).

## Inválidos (7) — evidência

- `pocket` — encerrado pela Mozilla em 2025-07-08; API desativada em 2025-11-12.
- `bing-search-api`, `bing-news-search` — Bing Search APIs aposentadas em 2025-08-11.
- `fauna` — serviço hospedado desligado em 2025-05-30, contas apagadas.
- `sendinblue-legacy` — virou Brevo em 2023-05-04 (duplicado de `brevo`).
- `brave-search-api`, `exa-search` — duplicados de `brave-search` e `exa`.

Mantidos no catálogo marcados `invalido` (não apagados) para a contagem fechar e a
decisão ficar auditável; a UI filtra por status.

## Restantes e plano

- `catalog_only` (2): `webhooks` e `http-api` são genéricos. Proxy HTTP aberto seria
  SSRF; a ferramenta `abrir` do agente já lê página pública com anti-SSRF. Webhook
  genérico exige desenho de assinatura/allowlist/retry antes de qualquer ativação.
- `requer_instancia` (84): ativar = usuário aponta a instância (URL + credencial dela)
  por conector; não há atalho honesto.
- Corte honesto: **não** foram ativados conectores com chave "grátis" usando chave
  compartilhada/demo de terceiros, nem leitura pública instável (rate limit estourado
  sem token virou `requer_chave`, ex. GitHub/OpenAlex). Número menor, tudo real.
