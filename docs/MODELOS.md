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
# chave SOMENTE no header x-ops-key (?k= não é mais aceito: vaza em log)
curl -H "x-ops-key: $SKYNET_OPS_KEY" .../functions/v1/modelos-provedor                  # lista o que o provedor anuncia
curl -H "x-ops-key: $SKYNET_OPS_KEY" ".../functions/v1/modelos-provedor?test=id1,id2"  # testa de verdade (até 20 por chamada)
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

## Ordem de modelos (2026-12-28, SUPERADA pela verificação de 2026-12-30 abaixo)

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

## Verificação ao vivo 2026-12-30 — ordem corrigida (valores prontos, NÃO aplicados)

Verificação em produção: chat normal no modo `auto` falhou 2/2 (roteador
caía em bolt/lightning, que devolvem só raciocínio sem texto final, a etapa
"conferindo" estourava o tempo e o usuário recebia erro com HTTP 200).
6/11 modelos falharam na 1ª tentativa e caíram para o fallback Ultra;
lightning truncou a resposta ("pr").

- **Saudáveis comprovados** (texto final na 1ª tentativa):
  `nemotron-3-ultra-550b`, `nemotron-3.5-super-vl-120b`, `laguna-xs-2.1`,
  `nemotron-3-nano-omni`.
- **Falhos na 1ª tentativa** (reserva, nunca abrem a fila automática):
  `nemotron-3.5-bolt`, `nemotron-3.5-lightning` (trunca), `kimi-k3.1-pro`,
  `step-5-preview`, `glm-5.3-flash`, `minimax-m3.1-flash`, `qwen4-35b`.

O código já é robusto mesmo com o secret antigo: o roteador
(`_shared/router.ts`) usa essa verificação como *prior* que decai conforme
`model_health` acumula amostras (saúde medida assume e reabilita quem se
recuperar), mantém reserva atrás dos saudáveis, ordena `/models` por saúde,
só vence o hedge com token de conteúdo, valida o texto final
(vazio/só-raciocínio/truncado dispara fallback) e registra sucesso/falha
pelo texto final — não pelo 1º token. Atualizar os secrets abaixo alinha a
ordem declarada com a realidade, mas **aguarda o ok do dono** (nada foi
aplicado). Valores não-secretos (só ids/labels/tiers/priorities):

`SKYNET_CATALOG` (recomendado):

```
[{"id":"nvidia/nemotron-3-ultra-550b-a55b","provider":"primary","label":"Nemotron Ultra 550B","tier":"potente","priority":0},{"id":"nvidia/nemotron-3.5-super-vl-120b-a12b","provider":"primary","label":"Nemotron 3.5 Super VL","tier":"equilibrado","priority":1},{"id":"poolside/laguna-xs-2.1","provider":"primary","label":"Laguna XS (codigo)","tier":"equilibrado","priority":2},{"id":"nvidia/nemotron-3-nano-omni-30b-a3b-reasoning","provider":"primary","label":"Nemotron Nano Omni","tier":"raciocinio","priority":3},{"id":"nvidia/nemotron-3.5-lightning-30b-a3b","provider":"primary","label":"Nemotron Lightning","tier":"rapido","priority":4},{"id":"nvidia/nemotron-3.5-bolt-e4b","provider":"primary","label":"Nemotron Bolt","tier":"rapido","priority":5},{"id":"qwen/qwen4-35b-a3b","provider":"primary","label":"Qwen4 35B","tier":"equilibrado","priority":6},{"id":"minimaxai/minimax-m3.1-flash","provider":"primary","label":"MiniMax M3.1 Flash","tier":"equilibrado","priority":7},{"id":"z-ai/glm-5.3-flash","provider":"primary","label":"GLM 5.3 Flash","tier":"equilibrado","priority":8},{"id":"moonshotai/kimi-k3.1-pro","provider":"primary","label":"Kimi K3.1 Pro","tier":"potente","priority":9},{"id":"stepfun-ai/step-5-preview","provider":"primary","label":"Step-5 Preview","tier":"potente","priority":10}]
```

`SKYNET_MODELS` (formato antigo, só fallback se o catálogo JSON faltar/for inválido):

```
nvidia/nemotron-3-ultra-550b-a55b,nvidia/nemotron-3.5-super-vl-120b-a12b,poolside/laguna-xs-2.1,nvidia/nemotron-3-nano-omni-30b-a3b-reasoning,nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3.5-bolt-e4b,qwen/qwen4-35b-a3b,minimaxai/minimax-m3.1-flash,z-ai/glm-5.3-flash,moonshotai/kimi-k3.1-pro,stepfun-ai/step-5-preview
```

Prazo da conferência/fallback de texto (chamada não-streaming, até a
resposta inteira): `SKYNET_TEXTO_FALLBACK_MS` por candidato (padrão 15000) e
`SKYNET_TEXTO_FALLBACK_TOTAL_MS` no total (padrão 40000) — opcionais, só
criar se quiser mudar os padrões.

## Saúde, latência e fallback (2026-12-31, frente backend — sem tocar na PR #24)

A lista/prior de modelos não muda aqui (a proposta de lista da PR #24 segue
aguardando revisão, não mergeada). O que muda é a mecânica em
`_shared/router.ts`:

- **Saúde efetiva com decaimento** (`saudeEfetiva`): amostras ok/fail decaem
  com meia-vida de 7 dias desde `updated_at`; a taxa é bayesiana (prior 0,85,
  peso 10) e a latência velha mistura de volta para 2500ms. Modelo coroado
  ou condenado por histórico antigo volta a ser medido; reserva só é
  reabilitada com histórico recente.
- **Latência EWMA** (alfa `1/min(ok,10)`): a média anterior dava 50% de peso
  à última amostra para sempre. Falha não mexe em `avg_ms` (latência é de
  quem respondeu) e ms zero/inválido não zera a média. Atenção à semântica:
  no stream, o ms registrado é até o 1º conteúdo; na conferência
  não-streaming, é a resposta inteira — `avg_ms` mistura os dois e serve
  para ordenar, não como SLA.
- **Registro atômico**: RPC `registrar_saude_modelo`
  (migration `20261231120000`, **não aplicada** — aplicar manualmente) faz um
  único upsert no banco; sem ela o código cai para o caminho legado
  (select+upsert, que perde contagem sob concorrência). A migration também
  cria `consec_fail` e faz backfill do contador embutido em `last_error`.
- **Fallback alcançável**: `priority` tem teto na penalidade (provedor extra
  com priority 100+ não fica mais atrás de reserva morta) e
  `candidatosFallbackTexto` garante o melhor modelo de outro provedor dentro
  da janela de 6 tentativas — se a NVIDIA inteira cair, a rede de segurança
  é chamada de verdade. Orçamento residual <250ms não queima tentativa.
- **Exploração**: histórico velho (amostras efetivas <1) também é explorável,
  nunca em cooldown, nunca com fila <3, sorteio real (antes todos os pedidos
  do mesmo minuto iam para o mesmo desconhecido).
- **Honestidade de leitura**: `/models` e `/status` devolvem
  `latencia_ms: null` para quem nunca respondeu (antes 0ms, que ordenava o
  modelo morto no topo do status), `amostras`, `taxa_sucesso` e
  `atualizado_em`/`estado` (`saudavel|cooldown|sem_sucesso|desatualizado`).
