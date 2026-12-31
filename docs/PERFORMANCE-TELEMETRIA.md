# Performance e telemetria — SKYNETchat

> Auditoria de 2026-12-31 (medições às 21:18 UTC / 18:18 America/Sao_Paulo,
> da VM de trabalho, rede não representativa do usuário final).
> Escopo desta frente: só este documento, `scripts/smoke-telemetria.mjs` e a
> referência na seção 3 do `AGENTS.md`. Nenhum código de app foi alterado,
> nada foi publicado. Números abaixo são medidos ou marcados **Não medido** —
> nada aqui é estimativa disfarçada de medição.

## 1. Arquitetura atual (fontes reais)

```
Navegador ── Vercel (site/) ou GitHub Pages (site/)   HTML no-cache, /assets/* immutable 1 ano
    │  fetch + anon key/sessão (lib.js api(), x-execucao-id)
    ├── Supabase Edge Functions ── Postgres (RLS) ── NVIDIA/provedores
    │     status (pública, cache) · chat (SSE + atividade) · demais funções
    └── (nunca direto p/ chat) Render skynet-agent /health via ponte agent
Telemetria existente:
    model_health / uso_modelos / api_log (Postgres) · observabilidade.ts (log JSON, redação)
    erros-locais.js (sessionStorage, máx. 20, não sai do navegador)
    Sentry frontend (import dinâmico, tracesSampleRate 0.1, sendDefaultPii=false; docs/SENTRY.md)
    PainelSaude (só em /devtool) → GET status a cada 30s com aba visível
```

Não existe hoje: RUM/Web Vitals, analytics de produto, coleta de
download/upload do usuário, nem painel de percentis de latência do chat.
A categoria de consentimento `analiticos` existe (`frontend/src/consentimento.js`)
e o próprio texto dela diz que **não há serviço de analytics contratado**.

## 2. Medições reais (2026-12-31)

### 2.1 Smoke público — `node scripts/smoke-telemetria.mjs --n=3 --timeout-ms=15000`

Sequencial por rodada, só GET, sem segredo/login. `bytes` = corpo já
descomprimido pelo `fetch`. N=3 é pequeno: p95/p99 = pior amostra, serve
para detectar quebra, não como SLA.

| Alvo | HTTP | min | p50 | máx | bytes (mediana) | Cache-Control | Encoding |
|---|---|---|---|---|---|---|---|
| Vercel `/` | 200 (3/3) | 159 ms | 161 ms | 525 ms | 4.924 | `no-cache, must-revalidate` | br |
| Pages `/` | 200 (3/3) | 155 ms | 158 ms | 1.031 ms | 4.924 | `max-age=600` | gzip |
| Supabase `status` | 200 (3/3) | 89 ms | 91 ms | 2.053 ms | 2.640 | `public, s-maxage=30, stale-while-revalidate=120` | gzip |
| Render `/health` | 200 (3/3) | 146 ms | 149 ms | 403 ms | 139 | — (ausente) | br |

Leitura honesta: a 1ª amostra de cada alvo é a lenta (conexão fria/DNS/TLS
e, no `status`, provável montagem sem cache: 2.053 ms → 88/90 ms nas
seguintes). O cache do `status` funciona quando quente; o caminho frio é
o gargalo (seção 3.1).

### 2.2 Bundle inicial (espelho `site/` commitado, medido localmente)

Arquivos referenciados por `site/index.html` em 2026-12-31:

| Arquivo | Bruto | gzip -9 |
|---|---|---|
| `index.html` | 4.924 B | 2.135 B |
| `assets/index-D1nD6_CA.js` (Home eager + app) | 338.571 B | 111.620 B |
| `assets/vendor-react-*.js` | 163.933 B | 53.231 B |
| `assets/vendor-supabase-*.js` | 227.078 B | 58.648 B |
| `assets/index-*.css` (CSS único) | 251.430 B | 45.888 B |
| **Total inicial** | **985.936 B (~963 KiB)** | **271.522 B (~265 KiB)** |

Brotli real servido pela Vercel: **Não medido** (o smoke mede o HTML, não
os assets; gzip local é teto aproximado). Tempo de parse/execução em
celular real, LCP/INP/CLS: **Não medido** (sem RUM nem prova mobile nesta frente).

Estrutura boa já existente: rotas fora da Home são `lazy()` (21 páginas em
`App.jsx`), painéis da Sidebar e peças pesadas da Home são lazy, vendors
têm chunk próprio (`vite.config.js`), Sentry entra por import dinâmico,
`preconnect` para Supabase/Render e skeleton de primeira pintura.
`ConnectorExplorer` (~271.535 B bruto) carrega `connectors.json`
(362.498 B de fonte) mas só na rota `/integracoes` — fora do caminho inicial.

### 2.3 Resíduo no espelho

`site/assets/` tem **210 arquivos / 9,3 MB**, duplicados em `site/app/assets/`
(total `site/` ≈ 19 MB), incluindo vários hashes antigos de `index-*.js`
(338–455 KB cada) não referenciados pelo `index.html` atual. Isso não pesa
no download do usuário (só o hash referenciado baixa), mas pesa em deploy,
clone e confusão de auditoria. Limpeza é do dono do espelho (regenerar
`site/`), fora do escopo desta frente.

## 3. Gargalos reais auditados

### 3.1 `status` frio é caro; quente é barato
`supabase/functions/status/index.ts`: cache de corpo 30 s em memória do
isolate + `s-maxage=30, stale-while-revalidate=120`; integrações cacheadas
60 s com stale-while-revalidate em segundo plano; single-flight nos dois.
Caminho frio (`montarStatus`) faz em paralelo: `model_health` (limit 400),
`api_log` 24 h (limit 2.000, agregação em JS) e 4 sondas externas
(Render `/health`, provedor `/models`, POST de geração de imagem com prompt
vazio, HEAD Pollinations) com timeouts de 4 s/4 s/4 s/0,8 s. Logo, isolate
frio pode custar segundos e ainda dispara um POST ao provedor de imagem a
cada renovação de cache de integrações sem cache prévio — custo e ruído
desnecessários para um painel. Ressalvas de honestidade:
- a resposta sempre diz `cache: true, ms_painel: 0` (compatibilidade),
  mesmo recém-montada — não use esses campos como telemetria;
- `uso_24h` é truncado em 2.000 linhas: acima disso subconta chamadas/erros;
- cache em memória é por isolate: N isolates = N montagens frias.

### 3.2 Polling do PainelSaude
`PainelSaude.jsx` (montado só em `/devtool`): `setInterval` 30 s, pausa com
aba oculta, timeout de 20 s por chamada. Sem trava de voo único (clique em
"Atualizar" + tick podem sobrepor), sem jitter/backoff em erro — em falha
do Supabase, cada aba aberta em `/devtool` repete a cada 30 s para sempre.
Impacto atual é baixo (página de dev), mas não reutilizar esse padrão em
superfície de usuário final sem dedup + backoff. Cada `api()` também chama
`getSession()` antes do fetch (`lib.js`).

### 3.3 Bundle/CSS
~265 KiB gzip iniciais, com CSS único de 251 KB bruto (46 KB gzip) e
`vendor-supabase` de 227 KB bruto no caminho inicial. Home é eager por
desenho (é a rota principal) e `Home.jsx` tem 2.841 linhas — o chunk
`index` concentra app+Home. Próximos cortes (dono: frente de frontend):
CSS por rota/crítico, revisar o que do Supabase precisa estar no boot,
orçamento de bundle no CI (hoje só `chunkSizeWarningLimit: 600` avisa).

### 3.4 Outros pontos
- Render `/health` sem `Cache-Control`: cada sonda bate no agente (139 B,
  barato; mas não cacheável por CDN).
- Pages serve HTML com `max-age=600` vs Vercel `no-cache`: após deploy, o
  Pages pode mostrar HTML velho por até 10 min (assets têm hash, então o
  risco é só atraso de versão, não quebra).
- Timers de 1 s na Home (toasts, segundos ao vivo, mic) e placeholder de
  6 s: custo de re-render **Não medido**; conferir com profiler antes de otimizar.

## 4. Smoke de telemetria (`scripts/smoke-telemetria.mjs`)

```bash
node scripts/smoke-telemetria.mjs                 # N=5, timeout 10 s, JSON no stdout
node scripts/smoke-telemetria.mjs --n=20 --timeout-ms=15000 --falhar-se-erro
node scripts/smoke-telemetria.mjs --url extra=https://exemplo.com/health
```

- Alvos padrão: Vercel `/`, Pages `/`, Supabase `functions/v1/status`,
  Render `/health` (URLs do `AGENTS.md` seção 6/3).
- Rodadas sequenciais (não mede a própria contenção), intervalo
  configurável, percentis p50/p95/p99 + min/média/máx, taxa de sucesso,
  bytes, `cache-control`/`content-encoding` observados, TTFB por amostra.
- Sem segredo, sem login, User-Agent identificável
  (`skynet-smoke-telemetria/1`). Exit 1 só com `--falhar-se-erro` e alguma
  amostra não-2xx/3xx; exit 2 em uso inválido de upload.
- **Upload nunca por padrão.** Só com `--upload` **e**
  `--upload-url=https://...` explícitos (endpoint de eco do operador;
  não há endpoint público de upload do SKYNETchat para medir, e POST em
  chat/status não mede upload). Corpo sintético, teto duro de 1 MiB
  (`--upload-bytes`). Verificado em 2026-12-31: `--upload` sem URL recusa
  com exit 2 e não envia nada.

### Limites download/upload/pacotes
- Download por resposta no smoke: leitura cortada em 2 MiB (`truncado: true`).
- Upload opcional: máx. 1 MiB por envio, N envios, só https, só com as duas flags.
- N recomendado: 3–5 manual; 20+ para percentil com algum sentido; não
  rodar em loop apertado contra produção (o `status` frio custa sondas externas).
- Telemetria futura no navegador (proposta, não implementada): lote com
  teto de eventos e de bytes por envio, amostragem, `sendBeacon` só após
  consentimento `analiticos`, nunca conteúdo de conversa/anexo.

## 5. Privacidade e consentimento

- `status` é público e hoje expõe só agregados (modelos medidos, uso 24 h
  agregado, integrações ok/ms, banco ok/falha); contagens de
  contas/conversas, presença de secrets e lista de funções saíram em
  2026-12-30. Manter assim: nada de dado por usuário nessa rota.
- Erros locais ficam no `sessionStorage` (máx. 20, mensagem truncada),
  não são enviados.
- **Ponto aberto:** o Sentry inicia no boot se houver DSN no build
  (`main.jsx` → `iniciarSentry()`), sem consultar a categoria
  `analiticos` do consentimento, embora o texto dessa categoria diga que
  não há analytics contratado. `sendDefaultPii: false` e amostragem de
  traces 0,1 reduzem o risco, mas a decisão — gate por consentimento ou
  justificativa de essencial/diagnóstico na `/privacidade` — é do dono e
  deve fechar antes de qualquer telemetria nova. Presença/valor do DSN no
  build atual: **Não medido** nesta frente.
- Smoke: não envia dado do usuário; como qualquer requisição, o IP de
  origem fica visível aos servidores medidos (logs deles, retenção deles).
- Qualquer RUM futuro: só métricas agregadas (rota, ms, bytes, classe de
  aparelho), sem texto de conversa, sem ID de usuário, retenção definida
  e categoria `analiticos` respeitada (revogar = parar de coletar).

## 6. Operação e alertas (proposta — nada configurado nesta frente)

| Sinal | Fonte real | Limiar sugerido p/ alerta | Estado |
|---|---|---|---|
| Site fora (Vercel/Pages) | smoke `--falhar-se-erro` agendado | 2 rodadas seguidas sem 200 | não agendado |
| `status` lento/falho | smoke p50 / taxa de sucesso | p50 > 1 s quente ou sucesso < 100% em N=20 | não agendado |
| Render `/health` | smoke | sem 200 em 2 rodadas | não agendado |
| Erros frontend | Sentry (`docs/SENTRY.md`) | alerta padrão já criado por projeto | destino a confirmar |
| Taxa de erro API 24 h | `uso_24h` do `status` (truncado em 2.000) | > 5% sustentado | só visual no painel |
| Bundle inicial | CI (build) | orçamento gzip a definir (hoje ~265 KiB) | só warning 600 KB/chunk |

Rodar o smoke manualmente após deploy e guardar o JSON com data; percentil
de N pequeno não é SLA. Alerta sem destino definido vira ruído: definir
quem recebe antes de agendar.

## 7. Fila P0 / inventário

| # | Item | Dono sugerido | Evidência |
|---|---|---|---|
| P0-1 | Decidir gate de consentimento do Sentry ou justificar na `/privacidade` | dono + frontend | `sentry.js`, `consentimento.js` (seção 5) |
| P0-2 | `status` frio: tirar POST de imagem da sonda ou cachear integrações mais tempo; corrigir `cache/ms_painel` ou documentar como legado | backend | 2.053 ms frio vs ~90 ms quente (2.1) |
| P0-3 | `uso_24h` sem truncamento silencioso (count no banco ou campo `truncado`) | backend | limit 2.000 em `status/index.ts` |
| P1-1 | PainelSaude: voo único + backoff/jitter se sair do `/devtool` | frontend | seção 3.2 |
| P1-2 | Orçamento de bundle no CI + CSS por rota | frontend/CI | 265 KiB gzip iniciais (2.2) |
| P1-3 | Limpar hashes antigos do espelho `site/` (210 arquivos/9,3 MB ×2) | dono do espelho | seção 2.3 |
| P1-4 | Agendar smoke com destino de alerta definido | operação | seção 6 |
| P2-1 | RUM/Web Vitals com consentimento `analiticos` (decisão antes de código) | dono | não existe hoje (seção 1) |
| P2-2 | Endpoint de eco p/ medir upload, se um dia for necessário | backend | seção 4 |

## 8. Configuração pendente (decisões do dono)

1. Sentry: DSN no build de produção está ativo? Alertas vão para quem?
2. Consentimento: telemetria de erro/performance é `analiticos` (opt-in)
   ou essencial de diagnóstico? Atualizar `/privacidade` conforme a decisão.
3. Orçamento oficial de bundle inicial (gzip) e de p50 do `status` quente.
4. Smoke agendado: frequência, onde roda, quem recebe falha.
5. Retenção de `api_log`/`model_health`/`uso_modelos` (hoje: **Não medido**).
6. Upload: existe necessidade real de medir? Sem endpoint de eco, não medir.

## 9. Não medido (explícito)

Web Vitals/LCP/INP/CLS, celular real, brotli dos assets, latência do chat
(TTFT/stream), custo por isolate frio em produção ao longo do dia,
re-renders dos timers da Home, presença do DSN do Sentry no build,
retenção das tabelas de telemetria, upload de qualquer tipo.

## Integração final local (2026-12-31, branch feat/performance-telemetria)

Esta seção prevalece sobre pontos abertos anteriores deste documento.

- Status público: somente estado agregado (banco, modelos medidos/saudáveis,
  uso 24h agregado e serviços sem status HTTP bruto). Telemetria detalhada
  por rota/modelo/hora, incidentes completos e diagnóstico: admin/dev/owner,
  resposta `private, no-store`.
- Ping/download/upload: login obrigatório e rate limit por IP. Ping usa
  `status?acao=ping`; download usa payload sintético dedicado de até 1 MiB
  (painel pede 256 KiB); upload até 256 KiB, com precheck de Content-Length,
  leitura com teto e prazo de 10 s. Sem login, o painel mostra a limitação em
  vez de medir o status completo.
- Probes externos: HTTPS + allowlist de host, `redirect: manual`, cache de
  5 min. O gerador de imagem NVIDIA não é sondado com POST (custaria/geraria):
  aparece como Não medido.
- Sentry e histórico local `skynet-telemetria-v1`: somente com a categoria
  Analíticos aceita (versão de consentimento 2). Revogar para a captura,
  fecha o cliente e apaga o histórico pela categoria. Sentry usa
  `tracesSampleRate: 0`, scrubbing de URL/query/fragmento, sem console
  breadcrumbs, sem user/headers/cookies e contexto extra por allowlist.
- PainelSaude saiu do Devtool para não duplicar polling de `status`; o
  PainelTelemetria concentra saúde, latência, vitals, rede, incidentes,
  diagnóstico e decisão de otimização baseada só em métricas medidas.
- Sem amostra não vira sucesso: taxa de erro e latência de modelo permanecem
  `null` e a UI mostra Não medido.
- Publicação continua dependente da fila única: inventário/P0 anteriores,
  rebase, regenerar `site/` completo, PR/merge, deploy da função `status`,
  smoke Vercel/Pages e prova logada admin/cliente/mobile. Nada disso foi
  publicado por esta frente.

## Reconciliação fila E (2026-12-31, base 07bb012, patch local não publicado)

Um painel só: o `PainelTelemetria` (Devtool) absorveu a camada de
classificação da frente painel-diagnóstico (`frontend/src/diagnostico.js`:
limiares Web Vitals, estado geral honesto, alertas só com evidência);
o componente `PainelDiagnostico` paralelo **não** foi montado nem entra no
patch, e o `PainelSaude.jsx` órfão foi removido — um único polling de
`status` (30 s aba visível, dedup em voo, backoff 5→60 s em falha) e um
único coletor local (`telemetria.js`; o painel não duplica
PerformanceObserver/FPS/memória).

Correções desta reconciliação sobre o WIP:

- `status/index.ts` tinha erro de sintaxe (chave extra nos probes) — corrigido.
- Público (anônimo) mais enxuto: sem `modelos.detalhe`, sem ms de
  integrações/serviços; detalhe operacional (percentis por rota/modelo,
  histórico horário, incidentes completos, diagnóstico) só admin/dev/owner
  com `private, no-store`. Agregados públicos: banco, modelos
  medidos/saudáveis, uso 24 h, serviços ok/não-ok, incidentes críticos (título).
- `cache`/`ms_painel` honestos: `cache` diz se serviu do cache de corpo
  (30 s) e `ms_painel` = `resposta_ms` da montagem (antes: `true`/`0` fixos).
- `avg_ms` 0/ausente vira `null` no backend e ms ≤ 0 vira "Não medido" no
  painel (o legado exibia "0 ms" de modelo visto dias antes).
- Janela de 24 h (`api_log`/`uso_modelos`) pagina sequencialmente e para na
  primeira página incompleta (antes disparava sempre 5 páginas × 2 tabelas);
  teto de 5.000 linhas com `truncado_possivel` honesto mantido.
- Rate limit de ping/download/upload por conta+IP (antes só IP: NAT
  compartilhado bloquearia todos). Limites: ping GET 60/min, download e
  upload 6/min, login obrigatório, `no-store`.
- Probes de infra só GET/HEAD com allowlist HTTPS e cache de 5 min; gerador
  de imagem NVIDIA segue **Não medido** (sem POST custoso). Sentry e
  histórico local só com consentimento Analíticos (revogar fecha o cliente
  e apaga `skynet-telemetria-v1`).

Testes nesta árvore: frontend vitest 513/513, Node `tests/*.test.mjs|mts`
244/244, build Vite OK (chunk Devtool lazy ~57,8 kB). Sem `site/` no patch.
Pendente do publicador: rebase na fila, regenerar espelho, deploy da função
`status`, smoke e prova logada admin/cliente/mobile — Web Vitals reais em
aparelho seguem **Não medido** até essa prova.
