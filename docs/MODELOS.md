# Modelos de IA do SKYNET

Os modelos vivem **só no backend**, com roteamento automático (`supabase/functions/_shared/router.ts`).
O app nunca escolhe provedor: manda `auto` (equilíbrio) ou `melhor` (máxima qualidade) e o servidor decide,
com failover, medidor de latência e cooldown por modelo.

## Onde o catálogo é definido

| Secret | Papel |
|---|---|
| `SKYNET_CATALOG` | catálogo principal em JSON: `[{id, provider, label, tier, priority}]` |
| `SKYNET_MODELS` | formato antigo, lista separada por vírgulas (fallback) |
| `SKYNET_PROVIDERS` | provedores extras: `[{id, baseUrl, keyEnv}]` |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` | provedor primário (NVIDIA integrate) |

Tiers: `rapido`, `equilibrado`, `potente`, `raciocinio`. O `priority` desempata dentro do tier
(menor = preferido). A fila de cada resposta usa no máximo 6 modelos e reserva a última vaga
para um modelo **sem histórico**, em rodízio, para descobrir novos bons modelos.

## Diagnóstico do provedor (obrigatório antes de adicionar)

```
GET /functions/v1/modelos-provedor?k=$SKYNET_OPS_KEY                  # lista o que o provedor anuncia
GET /functions/v1/modelos-provedor?k=$SKYNET_OPS_KEY&test=id1,id2,... # testa de verdade (até 20 por chamada)
```

**Lição de 04/11/2026:** o provedor anunciava 85 modelos e apenas 16 respondiam; o resto devolvia
`404 Function ... Not found`. Adicionar sem testar só gasta tentativas e deixa o chat lento,
porque a fila queima vagas em modelos mortos antes de chegar no que funciona.

## Catálogo verificado (04/11/2026)

- `potente`: mistral-large-4-1t-a52b, nemotron-3.5-super-vl-120b-a12b, nemotron-3-ultra-550b-a55b
- `raciocinio`: nemotron-3-nano-omni-30b-a3b-reasoning
- `equilibrado`: step-5-preview, llama-3.2-90b-vision-instruct, minimax-m3.1-flash, muse-glimmer-30b, openai (pollinations)
- `rapido`: laguna-xs-2.1, nemotron-3.5-bolt-e4b, nemotron-3.5-lightning-30b-a3b, openai-fast (pollinations)

Provedor secundário sem custo: **Pollinations** (`https://text.pollinations.ai/openai`), configurado em
`SKYNET_PROVIDERS` com `keyEnv: POLLINATIONS_KEY` (valor `public`, o serviço ignora o header).
Serve como rede de segurança quando a NVIDIA falha ou entra em cooldown.

## Como adicionar um modelo

1. Confirme com `&test=` que responde 200 e quanto demora.
2. Escolha o tier pela capacidade e o `priority` pela latência.
3. Atualize `SKYNET_CATALOG` (não remova os que já funcionam) e, se for outro provedor, `SKYNET_PROVIDERS`.
4. Verifique em `/functions/v1/models` e mande uma pergunta real no chat com `model: "auto"` e `"melhor"`.
5. Olhe `model_health` (ok/fail/avg_ms/cooldown_until) depois de algumas respostas.

## Ordem nova de modelos (2026-12-28) — valores prontos para os secrets

Ordem de preferência definida: **bolt → lightning → super-vl → ultra → laguna →
qwen4 → nano-omni → minimax → glm → kimi → step-5**. Os valores abaixo são
**não-secretos** (só ids/labels/tiers) e podem ser colados como estão nos
secrets do Supabase quando houver token para atualizar o painel. A chave em si
continua só em `OPENAI_API_KEY` — nunca neste arquivo.

`SKYNET_CATALOG` (recomendado; `priority` 0–10 codifica a ordem acima):

```
[{"id":"nvidia/nemotron-3.5-bolt-e4b","provider":"primary","label":"Nemotron Bolt","tier":"rapido","priority":0},{"id":"nvidia/nemotron-3.5-lightning-30b-a3b","provider":"primary","label":"Nemotron Lightning","tier":"rapido","priority":1},{"id":"nvidia/nemotron-3.5-super-vl-120b-a12b","provider":"primary","label":"Nemotron 3.5 Super VL","tier":"equilibrado","priority":2},{"id":"nvidia/nemotron-3-ultra-550b-a55b","provider":"primary","label":"Nemotron Ultra 550B","tier":"potente","priority":3},{"id":"poolside/laguna-xs-2.1","provider":"primary","label":"Laguna XS (codigo)","tier":"equilibrado","priority":4},{"id":"qwen/qwen4-35b-a3b","provider":"primary","label":"Qwen4 35B","tier":"equilibrado","priority":5},{"id":"nvidia/nemotron-3-nano-omni-30b-a3b-reasoning","provider":"primary","label":"Nemotron Nano Omni","tier":"raciocinio","priority":6},{"id":"minimaxai/minimax-m3.1-flash","provider":"primary","label":"MiniMax M3.1 Flash","tier":"equilibrado","priority":7},{"id":"z-ai/glm-5.3-flash","provider":"primary","label":"GLM 5.3 Flash","tier":"equilibrado","priority":8},{"id":"moonshotai/kimi-k3.1-pro","provider":"primary","label":"Kimi K3.1 Pro","tier":"potente","priority":9},{"id":"stepfun-ai/step-5-preview","provider":"primary","label":"Step-5 Preview","tier":"potente","priority":10}]
```

`SKYNET_MODELS` (formato antigo, só fallback se o catálogo JSON faltar/for inválido):

```
nvidia/nemotron-3.5-bolt-e4b,nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nemotron-3-ultra-550b-a55b,poolside/laguna-xs-2.1,qwen/qwen4-35b-a3b,nvidia/nemotron-3-nano-omni-30b-a3b-reasoning,minimaxai/minimax-m3.1-flash,z-ai/glm-5.3-flash,moonshotai/kimi-k3.1-pro,stepfun-ai/step-5-preview
```

Avisos honestos:

- A ordem é preferência, não fila garantida: o roteador (`_shared/router.ts`)
  reordena por saúde/latência/cooldown e mantém kimi/glm fora da cabeça da
  fila automática. `priority` desempata dentro do tier.
- No formato antigo `SKYNET_MODELS`, o parser marca o 1º como `equilibrado`,
  o 2º como `potente` e o resto como `rapido` — por isso o `SKYNET_CATALOG`
  acima é a forma certa de aplicar esta ordem.
- Antes de valer em produção, confirmar cada id com
  `modelos-provedor?test=` (ver "Diagnóstico do provedor" acima): id que o
  provedor anuncia mas não responde só queima vaga na fila.
