// Núcleo PURO da geração de mídia (imagem/vídeo): monta prompts e payloads
// oficiais dos provedores sem rede, para poder ser testado isolado.
// Usado por supabase/functions/imagem e supabase/functions/video.
import {
  aspectoValido,
  chipsDeAtributos,
  dimensoes,
  extrairAtributos,
  montarPromptFinal,
  negativos,
  passosPorQualidade,
  qualidadeValida,
} from "./prompt-imagem.ts";

export type PromptPreparado = {
  /** prompt final enviado ao provedor (enriquecido, ou o cru no fallback) */
  final: string;
  /** prompt negativo (só para provedores que aceitam) */
  negativo: string;
  /** chips PT-BR dos atributos detectados, para a interface */
  atributos: string[];
  aspecto: string;
  qualidade: string;
  /** true quando o enriquecimento falhou e o prompt cru foi usado */
  fallback: boolean;
};

/**
 * Enriquece o pedido com _shared/prompt-imagem.ts (contagens, cores, fundo,
 * estilo e proibições viram reforços explícitos). Fallback seguro: qualquer
 * falha — ou resultado vazio — devolve o prompt original intacto; gerar com
 * o prompt cru é sempre melhor do que não gerar.
 */
export function prepararPrompt(
  prompt: string,
  opcoes: { aspecto?: string; qualidade?: string } = {},
): PromptPreparado {
  const cru = String(prompt ?? "").trim();
  const aspecto = aspectoValido(opcoes.aspecto);
  const qualidade = qualidadeValida(opcoes.qualidade);
  try {
    const atributos = extrairAtributos(cru);
    const final = montarPromptFinal(cru, atributos, { aspecto, qualidade });
    if (!final.trim()) throw new Error("prompt final vazio");
    return {
      final,
      negativo: negativos(atributos, { qualidade }),
      atributos: chipsDeAtributos(atributos),
      aspecto,
      qualidade,
      fallback: false,
    };
  } catch {
    return { final: cru, negativo: "", atributos: [], aspecto, qualidade, fallback: true };
  }
}

// ------------------------------------------------------------------ imagem

export const MODELOS_IMAGEM: Record<string, string> = {
  flux2: "black-forest-labs/flux.2-klein-4b",
  flux3: "black-forest-labs/flux-3-image-klein",
  fluxdev: "black-forest-labs/flux.1-dev",
  fluxschnell: "black-forest-labs/flux.1-schnell",
};

/**
 * Dimensões oficiais do flux.2-klein-4b na NVIDIA: width/height só aceitam o
 * enum 768·832·896·960·1024·1088·1152·1216·1280·1344 (API reference em
 * build.nvidia.com/black-forest-labs/flux_2-klein-4b/apireference). Cada
 * aspecto usa o par do enum mais próximo da proporção pedida — 4:3 e 3:4 são
 * exatos (1280×960); 16:9/9:16 usam 1344×768 (≈1,75, o mais perto de 1,78
 * que o enum permite; 1280×720 não existe no enum).
 */
const DIMENSOES_FLUX2: Record<string, [number, number]> = {
  "1:1": [1024, 1024],
  "16:9": [1344, 768],
  "9:16": [768, 1344],
  "4:3": [1280, 960],
  "3:4": [960, 1280],
};

export function dimensoesFlux2(aspecto?: string): { width: number; height: number } {
  const [width, height] = DIMENSOES_FLUX2[aspectoValido(aspecto)];
  return { width, height };
}

function passosValidos(pedidos: unknown, padrao: number, maximo: number): number {
  const n = Number(pedidos);
  if (Number.isFinite(n) && n > 0) return Math.min(Math.max(Math.round(n), 1), maximo);
  return Math.min(padrao, maximo);
}

/**
 * Payload NVIDIA genai por modelo. O flux2 agora recebe width/height do enum
 * oficial + steps (1–4, teto do modelo) — antes ia só {prompt} e o aspecto
 * era ignorado (saía sempre quadrado). Nada de mode/aspect_ratio/cfg_scale:
 * fora do contrato mínimo documentado, esses campos só arriscam 422.
 */
export function corpoImagemNvidia(
  modeloId: string,
  promptFinal: string,
  opcoes: { aspecto?: string; qualidade?: string; steps?: unknown } = {},
): Record<string, unknown> {
  const aspecto = aspectoValido(opcoes.aspecto);
  if (modeloId === MODELOS_IMAGEM.flux2) {
    const { width, height } = dimensoesFlux2(aspecto);
    // passosPorQualidade dá 4/20/30; o flux2 é destilado e aceita no máx. 4.
    const steps = passosValidos(opcoes.steps, passosPorQualidade(opcoes.qualidade), 4);
    return { prompt: promptFinal, width, height, steps };
  }
  const { largura: width, altura: height } = dimensoes(aspecto);
  const padrao = modeloId === MODELOS_IMAGEM.fluxschnell ? 4 : passosPorQualidade(opcoes.qualidade);
  const steps = passosValidos(opcoes.steps, padrao, 50);
  return { prompt: promptFinal, width, height, steps };
}

// ------------------------------------------------------------------ vídeo

export const MODELO_VIDEO = "nvidia/cosmos3-nano";
/** Rota documentada no model card/API reference do Cosmos3 Nano (build.nvidia.com). */
export const URL_VIDEO_NVIDIA = "https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano";

const RESOLUCOES_COSMOS = new Set([
  "256", "256_16_9", "256_1_1", "256_9_16", "256_4_3", "256_3_4",
  "480", "480_16_9", "480_1_1", "480_9_16", "480_4_3", "480_3_4",
  "720", "720_16_9", "720_1_1", "720_9_16", "720_4_3", "720_3_4",
]);

/** "16:9" + "720" -> "720_16_9" (enum oficial do Cosmos3); inválido cai em 480_16_9. */
export function resolucaoCosmos(aspecto?: string, base?: string): string {
  const b = ["256", "480", "720"].includes(String(base ?? "")) ? String(base) : "480";
  const r = `${b}_${aspectoValido(aspecto ?? "16:9").replace(":", "_")}`;
  return RESOLUCOES_COSMOS.has(r) ? r : "480_16_9";
}

function inteiroEntre(valor: unknown, padrao: number, min: number, max: number): number {
  const n = Number(valor);
  if (!Number.isFinite(n) || n <= 0) return padrao;
  return Math.min(Math.max(Math.round(n), min), max);
}

/**
 * Payload text2video do Cosmos3 Nano conforme a API reference pública:
 * model_mode + prompt obrigatórios; resolution no enum; num_frames/fps/
 * num_inference_steps dentro dos limites documentados (steps 1–100, fps
 * 1–60). Defaults curtos de propósito (49 frames ≈ 2s a 24fps, 480p): vídeo
 * é caro/lento e a conta pode nem ter o endpoint provisionado.
 */
export function corpoVideoCosmos(
  promptFinal: string,
  opcoes: {
    aspecto?: string;
    resolucao?: string;
    frames?: unknown;
    fps?: unknown;
    steps?: unknown;
    negativo?: string;
  } = {},
): Record<string, unknown> {
  const corpo: Record<string, unknown> = {
    model_mode: "text2video",
    prompt: promptFinal,
    resolution: resolucaoCosmos(opcoes.aspecto, opcoes.resolucao),
    num_frames: inteiroEntre(opcoes.frames, 49, 9, 189),
    fps: inteiroEntre(opcoes.fps, 24, 1, 60),
    num_inference_steps: inteiroEntre(opcoes.steps, 35, 1, 100),
  };
  const negativo = String(opcoes.negativo ?? "").trim();
  if (negativo) corpo.negative_prompt = negativo.slice(0, 600);
  return corpo;
}

export type ErroVideo = { status: number; codigo: string; mensagem: string };

/**
 * Traduz a resposta da NVIDIA em erro honesto para o cliente. Em especial o
 * 404 conhecido do Cosmos3 Nano: o endpoint é documentado no catálogo
 * público, mas contas sem provisionamento do modelo recebem "404 page not
 * found" (relatos no fórum de desenvolvedores da NVIDIA) — isso NÃO é prompt
 * inválido nem sucesso parcial, é falta de acesso da conta.
 */
export function classificarErroVideo(statusHttp: number): ErroVideo {
  if (statusHttp === 401 || statusHttp === 403) {
    return {
      status: 503,
      codigo: "sem_acesso",
      mensagem: "A chave NVIDIA do servidor não tem acesso ao Cosmos3 Nano (vídeo). Falta provisionar o modelo na conta/build.nvidia.com.",
    };
  }
  if (statusHttp === 404) {
    return {
      status: 503,
      codigo: "endpoint_nao_provisionado",
      mensagem: "O endpoint de vídeo Cosmos3 Nano é documentado pela NVIDIA, mas não está provisionado para esta conta (a NVIDIA respondeu 404). Falta liberar o modelo na conta; nenhum vídeo foi gerado.",
    };
  }
  if (statusHttp === 400 || statusHttp === 422) {
    return {
      status: 422,
      codigo: "pedido_recusado",
      mensagem: "A NVIDIA recusou o pedido de vídeo (prompt inválido ou filtro de segurança). Ajuste a descrição e tente de novo.",
    };
  }
  if (statusHttp === 402 || statusHttp === 429) {
    return {
      status: 429,
      codigo: "limite_provedor",
      mensagem: "Limite de uso da NVIDIA atingido para vídeo. Tente de novo em alguns minutos.",
    };
  }
  if (statusHttp === 408 || statusHttp === 504) {
    return {
      status: 504,
      codigo: "timeout_provedor",
      mensagem: "A NVIDIA demorou demais para gerar o vídeo. Tente um prompt mais simples ou de novo em instantes.",
    };
  }
  return {
    status: 502,
    codigo: "falha_provedor",
    mensagem: `A geração de vídeo falhou no provedor (HTTP ${statusHttp}). Nenhum vídeo foi gerado.`,
  };
}

// ------------------------------------------------------- honestidade de mídia
// 200 do provedor não é sucesso até o artefato ser conferido: imagem
// filtrada (finishReason CONTENT_FILTERED), base64 de placeholder/erro ou
// "mp4" que não é MP4 já viraram ok:true com data_url quebrado. As funções
// abaixo são puras e decidem pelo conteúdo, não pelo status HTTP.

export type ErroMidia = { status: number; codigo: string; mensagem: string };

/** Erro de imagem NVIDIA -> erro honesto (mesmo vocabulário do vídeo). */
export function classificarErroImagem(statusHttp: number): ErroMidia {
  if (statusHttp === 401 || statusHttp === 403) {
    return {
      status: 503,
      codigo: "sem_acesso",
      mensagem: "A chave NVIDIA do servidor não tem acesso ao gerador de imagem. Falta provisionar o modelo na conta/build.nvidia.com.",
    };
  }
  if (statusHttp === 404) {
    return {
      status: 503,
      codigo: "endpoint_nao_provisionado",
      mensagem: "O modelo de imagem pedido não está provisionado para esta conta NVIDIA (a NVIDIA respondeu 404). Nenhuma imagem foi gerada por ela.",
    };
  }
  if (statusHttp === 400 || statusHttp === 422) {
    return {
      status: 422,
      codigo: "pedido_recusado",
      mensagem: "A NVIDIA recusou o pedido de imagem (prompt inválido ou filtro de segurança). Ajuste a descrição e tente de novo.",
    };
  }
  if (statusHttp === 402 || statusHttp === 429) {
    return {
      status: 429,
      codigo: "limite_provedor",
      mensagem: "Limite de uso da NVIDIA atingido para imagem. Tente de novo em alguns minutos.",
    };
  }
  if (statusHttp === 408 || statusHttp === 504) {
    return {
      status: 504,
      codigo: "timeout_provedor",
      mensagem: "A NVIDIA demorou demais para gerar a imagem. Tente de novo em instantes.",
    };
  }
  return {
    status: 502,
    codigo: "falha_provedor",
    mensagem: `A geração de imagem falhou no provedor (HTTP ${statusHttp}). Nenhuma imagem foi gerada por ela.`,
  };
}

/** Primeiros bytes de um base64 (sem decodificar o artefato inteiro). */
function cabecaBase64(b64: string, bytes = 16): number[] {
  const limpo = String(b64 ?? "").replace(/\s/g, "");
  if (limpo.length < 24) return [];
  try {
    const bin = atob(limpo.slice(0, Math.ceil(bytes / 3) * 4));
    return [...bin.slice(0, bytes)].map((c) => c.charCodeAt(0));
  } catch {
    return [];
  }
}

/** Formato real pelos magic bytes — nunca pelo que o provedor alega. */
export function formatoDeBase64(b64: string): "jpeg" | "png" | "webp" | "mp4" | null {
  const b = cabecaBase64(b64);
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (String.fromCharCode(...b.slice(0, 4)) === "RIFF" &&
      String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "webp";
  if (String.fromCharCode(...b.slice(4, 8)) === "ftyp") return "mp4";
  return null;
}

export type ArtefatoImagem =
  | { ok: true; base64: string; formato: "jpeg" | "png" | "webp"; seed: unknown }
  | { ok: false; codigo: string; mensagem: string };

/**
 * Confere a resposta genai da NVIDIA: finishReason de filtro/erro e
 * base64 que não é imagem de verdade NÃO são sucesso (antes qualquer
 * artifacts[0].base64 virava ok:true formato:"jpeg" mesmo sendo PNG,
 * placeholder ou imagem filtrada).
 */
export function validarArtefatoImagem(resposta: unknown): ArtefatoImagem {
  const artefato = (resposta as any)?.artifacts?.[0];
  const finish = String(artefato?.finishReason ?? artefato?.finish_reason ?? "").toUpperCase();
  if (finish && finish !== "SUCCESS") {
    return {
      ok: false,
      codigo: finish.includes("FILTER") ? "conteudo_filtrado" : "falha_provedor",
      mensagem: finish.includes("FILTER")
        ? "A NVIDIA filtrou a imagem gerada (filtro de segurança). Ajuste a descrição e tente de novo."
        : `A NVIDIA não concluiu a imagem (${finish}). Nenhuma imagem foi gerada por ela.`,
    };
  }
  const base64 = typeof artefato?.base64 === "string" ? artefato.base64 : "";
  const formato = formatoDeBase64(base64);
  if (base64.length < 1000 || !formato || formato === "mp4") {
    return {
      ok: false,
      codigo: "resposta_sem_imagem",
      mensagem: "A NVIDIA respondeu sem imagem válida. Nenhuma imagem foi gerada por ela.",
    };
  }
  return { ok: true, base64, formato, seed: artefato?.seed ?? null };
}

/** b64_video só é vídeo se for MP4 de verdade (caixa ftyp), não só longo. */
export function validarVideoBase64(b64: unknown): boolean {
  return typeof b64 === "string" && b64.length > 1000 && formatoDeBase64(b64) === "mp4";
}

/** formato a partir do content-type real (Pollinations nem sempre é jpeg). */
export function formatoDeContentType(tipo: string): string {
  const t = String(tipo ?? "").toLowerCase();
  if (t.includes("png")) return "png";
  if (t.includes("webp")) return "webp";
  if (t.includes("gif")) return "gif";
  return "jpeg";
}
