// SKYNET Agent Core · adaptadores de provedor (interface comum).
//
// NVIDIA e Pollinations funcionam de verdade via API compatível com OpenAI
// (chat/completions). Os demais provedores estão só PREPARADOS: a interface
// e o nome da variável de ambiente existem, mas sem credencial o adaptador
// se declara indisponível e nunca inventa chave. Nenhum segredo neste arquivo:
// a chave chega por parâmetro (quem lê o env é a edge function).

export interface MensagemChat {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface PedidoProvedor {
  modelo: string;
  mensagens: MensagemChat[];
  temperatura?: number;
  maxTokens?: number;
  sinal?: AbortSignal;
}

export interface RespostaProvedor {
  texto: string;
  modelo: string;
  provedor: string;
  uso?: { tokensEntrada?: number; tokensSaida?: number };
}

export interface ProvedorIA {
  id: string;
  /** true quando há credencial/rota para chamar de verdade */
  disponivel(): boolean;
  completar(pedido: PedidoProvedor): Promise<RespostaProvedor>;
}

export class ErroProvedor extends Error {
  status?: number;
  constructor(mensagem: string, status?: number) {
    super(mensagem);
    this.name = "ErroProvedor";
    this.status = status;
  }
}

type FetchFn = typeof fetch;

export interface OpcoesOpenAICompativel {
  id: string;
  baseUrl: string;
  /** chave já lida do env por quem chama; ausente = provedor indisponível (salvo semChave) */
  apiKey?: string;
  /** provedores públicos sem chave (ex.: Pollinations) */
  semChave?: boolean;
  fetchFn?: FetchFn;
  headersExtras?: Record<string, string>;
}

/** Adaptador genérico para qualquer API /chat/completions compatível com OpenAI. */
export function criarProvedorOpenAICompativel(opts: OpcoesOpenAICompativel): ProvedorIA {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? fetch;
  return {
    id: opts.id,
    disponivel: () => Boolean(opts.semChave || opts.apiKey),
    async completar(pedido) {
      if (!opts.semChave && !opts.apiKey) {
        throw new ErroProvedor(`provedor ${opts.id} sem credencial configurada`);
      }
      const r = await fetchFn(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
          ...(opts.headersExtras ?? {}),
        },
        body: JSON.stringify({
          model: pedido.modelo,
          messages: pedido.mensagens,
          ...(pedido.temperatura !== undefined ? { temperature: pedido.temperatura } : {}),
          ...(pedido.maxTokens !== undefined ? { max_tokens: pedido.maxTokens } : {}),
        }),
        signal: pedido.sinal,
      });
      if (!r.ok) {
        const texto = await r.text().catch(() => "");
        throw new ErroProvedor(`${opts.id} HTTP ${r.status}: ${texto.slice(0, 160)}`, r.status);
      }
      const data = await r.json().catch(() => null) as any;
      const texto = data?.choices?.[0]?.message?.content;
      if (typeof texto !== "string") {
        throw new ErroProvedor(`${opts.id} respondeu sem texto utilizável`, 502);
      }
      return {
        texto,
        modelo: typeof data?.model === "string" ? data.model : pedido.modelo,
        provedor: opts.id,
        uso: data?.usage
          ? { tokensEntrada: data.usage.prompt_tokens, tokensSaida: data.usage.completion_tokens }
          : undefined,
      };
    },
  };
}

/** NVIDIA NIM (integrate.api.nvidia.com) — provedor principal do SKYNETchat. */
export function criarProvedorNvidia(apiKey?: string, fetchFn?: FetchFn): ProvedorIA {
  return criarProvedorOpenAICompativel({
    id: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    apiKey,
    fetchFn,
  });
}

/** Pollinations (texto) — público, sem chave; entra como fallback. */
export function criarProvedorPollinations(fetchFn?: FetchFn): ProvedorIA {
  return criarProvedorOpenAICompativel({
    id: "pollinations",
    baseUrl: "https://text.pollinations.ai/openai",
    semChave: true,
    fetchFn,
  });
}

// ------------------------------------------------- provedores só preparados
export interface ProvedorPreparado {
  id: string;
  /** variável de ambiente que guardaria a chave (valor nunca no código) */
  keyEnv: string;
  baseUrl: string;
  /** false = API não é compatível com OpenAI; precisa de adaptador próprio */
  compativelOpenAI: boolean;
}

export const PROVEDORES_PREPARADOS: ProvedorPreparado[] = [
  { id: "openai", keyEnv: "OPENAI_API_KEY", baseUrl: "https://api.openai.com/v1", compativelOpenAI: true },
  { id: "groq", keyEnv: "GROQ_API_KEY", baseUrl: "https://api.groq.com/openai/v1", compativelOpenAI: true },
  { id: "openrouter", keyEnv: "OPENROUTER_API_KEY", baseUrl: "https://openrouter.ai/api/v1", compativelOpenAI: true },
  { id: "ollama", keyEnv: "OLLAMA_BASE_URL", baseUrl: "http://localhost:11434/v1", compativelOpenAI: true },
  { id: "anthropic", keyEnv: "ANTHROPIC_API_KEY", baseUrl: "https://api.anthropic.com/v1", compativelOpenAI: false },
  { id: "google", keyEnv: "GOOGLE_API_KEY", baseUrl: "https://generativelanguage.googleapis.com/v1beta", compativelOpenAI: false },
];

/**
 * Monta o adaptador de um provedor preparado. Sem chave (ou sem adaptador
 * próprio, no caso de APIs não compatíveis) ele existe mas se declara
 * indisponível — o roteador simplesmente não o escolhe.
 */
export function criarProvedorPreparado(
  id: string,
  lerEnv: (nome: string) => string | undefined,
  fetchFn?: FetchFn,
): ProvedorIA {
  const def = PROVEDORES_PREPARADOS.find((p) => p.id === id);
  if (!def) throw new ErroProvedor(`provedor desconhecido: ${id}`);
  if (!def.compativelOpenAI) {
    return {
      id: def.id,
      disponivel: () => false,
      completar: async () => {
        throw new ErroProvedor(
          `provedor ${def.id} preparado mas sem adaptador próprio (API não compatível com OpenAI); defina ${def.keyEnv} e implemente o adaptador`,
        );
      },
    };
  }
  const apiKey = def.id === "ollama" ? "ollama" : lerEnv(def.keyEnv);
  const baseUrl = def.id === "ollama" ? (lerEnv(def.keyEnv) ?? def.baseUrl) : def.baseUrl;
  return criarProvedorOpenAICompativel({ id: def.id, baseUrl, apiKey, fetchFn });
}
