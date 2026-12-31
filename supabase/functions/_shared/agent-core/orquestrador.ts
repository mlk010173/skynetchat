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

/** Catálogo dos agentes especialistas selecionáveis na tela (id -> efeito real). */
export const AGENTES_ESPECIALISTAS: Record<AgenteEspecialista, {
  rotulo: string;
  especialidade: Especialidade;
  /** ferramenta que este agente sempre coloca na fila (null = nenhuma forçada) */
  ferramentaPadrao: string | null;
  instrucao: string;
}> = {
  conversa: {
    rotulo: "Conversa", especialidade: "geral", ferramentaPadrao: null,
    instrucao: "Agente selecionado: CONVERSA. Responda direto e natural, sem transformar conversa simples em relatório.",
  },
  pesquisador: {
    rotulo: "Pesquisador", especialidade: "pesquisa", ferramentaPadrao: "web_pesquisar",
    instrucao: "Agente selecionado: PESQUISADOR. A pesquisa na web roda nesta mensagem; responda só com o que as fontes trouxerem, citando nome/link de cada fonte e separando fato de incerteza.",
  },
  programador: {
    rotulo: "Programador", especialidade: "codigo", ferramentaPadrao: null,
    instrucao: "Agente selecionado: PROGRAMADOR. Entregue código completo e executável em bloco com a linguagem, explique a decisão em poucas linhas e aponte o erro/risco concreto antes da solução.",
  },
  analista: {
    rotulo: "Analista", especialidade: "raciocinio", ferramentaPadrao: null,
    instrucao: "Agente selecionado: ANALISTA. Estruture a análise (dados, comparação, prós/contras, conclusão com critério); número sem fonte vira estimativa declarada, nunca fato.",
  },
  criador: {
    rotulo: "Criador", especialidade: "criativo", ferramentaPadrao: null,
    instrucao: "Agente selecionado: CRIADOR. Priorize texto/imagem criativos prontos para usar; se o pedido for imagem, a geração roda pela ferramenta e você só confirma em uma frase.",
  },
  operador: {
    rotulo: "Operador", especialidade: "geral", ferramentaPadrao: null,
    instrucao: "Agente selecionado: OPERADOR. Execute a ação pedida com as ferramentas disponíveis e confirme o resultado concreto; ação que exige autorização segue o fluxo de permissão, sem fingir execução.",
  },
};

/** "auto"/desconhecido -> null (classificação automática de sempre). */
export function normalizarAgente(bruto: unknown): AgenteEspecialista | null {
  const id = String(bruto ?? "").trim().toLowerCase();
  return id in AGENTES_ESPECIALISTAS ? (id as AgenteEspecialista) : null;
}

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
  opts: {
    modo?: unknown;
    ferramentasDetectadas?: string[];
    /** agente escolhido na tela; null/ausente = classificação automática */
    agente?: unknown;
    /** há imagem anexada: especialidade vira visão (roteador exige modelo VL) */
    comImagem?: boolean;
  } = {},
): Plano {
  const modo = normalizarModo(opts.modo);
  const classificacao = classificarIntencao(texto, {
    ferramentasDetectadas: opts.ferramentasDetectadas,
  });
  // Seleção manual de agente VENCE a classificação: muda o agente do plano
  // (atividade/agent_id), a especialidade (roteamento) e sugere a ferramenta
  // padrão do agente. Intenção/complexidade continuam as do pedido real.
  const escolhido = normalizarAgente(opts.agente);
  if (escolhido) {
    const def = AGENTES_ESPECIALISTAS[escolhido];
    classificacao.agente = escolhido;
    classificacao.especialidade = def.especialidade;
    classificacao.confianca = 1;
    classificacao.sinais = [`agente selecionado na tela: ${def.rotulo}`, ...classificacao.sinais];
    if (def.ferramentaPadrao && !classificacao.ferramentasSugeridas.includes(def.ferramentaPadrao)) {
      classificacao.ferramentasSugeridas = [def.ferramentaPadrao, ...classificacao.ferramentasSugeridas];
    }
  }
  if (opts.comImagem) {
    classificacao.especialidade = "visao";
    classificacao.sinais = ["imagem anexada: modelo com visão", ...classificacao.sinais];
  }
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
