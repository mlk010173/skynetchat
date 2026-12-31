// SKYNET Agent Core · modos de inteligência (núcleo puro, sem rede nem env).
//
// Contrato: o frontend só transmite a PREFERÊNCIA (`modo` no corpo do chat).
// Quem decide tiers, orçamento de etapas/ferramentas e revisão é o backend,
// a partir deste módulo. Valor ausente ou desconhecido = "automatico"
// (compatibilidade: clientes antigos, que não mandam `modo`, não mudam).

export type ModoInteligencia = "automatico" | "leve" | "maximo";
export type TierModelo = "rapido" | "equilibrado" | "potente" | "raciocinio";
export type NivelRevisao = "nenhuma" | "leve" | "completa";

export interface OrcamentoModo {
  modo: ModoInteligencia;
  /** tiers na ordem de preferência para abrir a fila */
  tiersPreferidos: TierModelo[];
  /** teto de etapas do plano do orquestrador */
  maxEtapas: number;
  /** teto de ferramentas por pedido */
  maxFerramentas: number;
  /** quantos modelos candidatos entram na fila de fallback */
  maxCandidatos: number;
  /** revisão da resposta antes de entregar */
  revisao: NivelRevisao;
  /** deadline até o 1º token de cada candidato */
  timeoutCandidatoMs: number;
  /** orçamento total até o 1º token, somando candidatos */
  orcamentoTotalMs: number;
  /** força a fila a começar pelos tiers leves (equivale ao `rapido` do router) */
  comecarLeve: boolean;
  /** força a fila a começar pelos tiers fortes (equivale ao `forte` do router) */
  comecarForte: boolean;
}

const ALIASES: Record<string, ModoInteligencia> = {
  automatico: "automatico",
  "automático": "automatico",
  auto: "automatico",
  padrao: "automatico",
  "padrão": "automatico",
  leve: "leve",
  rapido: "leve",
  "rápido": "leve",
  economico: "leve",
  "econômico": "leve",
  lite: "leve",
  maximo: "maximo",
  "máximo": "maximo",
  forte: "maximo",
  melhor: "maximo",
  best: "maximo",
  pro: "maximo",
  profundo: "maximo",
  // legado 4.0/4.5 (seletor antigo da UI): quem ainda mandar o valor velho
  // cai no modo equivalente — 4.0 era chat rápido, 4.5 era o modelo forte.
  "4.0": "leve",
  "4.5": "maximo",
  "4.5pro": "maximo",
};

/** Normaliza a preferência vinda do cliente; desconhecido/ausente = automatico. */
export function normalizarModo(bruto: unknown): ModoInteligencia {
  if (typeof bruto !== "string") return "automatico";
  return ALIASES[bruto.trim().toLowerCase()] ?? "automatico";
}

/**
 * Orçamento do modo. No automático o orçamento se adapta à complexidade
 * estimada do pedido (0..1): pedido simples roda leve, pedido complexo
 * ganha etapas e revisão — sem o cliente precisar escolher nada.
 */
export function orcamentoDoModo(modo: ModoInteligencia, complexidade = 0.5): OrcamentoModo {
  const c = Math.min(1, Math.max(0, complexidade));
  switch (modo) {
    case "leve":
      return {
        modo,
        tiersPreferidos: ["rapido", "equilibrado", "potente", "raciocinio"],
        maxEtapas: 3, // entender + gerar + entregar (mínimo do plano)
        maxFerramentas: 1,
        maxCandidatos: 4,
        revisao: "nenhuma",
        timeoutCandidatoMs: 6_000,
        orcamentoTotalMs: 15_000,
        comecarLeve: true,
        comecarForte: false,
      };
    case "maximo":
      return {
        modo,
        tiersPreferidos: ["raciocinio", "potente", "equilibrado", "rapido"],
        maxEtapas: 8,
        maxFerramentas: 6,
        maxCandidatos: 6,
        revisao: "completa",
        timeoutCandidatoMs: 12_000,
        orcamentoTotalMs: 45_000,
        comecarLeve: false,
        comecarForte: true,
      };
    default: {
      const complexo = c >= 0.65;
      const simples = c <= 0.3;
      return {
        modo: "automatico",
        tiersPreferidos: complexo
          ? ["potente", "raciocinio", "equilibrado", "rapido"]
          : simples
            ? ["rapido", "equilibrado", "potente", "raciocinio"]
            : ["equilibrado", "potente", "rapido", "raciocinio"],
        maxEtapas: complexo ? 6 : simples ? 3 : 4,
        maxFerramentas: complexo ? 4 : simples ? 1 : 3,
        maxCandidatos: 6,
        revisao: complexo ? "completa" : simples ? "nenhuma" : "leve",
        timeoutCandidatoMs: 8_000,
        orcamentoTotalMs: 25_000,
        comecarLeve: simples,
        comecarForte: complexo,
      };
    }
  }
}
