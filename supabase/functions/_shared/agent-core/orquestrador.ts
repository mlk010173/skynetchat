// SKYNET Agent Core · Orchestrator (núcleo puro, sem rede nem env).
//
// Classifica a intenção do pedido, estima complexidade, escolhe o agente
// especialista, sugere ferramentas e monta o plano de etapas respeitando o
// orçamento do modo (modos.ts). Não executa nada: quem executa é o chat /
// agente do Render, usando este plano como contrato.

import { normalizarModo, orcamentoDoModo, type ModoInteligencia, type OrcamentoModo } from "./modos.ts";

export type Intencao =
  | "conversa"
  | "pergunta_factual"
  | "pesquisa_web"
  | "codigo"
  | "analise"
  | "criacao_texto"
  | "midia"
  | "acao_ferramenta"
  | "calculo"
  | "memoria";

export type Especialidade =
  | "geral"
  | "codigo"
  | "raciocinio"
  | "pesquisa"
  | "criativo"
  | "visao"
  | "midia"
  | "rapido";

export type AgenteEspecialista =
  | "conversa"
  | "pesquisador"
  | "programador"
  | "analista"
  | "criador"
  | "operador";

export interface Classificacao {
  intencao: Intencao;
  especialidade: Especialidade;
  agente: AgenteEspecialista;
  /** 0 (trivial) .. 1 (muito complexo) */
  complexidade: number;
  /** 0..1 — quanto os sinais sustentam a intenção escolhida */
  confianca: number;
  sinais: string[];
  ferramentasSugeridas: string[];
}

export interface EtapaPlano {
  id: string;
  titulo: string;
  tipo: "entender" | "ferramenta" | "gerar" | "revisar" | "entregar";
  ferramenta?: string;
}

export interface Plano {
  modo: ModoInteligencia;
  classificacao: Classificacao;
  orcamento: OrcamentoModo;
  etapas: EtapaPlano[];
  /** ferramentas que cabem no orçamento do modo (subconjunto das sugeridas/detectadas) */
  ferramentas: string[];
}

interface Regra {
  intencao: Intencao;
  especialidade: Especialidade;
  agente: AgenteEspecialista;
  teste: RegExp;
  sinal: string;
  ferramentas?: string[];
  pesoComplexidade?: number;
}

// Ordem importa: a primeira regra forte que casa vence; sinais fracos somam.
const REGRAS: Regra[] = [
  {
    intencao: "midia", especialidade: "midia", agente: "criador", sinal: "pedido de imagem/vídeo",
    teste: /\b(gera|gerar|crie|criar|desenha|desenhar|fa[çc]a)\b[\s\S]{0,40}\b(imagem|foto|desenho|arte|v[ií]deo|logo|ilustra[çc][aã]o)\b|\bimagem de\b/i,
    ferramentas: ["imagem"], pesoComplexidade: 0.15,
  },
  {
    intencao: "codigo", especialidade: "codigo", agente: "programador", sinal: "código/programação",
    teste: /\b(c[óo]digo|fun[çc][aã]o|bug|erro no|script|programa|api|deploy|reposit[óo]rio|github|typescript|javascript|python|sql|refator\w*|compil\w*)\b|```/i,
    ferramentas: ["github"], pesoComplexidade: 0.35,
  },
  {
    intencao: "pesquisa_web", especialidade: "pesquisa", agente: "pesquisador", sinal: "pesquisa/atualidade",
    teste: /\b(pesquis\w*|busc\w* na (web|internet)|not[ií]cia\w*|hoje|agora|atual\w*|pre[çc]o (do|da|de)|cota[çc][aã]o|quem ganhou|resultado do jogo)\b|https?:\/\//i,
    ferramentas: ["web_pesquisar"], pesoComplexidade: 0.25,
  },
  {
    intencao: "calculo", especialidade: "raciocinio", agente: "analista", sinal: "cálculo",
    teste: /\b(calcul\w*|quanto [eé]|soma|m[eé]dia|porcentagem|juros|equa[çc][aã]o)\b|\d+\s*[+\-*/x]\s*\d+/i,
    ferramentas: ["calcular"], pesoComplexidade: 0.1,
  },
  {
    intencao: "memoria", especialidade: "geral", agente: "conversa", sinal: "memória pessoal",
    teste: /\b(lembr\w*|guarde|anote|memorize|meu nome [eé]|eu moro|eu prefiro)\b/i,
    ferramentas: ["memoria"], pesoComplexidade: 0.05,
  },
  {
    intencao: "analise", especialidade: "raciocinio", agente: "analista", sinal: "análise/comparação",
    teste: /\b(analis\w*|compar\w*|vantagens|desvantagens|pr[óo]s e contras|vale a pena|estrat[eé]gia|plano (de|para)|resum\w* (esse|este|o texto))\b/i,
    pesoComplexidade: 0.4,
  },
  {
    intencao: "criacao_texto", especialidade: "criativo", agente: "criador", sinal: "criação de texto",
    teste: /\b(escrev\w*|redij\w*|crie um texto|hist[óo]ria|poema|poesia|roteiro|legenda|e-?mail (para|de)|mensagem para)\b/i,
    pesoComplexidade: 0.25,
  },
  {
    intencao: "acao_ferramenta", especialidade: "geral", agente: "operador", sinal: "ação/ferramenta",
    teste: /\b(abr\w+ (o|a|esse)|naveg\w*|clima|tempo (hoje|agora)|que horas|d[óo]lar|euro)\b/i,
    ferramentas: ["clima", "hora", "moeda"], pesoComplexidade: 0.1,
  },
  {
    intencao: "pergunta_factual", especialidade: "geral", agente: "conversa", sinal: "pergunta factual",
    teste: /^\s*(o que|quem|quando|onde|qual|quais|por ?que|como funciona|explique|me explica)\b/i,
    pesoComplexidade: 0.15,
  },
];

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * Classifica o pedido. `ferramentasDetectadas` (ex.: detectTools do chat)
 * entra como sinal forte de ação e é preservada nas sugestões.
 */
export function classificarIntencao(
  texto: string,
  opts: { ferramentasDetectadas?: string[] } = {},
): Classificacao {
  const t = String(texto ?? "").trim();
  const detectadas = opts.ferramentasDetectadas ?? [];
  const sinais: string[] = [];
  let escolhida: Regra | null = null;
  let acertos = 0;
  let complexidade = 0.1;

  // tamanho e estrutura empurram a complexidade
  if (t.length > 400) complexidade += 0.3;
  else if (t.length > 180) complexidade += 0.15;
  if ((t.match(/\?/g) ?? []).length > 1) complexidade += 0.1;
  if (/\b(e depois|em seguida|passo a passo|detalhad\w*|completo|aprofund\w*)\b/i.test(t)) complexidade += 0.15;

  for (const regra of REGRAS) {
    if (!regra.teste.test(t)) continue;
    acertos++;
    sinais.push(regra.sinal);
    complexidade += regra.pesoComplexidade ?? 0.1;
    if (!escolhida) escolhida = regra;
  }

  if (detectadas.length) {
    sinais.push(`ferramentas detectadas: ${detectadas.join(", ")}`);
    complexidade += 0.15;
    // ferramenta detectada sem intenção clara = pedido de ação
    if (!escolhida) {
      escolhida = REGRAS.find((r) => r.intencao === "acao_ferramenta")!;
    }
  }

  if (!escolhida) {
    return {
      intencao: "conversa",
      especialidade: t.length <= 80 ? "rapido" : "geral",
      agente: "conversa",
      complexidade: clamp01(complexidade),
      confianca: 0.4,
      sinais: sinais.length ? sinais : ["sem sinal forte: conversa geral"],
      ferramentasSugeridas: [...detectadas],
    };
  }

  const ferramentasSugeridas = Array.from(
    new Set([...detectadas, ...(escolhida.ferramentas ?? [])]),
  );
  return {
    intencao: escolhida.intencao,
    especialidade: escolhida.especialidade,
    agente: escolhida.agente,
    complexidade: clamp01(complexidade),
    confianca: clamp01(0.55 + acertos * 0.15),
    sinais,
    ferramentasSugeridas,
  };
}

/**
 * Monta o plano completo: modo normalizado + orçamento + etapas cortadas
 * pelo teto do modo. No leve, revisão e etapas extras caem; no máximo,
 * entra etapa de revisão completa.
 */
export function planejar(
  texto: string,
  opts: { modo?: unknown; ferramentasDetectadas?: string[] } = {},
): Plano {
  const modo = normalizarModo(opts.modo);
  const classificacao = classificarIntencao(texto, {
    ferramentasDetectadas: opts.ferramentasDetectadas,
  });
  const orcamento = orcamentoDoModo(modo, classificacao.complexidade);
  const ferramentas = classificacao.ferramentasSugeridas.slice(0, orcamento.maxFerramentas);

  const etapas: EtapaPlano[] = [
    { id: "entender", titulo: "Entender o pedido", tipo: "entender" },
    ...ferramentas.map((f) => ({
      id: `ferramenta:${f}`,
      titulo: `Usar ferramenta ${f}`,
      tipo: "ferramenta" as const,
      ferramenta: f,
    })),
    { id: "gerar", titulo: "Gerar a resposta", tipo: "gerar" },
  ];
  if (orcamento.revisao !== "nenhuma") {
    etapas.push({
      id: "revisar",
      titulo: orcamento.revisao === "completa" ? "Revisar e conferir a resposta" : "Revisão rápida",
      tipo: "revisar",
    });
  }
  etapas.push({ id: "entregar", titulo: "Entregar ao usuário", tipo: "entregar" });

  // teto do modo: corta do meio (ferramentas/revisão), nunca entender/gerar/entregar
  while (etapas.length > orcamento.maxEtapas) {
    const idx = etapas.findIndex((e) => e.tipo === "ferramenta" || e.tipo === "revisar");
    if (idx < 0) break;
    etapas.splice(idx, 1);
  }

  return { modo, classificacao, orcamento, etapas, ferramentas };
}
