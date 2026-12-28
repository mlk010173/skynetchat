// SKYNET Agent Core — ponto único de importação.
// Módulos puros/testáveis (sem Deno.env, sem rede própria):
//   modos.ts            Automático/Leve/Máximo → tiers, orçamento, revisão
//   orquestrador.ts     classificação de intenção, agente, plano de etapas
//   roteador-modelos.ts registro por especialidade, seleção, fallback,
//                       retry/backoff, timeout, circuit breaker, concorrência
//   provedores.ts       adaptadores NVIDIA/Pollinations + preparados
export * from "./modos.ts";
export * from "./orquestrador.ts";
export * from "./roteador-modelos.ts";
export * from "./provedores.ts";
