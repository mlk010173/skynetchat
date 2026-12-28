# SKYNET Agent Core + Model Router + modos de inteligência

Núcleo puro e testável em `supabase/functions/_shared/agent-core/` (sem
`Deno.env`, sem rede própria; relógio/sono/fetch injetáveis). Evolui o
`router.ts` existente (catálogo `SKYNET_CATALOG`/`SKYNET_MODELS`, saúde,
cooldown, hedge) sem substituí-lo.

## Módulos

| Arquivo | Papel |
|---|---|
| `modos.ts` | Modos Automático/Leve/Máximo → tiers preferidos, teto de etapas/ferramentas/candidatos, revisão, timeouts |
| `orquestrador.ts` | Classificação de intenção/especialidade/agente, complexidade, plano de etapas dentro do orçamento do modo |
| `roteador-modelos.ts` | Registro dinâmico por especialidade (sincroniza com o catálogo), seleção auto/manual, fallback, retry com backoff+jitter, timeout, circuit breaker (fechado/aberto/meio-aberto), limite de concorrência, latência EWMA |
| `provedores.ts` | Interface comum `ProvedorIA`; NVIDIA e Pollinations reais (API compatível com OpenAI); OpenAI/Groq/OpenRouter/Ollama preparados por env; Anthropic/Google preparados sem adaptador (indisponíveis até implementar) |
| `index.ts` | Barrel de importação |

## Contrato dos modos (backend decide, frontend só transmite)

O cliente pode mandar `modo` no corpo de `POST /functions/v1/chat`:
`"automatico" | "leve" | "maximo"` (aliases aceitos: `auto`, `rapido`,
`melhor`, `pro` etc.). Ausente ou desconhecido = `automatico`, então
clientes antigos não mudam de comportamento.

- **Leve**: abre pelos tiers rápido/equilibrado, até 3 etapas, 1 ferramenta,
  sem revisão, fila de até 4 candidatos, timeouts menores.
- **Máximo**: abre por raciocínio/potente, até 8 etapas, 6 ferramentas,
  revisão completa, fila de 6 candidatos, timeouts maiores.
- **Automático**: orçamento se adapta à complexidade estimada do pedido
  (simples roda leve; complexo ganha etapas e revisão).

Pedido manual de modelo (`model: "<id>"`) continua abrindo a fila em
qualquer modo; o resto vira rede de segurança.

## Ligação no chat

`chat/index.ts` classifica o pedido com `planejar()` (usando as ferramentas
já detectadas por `detectTools`), passa `modo`+`complexidade` ao
`pickChain` do `router.ts` e emite uma etapa aditiva `plano`
(modo/intenção/agente/etapas) no stream, além de `modo`/`intencao`/`agente`
nos metadados finais. Nada do protocolo atual foi removido ou renomeado.

## Testes

```bash
node --test tests/agent-core.test.mts tests/router.test.mts tests/models.test.mts
node --test tests/agent.test.mjs
```

Cobrem classificação, seleção por modo/especialidade/manual, fallback
simulado, circuit breaker, retry/backoff, timeout, concorrência,
adaptadores (fetch falso) e a integração `pickChain` × modo.
