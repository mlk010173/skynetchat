/** Catalogo e logica de modelos — puro e testavel. */

const INFO = {
  "moonshotai/kimi-k3.1-pro": { short: "Kimi K3.1 Pro", tier: "topo", familia: "Moonshot" },
  "nvidia/nemotron-3-ultra-550b-a55b": { short: "Nemotron Ultra 550B", tier: "topo", familia: "NVIDIA" },
  "stepfun-ai/step-5-preview": { short: "Step-5 Preview", tier: "topo", familia: "StepFun" },
  "z-ai/glm-5.3-flash": { short: "GLM 5.3 Flash", tier: "medio", familia: "Z.ai" },
  "nvidia/nemotron-3.5-super-vl-120b-a12b": { short: "Nemotron 3.5 Super VL", tier: "topo", familia: "NVIDIA" },
  "minimaxai/minimax-m3.1-flash": { short: "MiniMax M3.1 Flash", tier: "medio", familia: "MiniMax" },
  "poolside/laguna-xs-2.1": { short: "Laguna XS (codigo)", tier: "medio", familia: "Poolside" },
  "qwen/qwen4-35b-a3b": { short: "Qwen4 35B", tier: "medio", familia: "Qwen" },
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": { short: "Nemotron Nano Omni", tier: "medio", familia: "NVIDIA" },
  "nvidia/nemotron-3.5-lightning-30b-a3b": { short: "Nemotron Lightning", tier: "leve", familia: "NVIDIA" },
  "nvidia/nemotron-3.5-bolt-e4b": { short: "Nemotron Bolt", tier: "leve", familia: "NVIDIA" },
};

export function parseModels(value) {
  if (!value) return [];
  const seen = new Set();
  const out = [];
  for (const raw of String(value).split(",")) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function labelFor(id) {
  if (id === "auto") return "Automático";
  if (id === "melhor") return "Máxima qualidade";
  if (Object.hasOwn(INFO, id)) return INFO[id].short;
  const tail = String(id).split("/").pop() ?? String(id);
  return tail.replace(/[-_]/g, " ").slice(0, 28);
}

export function tierFor(id) {
  return (Object.hasOwn(INFO, id) ? INFO[id].tier : null) ?? "medio";
}

export function familiaFor(id) {
  return (Object.hasOwn(INFO, id) ? INFO[id].familia : null) ?? "outro";
}

/** Modelos de reserva, na ordem em que o backend deve tentar. */
export const CATALOGO = Object.keys(INFO);

/**
 * Normaliza uma lista de modelos para ids: aceita strings e objetos
 * {id} do /models (antes join(",") virava "[object Object]"), ignora
 * lixo e duplicados. Entrada não-array vira [] (contrato defendido).
 */
export function idsDeModelos(all) {
  if (!Array.isArray(all)) return [];
  const vistos = new Set(); const saida = [];
  for (const bruto of all) {
    const id = typeof bruto === "string" ? bruto.trim()
      : bruto && typeof bruto === "object" && typeof bruto.id === "string" ? bruto.id.trim() : "";
    if (!id || vistos.has(id)) continue;
    vistos.add(id); saida.push(id);
  }
  return saida;
}

/** Modelo escolhido primeiro; os outros entram como reserva. */
export function orderModels(current, all) {
  const list = idsDeModelos(all);
  if (!current) return list;
  return [current, ...list.filter((m) => m !== current)];
}

/** Proximo modelo de reserva, ou null quando acabou. */
export function nextModel(current, all) {
  const list = chatModels(idsDeModelos(all));
  const i = list.indexOf(current);
  if (i === -1) return list.length ? list[0] : null;
  return i + 1 < list.length ? list[i + 1] : null;
}

/** Modelos que nao conversam (guardas/calibracao); fora do catalogo, mas filtrados se o backend os devolver. */
export const SEM_CHAT = new Set(["meta/llama-guard-4-12b", "nvidia/ising-calibration-1.5-31b"]);

/** Remove modelos que nao servem para conversa. */
export function chatModels(all) {
  return (all ?? []).filter((m) => typeof m === "string" && m && !SEM_CHAT.has(m));
}

/**
 * Fila de tentativas (legado/testável): escolhido primeiro, reserva depois.
 * "auto"/"melhor" nunca são tentativa da cadeia manual e objetos {id}
 * são normalizados. O cliente NÃO refaz esta cadeia (o roteador do
 * servidor já tenta a fila numa chamada só — agente 21 P1-1).
 */
export function fallbackChain(current, all) {
  const fila = orderModels(current, all)
    .filter((m) => !SEM_CHAT.has(m) && m !== "auto" && m !== "melhor");
  return fila.length ? fila : ["auto"];
}
