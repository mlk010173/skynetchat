import { gravarLocal } from "./consentimento.js";
// SKYNET · configurações de inteligência (Automático / Leve / Máximo).
//
// Contrato com o backend (documentado em docs/CONTRATO-INTELIGENCIA.md):
// o chat recebe `modo` ("automatico" | "leve" | "maximo" | "especifico")
// junto do `model` que o roteador atual já entende:
//   automatico -> model "auto"   (roteador escolhe por saúde/latência)
//   maximo     -> model "melhor" (começa pelos tiers potente/raciocinio)
//   leve       -> id do modelo leve habilitado mais saudável do /models
//                 (tier "rapido"; sem nenhum, cai para "auto" e avisa)
//   especifico -> id escolhido na área avançada
// Assim a preferência vale já com o backend de hoje; quando a função chat
// passar a ler `modo`, nada muda no frontend.
//
// Nada aqui inventa disponibilidade: sem catálogo do /models, o modo leve
// degrada para "auto" com nota explícita, nunca finge um modelo.

export const CHAVE_INTELIGENCIA = "skynet-inteligencia";
// Seletor antigo 4.0/4.5 (removido da UI): a chave fica só para migrar quem
// já tinha escolhido — 4.0 era chat rápido (→ Leve), 4.5/4.5pro era o
// modelo forte com agente (→ Máximo). A chave antiga NÃO é apagada.
export const CHAVE_MODO_LEGADO = "skynet-modo";

export function modoDeLegado(valor) {
  const v = String(valor ?? "").trim().toLowerCase();
  if (v === "4.0") return "leve";
  if (v === "4.5" || v === "4.5pro") return "maximo";
  return null;
}

export const MODOS_INTELIGENCIA = [
  {
    id: "automatico",
    rotulo: "Automático",
    desc: "O roteador escolhe o melhor modelo agora, por saúde e latência.",
  },
  {
    id: "leve",
    rotulo: "Leve",
    desc: "Modelo rápido e econômico para pedidos simples; resposta em segundos.",
  },
  {
    id: "maximo",
    rotulo: "Máximo",
    desc: "Começa pelos modelos mais fortes; melhor qualidade, pode demorar mais.",
  },
];

const IDS = new Set([...MODOS_INTELIGENCIA.map((m) => m.id), "especifico"]);

export function normalizarModo(valor) {
  const v = String(valor ?? "").trim().toLowerCase();
  return IDS.has(v) ? v : "automatico";
}

export function lerModoInteligencia(storage = globalThis.localStorage) {
  try {
    const salvo = String(storage?.getItem(CHAVE_INTELIGENCIA) ?? "").trim().toLowerCase();
    if (IDS.has(salvo)) return salvo; // preferência atual sempre vence o legado
    // migração honesta: sem preferência nova, o 4.0/4.5 antigo vira o modo
    // equivalente e fica gravado na chave nova (a antiga permanece intacta).
    const migrado = modoDeLegado(storage?.getItem(CHAVE_MODO_LEGADO));
    if (migrado) {
      gravarLocal(CHAVE_INTELIGENCIA, migrado, storage);
      return migrado;
    }
    return "automatico";
  } catch {
    return "automatico"; // modo privado/sem storage: padrão honesto
  }
}

export function salvarModoInteligencia(modo, storage = globalThis.localStorage) {
  const limpo = normalizarModo(modo);
  try {
    gravarLocal(CHAVE_INTELIGENCIA, limpo, storage);
  } catch {
    /* segue só em memória */
  }
  return limpo;
}

const numero = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

/** Normaliza um item do /models (objeto) ou um id solto. */
export function normalizarModelo(bruto) {
  if (!bruto) return null;
  if (typeof bruto === "string") return { id: bruto, label: null, tier: null, emCooldown: false, latenciaMs: null, taxaSucesso: null };
  const id = String(bruto.id ?? bruto.modelo ?? "").trim();
  if (!id) return null;
  return {
    id,
    label: bruto.label ?? null,
    tier: bruto.tier ?? null,
    provider: bruto.provider ?? null,
    emCooldown: bruto.em_cooldown === true || bruto.emCooldown === true,
    latenciaMs: numero(bruto.latencia_ms ?? bruto.latenciaMs),
    taxaSucesso: numero(bruto.taxa_sucesso ?? bruto.taxaSucesso),
  };
}

export function normalizarCatalogo(resposta) {
  const lista = Array.isArray(resposta) ? resposta : resposta?.models;
  if (!Array.isArray(lista)) return [];
  const vistos = new Set();
  const saida = [];
  for (const bruto of lista) {
    const m = normalizarModelo(bruto);
    if (!m || vistos.has(m.id) || m.id === "auto" || m.id === "melhor") continue;
    vistos.add(m.id);
    saida.push(m);
  }
  return saida;
}

// tiers do backend (router.ts): rapido | equilibrado | potente | raciocinio.
// O catálogo local antigo usa leve/medio/topo; aceitamos os dois vocabulários.
const TIER_LEVE = new Set(["rapido", "leve"]);
const TIER_MEDIO = new Set(["equilibrado", "medio"]);

/** Melhor candidato: fora de cooldown, maior taxa de sucesso, menor latência. */
function melhorCandidato(candidatos) {
  const ordenados = [...candidatos].sort((a, b) => {
    if (a.emCooldown !== b.emCooldown) return a.emCooldown ? 1 : -1;
    const taxaA = a.taxaSucesso ?? -1;
    const taxaB = b.taxaSucesso ?? -1;
    if (taxaA !== taxaB) return taxaB - taxaA;
    const latA = a.latenciaMs ?? Number.POSITIVE_INFINITY;
    const latB = b.latenciaMs ?? Number.POSITIVE_INFINITY;
    return latA - latB;
  });
  return ordenados[0] ?? null;
}

/**
 * Modelo leve real a partir do catálogo do /models.
 * Devolve { id, degradado } — degradado=true quando não há leve habilitado
 * e a escolha caiu para um tier acima ou para o roteador ("auto").
 */
export function modeloLeve(catalogo) {
  const modelos = normalizarCatalogo(catalogo);
  const leves = modelos.filter((m) => TIER_LEVE.has(String(m.tier ?? "").toLowerCase()));
  const leve = melhorCandidato(leves);
  if (leve && !leve.emCooldown) return { id: leve.id, degradado: false };
  const medios = modelos.filter((m) => TIER_MEDIO.has(String(m.tier ?? "").toLowerCase()));
  const medio = melhorCandidato(medios);
  if (medio && !medio.emCooldown) return { id: medio.id, degradado: true };
  if (leve) return { id: leve.id, degradado: true }; // todos em cooldown: o roteador ainda tenta a fila
  return { id: "auto", degradado: true };
}

/**
 * Payload de inteligência para o chat: { modo, model, nota }.
 * `modeloEspecifico` só vale no modo "especifico" (área avançada).
 */
export function payloadInteligencia(modoBruto, catalogo, modeloEspecifico = null) {
  const modo = normalizarModo(modoBruto);
  if (modo === "maximo") return { modo, model: "melhor", nota: null };
  if (modo === "leve") {
    const leve = modeloLeve(catalogo);
    return {
      modo,
      model: leve.id,
      nota: leve.degradado
        ? "Nenhum modelo leve habilitado agora; usando a melhor alternativa disponível."
        : null,
    };
  }
  if (modo === "especifico" && modeloEspecifico && modeloEspecifico !== "auto" && modeloEspecifico !== "melhor") {
    return { modo, model: String(modeloEspecifico), nota: null };
  }
  return { modo: "automatico", model: "auto", nota: null };
}

/**
 * Linhas da área avançada: modelos habilitados (/models) cruzados com a
 * disponibilidade/uso medidos (/status). Campo ausente vira null ("sem
 * medição" na tela), nunca um número inventado.
 */
export function resumirModelosAvancado(respostaModels, respostaStatus) {
  const catalogo = normalizarCatalogo(respostaModels);
  const detalhe = Array.isArray(respostaStatus?.modelos?.detalhe) ? respostaStatus.modelos.detalhe : [];
  const porModelo = new Map(detalhe.map((d) => [String(d.modelo ?? ""), d]));
  const linhas = catalogo.map((m) => {
    const medido = porModelo.get(m.id) ?? null;
    const disponivel = m.emCooldown
      ? false
      : medido
        ? medido.ok === true && medido.em_espera !== true
        : null; // sem medição: disponibilidade desconhecida, não "online"
    return {
      ...m,
      disponivel,
      falhas: medido ? numero(medido.falhas) : null,
      latenciaMs: m.latenciaMs ?? (medido ? numero(medido.ms ?? medido.latencia_ms) : null),
      vistoEm: medido?.visto ?? null,
    };
  });
  const uso = respostaStatus?.uso_24h && typeof respostaStatus.uso_24h === "object"
    ? {
        chamadas: numero(respostaStatus.uso_24h.chamadas_api),
        erros: numero(respostaStatus.uso_24h.erros),
        taxaErro: numero(respostaStatus.uso_24h.taxa_erro),
      }
    : null;
  return {
    linhas,
    uso24h: uso,
    medidos: numero(respostaStatus?.modelos?.medidos),
    saudaveis: numero(respostaStatus?.modelos?.saudaveis),
    aiConfigurada: respostaModels?.ai_configured === true,
    verificadoEm: respostaStatus?.verificado_em ?? null,
  };
}

/**
 * Resumo honesto de fallback para a tela: só existe quando o servidor
 * informou o modelo usado E (houve mais de uma tentativa OU o usado difere
 * de um pedido específico). Pedido "auto"/"melhor" não é modelo, então
 * trocar dele para um id real não é fallback. Tentativas vêm do evento
 * "modelo" como "id" ou "id!" (falhou). Sem dado do servidor: null.
 */
export function resumoFallback({ modeloPedido, modeloUsado, tentativas } = {}) {
  const usado = String(modeloUsado ?? "").trim();
  if (!usado || usado === "auto" || usado === "melhor") return null;
  const lista = (Array.isArray(tentativas) ? tentativas : [])
    .map((t) => String(t ?? "").trim()).filter(Boolean);
  const falharam = lista.filter((t) => t.endsWith("!")).map((t) => t.slice(0, -1));
  const pedido = String(modeloPedido ?? "").trim();
  const trocouDoPedido = pedido && pedido !== "auto" && pedido !== "melhor" && pedido !== usado;
  if (!falharam.length && lista.length <= 1 && !trocouDoPedido) return null;
  return { usado, falharam, total: Math.max(lista.length, falharam.length + 1) };
}
