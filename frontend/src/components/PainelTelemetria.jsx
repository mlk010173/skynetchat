// Painel de telemetria (Devtool): latência real da consulta `status`, histórico
// local + do backend, Web Vitals/FPS/memória deste navegador, teste de
// internet SOB DEMANDA (nunca automático, para não gastar dados) e o bloco
// `telemetria` que o backend pode trazer em api("status").
//
// Honestidade: campo ausente vira "Não medido"/"sem dado", nunca um valor
// inventado. As funções de ../telemetria.js são chamadas de forma defensiva e
// as respostas normalizadas aqui, porque o contrato garante os nomes
// exportados, não cada formato interno.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, API, getSession, SUPA_ANON } from "../lib.js";
import { SecaoDropdown } from "./Dropdown.jsx";
import { aoMudarConsentimento, permitido } from "../consentimento.js";
import { formatarMs } from "../painel-saude.js";
import {
  criarColetorTelemetria,
  medirPing,
  medirDownload,
  medirUpload,
  resumirAmostras,
  diagnosticarLocal,
} from "../telemetria.js";
import { decidirOtimizacao } from "../telemetria-otimizacao.js";
import { cartoesPerformance, derivarAlertas, estadoGeral } from "../diagnostico.js";
import "./PainelTelemetria.css";

/** Acima disto a latência da consulta status é tratada como elevada. */
export const LIMIAR_LATENCIA_ELEVADA_MS = 2000;
const LIMITE_HISTORICO = 60;

// ---------------------------------------------------------------------------
// Helpers puros (exportados para teste)
// ---------------------------------------------------------------------------

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const primeiroNumero = (obj, chaves) => {
  if (!obj || typeof obj !== "object") return null;
  for (const c of chaves) {
    const n = num(obj[c]);
    if (n !== null) return n;
  }
  return null;
};

const texto = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

export const formatarMbps = (v) => {
  const n = num(v);
  return n === null ? "Não medido" : `${n.toLocaleString("pt-BR", { maximumFractionDigits: 2 })} Mbps`;
};

export const formatarBytes = (v) => {
  const n = num(v);
  if (n === null) return "Não medido";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} KB`;
  return `${(n / 1024 ** 2).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} MB`;
};

export const formatarPct = (v) => {
  const n = num(v);
  if (n === null) return "Não medido";
  // aceita fração (0..1) ou percentual já calculado (0..100)
  const pct = n <= 1 ? n * 100 : n;
  return `${pct.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`;
};

/** Percentil local (fallback honesto quando resumirAmostras não devolve). */
export function percentilLocal(valores, p) {
  const ordenados = (Array.isArray(valores) ? valores : [])
    .map(num)
    .filter((n) => n !== null)
    .sort((a, b) => a - b);
  if (!ordenados.length) return null;
  const idx = Math.min(ordenados.length - 1, Math.max(0, Math.ceil((p / 100) * ordenados.length) - 1));
  return ordenados[idx];
}

/**
 * Normaliza o resumo de amostras: tenta resumirAmostras (contrato) com
 * números e depois com objetos {ms}; se nada utilizável voltar, calcula os
 * percentis das amostras reais recebidas.
 */
export function normalizarResumoAmostras(amostras, resumir = resumirAmostras) {
  const valores = (Array.isArray(amostras) ? amostras : [])
    .map((a) => (typeof a === "object" && a !== null ? primeiroNumero(a, ["ms", "latencia_ms", "valor"]) : num(a)))
    .filter((n) => n !== null);
  let bruto = null;
  if (typeof resumir === "function" && valores.length) {
    try { bruto = resumir(valores); } catch { bruto = null; }
    if (!bruto || typeof bruto !== "object") {
      try { bruto = resumir(valores.map((ms) => ({ ms }))); } catch { bruto = null; }
    }
  }
  const percentis = bruto?.percentis && typeof bruto.percentis === "object" ? bruto.percentis : bruto;
  const p50 = primeiroNumero(percentis, ["p50", "p50_ms", "mediana", "mediana_ms"]) ?? percentilLocal(valores, 50);
  const p95 = primeiroNumero(percentis, ["p95", "p95_ms"]) ?? percentilLocal(valores, 95);
  const p99 = primeiroNumero(percentis, ["p99", "p99_ms"]) ?? percentilLocal(valores, 99);
  return {
    total: primeiroNumero(bruto, ["total", "amostras", "quantidade"]) ?? valores.length,
    p50, p95, p99,
    minimo: primeiroNumero(bruto, ["minimo", "min", "min_ms"]) ?? (valores.length ? Math.min(...valores) : null),
    maximo: primeiroNumero(bruto, ["maximo", "max", "max_ms"]) ?? (valores.length ? Math.max(...valores) : null),
    sucesso: primeiroNumero(bruto, ["sucesso", "sucessos", "ok"]),
    erros: primeiroNumero(bruto, ["erros", "falhas", "erro"]),
    taxaSucesso: primeiroNumero(bruto, ["taxa_sucesso", "taxaSucesso", "sucesso_pct"]),
  };
}

/** Intervalo do próximo polling: sucesso rápido espaça, falha faz backoff. */
export function proximoIntervaloMs({ falhasConsecutivas = 0, latenciaMs = null } = {}) {
  if (falhasConsecutivas > 0) return Math.min(60000, 5000 * 2 ** (falhasConsecutivas - 1));
  if (num(latenciaMs) !== null && latenciaMs >= LIMIAR_LATENCIA_ELEVADA_MS) return 15000;
  return 30000;
}

/** Mensagem principal, sempre derivada do estado real da última consulta. */
export function mensagemPrincipal({ verificando = false, temDados = false, erro = "", latenciaMs = null, degradado = false } = {}) {
  if (erro) return "Tentando restabelecer conexão";
  if (verificando && !temDados) return "Verificando conexão";
  if (degradado) return "Degradação detectada";
  if (num(latenciaMs) !== null && latenciaMs >= LIMIAR_LATENCIA_ELEVADA_MS) return "Latência elevada";
  if (temDados) return "Servidor operacional";
  return "Verificando conexão";
}

/** Pontos de um sparkline SVG a partir de valores reais (0 ou 1 valor = ""). */
export function pontosSparkline(valores, largura = 260, altura = 64, margem = 4) {
  const vs = (Array.isArray(valores) ? valores : []).map(num).filter((n) => n !== null);
  if (vs.length < 2) return "";
  const min = Math.min(...vs);
  const max = Math.max(...vs);
  const faixa = max - min || 1;
  return vs
    .map((v, i) => {
      const x = margem + (i / (vs.length - 1)) * (largura - margem * 2);
      const y = altura - margem - ((v - min) / faixa) * (altura - margem * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

/**
 * Mescla histórico deduplicando por instante+valor, ordenando por instante
 * (eixo do gráfico cronológico) e descartando ponto no futuro além da
 * tolerância de relógio — ponto futuro é erro de relógio, não medição.
 */
export function mesclarHistorico(atual, novos, limite = LIMITE_HISTORICO, agoraMs = Date.now()) {
  const mapa = new Map();
  for (const item of [...(Array.isArray(atual) ? atual : []), ...(Array.isArray(novos) ? novos : [])]) {
    const ms = typeof item === "object" && item !== null
      ? primeiroNumero(item, ["ms", "latencia_ms", "p95_ms", "media_ms", "valor"])
      : num(item);
    if (ms === null) continue;
    const em = (typeof item === "object" && item !== null && (texto(item.em) || texto(item.hora) || texto(item.quando) || texto(item.timestamp) || texto(item.criado_em))) || "";
    const t = em ? Date.parse(em) : NaN;
    if (Number.isFinite(t) && Number.isFinite(agoraMs) && t > agoraMs + 5 * 60 * 1000) continue;
    mapa.set(`${em}|${ms}`, { em: em || null, ms });
  }
  const ordenado = [...mapa.values()].sort((a, b) => {
    const ta = a.em ? Date.parse(a.em) : NaN;
    const tb = b.em ? Date.parse(b.em) : NaN;
    if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
    if (Number.isFinite(ta)) return -1;
    if (Number.isFinite(tb)) return 1;
    return 0;
  });
  return ordenado.slice(-limite);
}

// --- normalização do bloco telemetria do backend ---------------------------

const comoLista = (v) => {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") {
    for (const chave of ["itens", "lista", "ativos", "recentes", "detalhe", "rotas", "servicos", "modelos"]) {
      if (Array.isArray(v[chave])) return v[chave];
    }
    // mapa nome -> objeto vira lista com o nome injetado
    const entradas = Object.entries(v).filter(([, valor]) => valor && typeof valor === "object");
    if (entradas.length) return entradas.map(([nome, valor]) => ({ nome, ...valor }));
  }
  return [];
};

const estadoDe = (item) => {
  const bruto = texto(item?.estado) || texto(item?.status) || texto(item?.saude);
  if (bruto) {
    const b = bruto.toLowerCase();
    if (["ok", "online", "operacional", "saudavel", "saudável", "ativo"].includes(b)) return "ok";
    if (["alerta", "atencao", "atenção", "degradado", "lento"].includes(b)) return "alerta";
    if (["falha", "erro", "offline", "fora", "indisponivel", "indisponível"].includes(b)) return "falha";
  }
  if (item?.ok === true) return "ok";
  if (item?.ok === false) return "falha";
  return "desconhecido";
};

export function normalizarServicos(status) {
  const lista = comoLista(status?.telemetria?.servicos ?? status?.servicos);
  if (lista.length) {
    return lista.map((s, i) => ({
      id: String(s.id ?? s.nome ?? s.servico ?? i),
      nome: String(s.nome ?? s.servico ?? s.id ?? `serviço ${i + 1}`),
      estado: estadoDe(s),
      ms: (() => { const v = primeiroNumero(s, ["ms", "latencia_ms", "p95_ms", "resposta_ms"]); return v !== null && v > 0 ? v : null; })(),
      detalhe: texto(s.detalhe) || texto(s.mensagem) || texto(s.erro)
        || (num(s.status) !== null ? `HTTP ${s.status}` : null),
      medidoEm: texto(s.medido_em) || texto(s.medidoEm) || null,
    }));
  }
  // Sem bloco novo: reaproveita o que `status` já expõe hoje, sem inventar.
  const servicos = [];
  if (status?.banco) {
    servicos.push({
      id: "supabase", nome: "Supabase (banco + funções)",
      estado: status.banco === "ok" ? "ok" : "falha",
      ms: num(status.resposta_ms),
      detalhe: status.banco === "ok" ? "banco respondeu" : `banco: ${status.banco}`,
    });
  }
  for (const item of Array.isArray(status?.integracoes) ? status.integracoes : []) {
    servicos.push({
      id: String(item.motor ?? servicos.length),
      nome: String(item.motor ?? "integração"),
      estado: estadoDe(item),
      ms: num(item.ms) !== null && num(item.ms) > 0 ? num(item.ms) : null,
      detalhe: item.ok ? "respondeu" : (texto(item.erro) || "sem resposta"),
    });
  }
  return servicos;
}

export function normalizarApiTelemetria(status) {
  const apiTel = status?.telemetria?.api;
  const fonte = apiTel && typeof apiTel === "object" && !Array.isArray(apiTel) ? apiTel : null;
  const rotas = comoLista(fonte?.por_rota ?? apiTel).map((r, i) => ({
    id: String(r.rota ?? r.nome ?? r.id ?? i),
    nome: String(r.rota ?? r.nome ?? r.id ?? `rota ${i + 1}`),
    chamadas: primeiroNumero(r, ["chamadas", "total", "requisicoes"]),
    sucesso: primeiroNumero(r, ["sucesso", "sucessos", "ok"]),
    erros: primeiroNumero(r, ["erros", "falhas"]),
    p50: primeiroNumero(r.latencia, ["p50_ms"]) ?? primeiroNumero(r, ["p50", "p50_ms"]),
    p95: primeiroNumero(r.latencia, ["p95_ms"]) ?? primeiroNumero(r, ["p95", "p95_ms", "latencia_ms", "ms"]),
    p99: primeiroNumero(r.latencia, ["p99_ms"]) ?? primeiroNumero(r, ["p99", "p99_ms"]),
  }));
  const uso = status?.uso_24h && typeof status.uso_24h === "object" ? status.uso_24h : null;
  return {
    temBloco: Boolean(apiTel),
    naoMedidoMotivo: fonte?.medido === false ? (texto(fonte.motivo) || "fonte não medida") : null,
    truncadoPossivel: fonte?.truncado_possivel === true,
    total: primeiroNumero(fonte, ["total", "chamadas", "requisicoes"]) ?? num(uso?.chamadas_api),
    sucesso: primeiroNumero(fonte, ["sucesso", "sucessos", "ok"]),
    erros: primeiroNumero(fonte, ["erros", "falhas"]) ?? num(uso?.erros),
    taxaSucesso: (num(fonte?.sucesso_pct) !== null ? fonte.sucesso_pct / 100 : null)
      ?? primeiroNumero(fonte, ["taxa_sucesso", "taxaSucesso"])
      ?? (num(fonte?.taxa_erro) !== null ? 1 - fonte.taxa_erro : null)
      ?? (num(uso?.taxa_erro) !== null ? 1 - uso.taxa_erro : null),
    p50: primeiroNumero(fonte?.latencia, ["p50_ms"]) ?? primeiroNumero(fonte, ["p50", "p50_ms"]),
    p95: primeiroNumero(fonte?.latencia, ["p95_ms"]) ?? primeiroNumero(fonte, ["p95", "p95_ms"]),
    p99: primeiroNumero(fonte?.latencia, ["p99_ms"]) ?? primeiroNumero(fonte, ["p99", "p99_ms"]),
    historico: mesclarHistorico([], comoLista(
      fonte?.historico_horario ?? fonte?.historico ?? fonte?.serie ?? status?.telemetria?.historico,
    )),
    rotas,
  };
}

export function normalizarModelosUso(status) {
  const blocoModelos = status?.telemetria?.modelos_uso ?? status?.telemetria?.modelos;
  const lista = comoLista(blocoModelos?.por_modelo ?? blocoModelos);
  if (lista.length) {
    return lista.map((m, i) => ({
      id: String(m.modelo ?? m.nome ?? m.id ?? i),
      nome: String(m.modelo ?? m.nome ?? m.id ?? `modelo ${i + 1}`),
      chamadas: primeiroNumero(m, ["chamadas", "execucoes", "total", "usos", "requisicoes"]),
      sucesso: primeiroNumero(m, ["sucesso", "sucessos", "ok"]),
      erros: primeiroNumero(m, ["erros", "falhas", "falhas_saude"]),
      ms: primeiroNumero(m.latencia, ["p95_ms", "p50_ms"])
        ?? primeiroNumero(m, ["p95_ms", "latencia_ms", "ms", "p50_ms", "media_ms"]),
      detalhe: texto(m.detalhe) || (m.em_cooldown || m.em_espera ? "em cooldown" : null),
    }));
  }
  return (Array.isArray(status?.modelos?.detalhe) ? status.modelos.detalhe : []).map((m, i) => ({
    id: String(m.modelo ?? i),
    nome: String(m.modelo ?? `modelo ${i + 1}`),
    chamadas: null,
    sucesso: null,
    erros: num(m.falhas),
    ms: (() => { const v = primeiroNumero(m, ["latencia_ms", "ms"]); return v !== null && v > 0 ? v : null; })(),
    detalhe: m.em_espera ? "em cooldown" : null,
  }));
}

export function normalizarIncidentes(status) {
  const bruto = status?.telemetria?.incidentes ?? status?.incidentes;
  return {
    temBloco: bruto !== undefined && bruto !== null,
    itens: comoLista(bruto).map((inc, i) => ({
      id: String(inc.id ?? i),
      titulo: String(inc.titulo ?? inc.nome ?? inc.descricao ?? inc.mensagem ?? `incidente ${i + 1}`),
      severidade: texto(inc.severidade) || texto(inc.nivel) || null,
      estado: texto(inc.estado) || texto(inc.status) || null,
      em: texto(inc.em) || texto(inc.medido_em) || texto(inc.inicio) || texto(inc.criado_em) || texto(inc.quando) || null,
      detalhe: texto(inc.detalhe) || (texto(inc.descricao) && inc.titulo ? texto(inc.descricao) : null),
    })),
  };
}

export function normalizarDiagnostico(bruto) {
  if (!bruto) return { nivel: null, resumo: null, mensagens: [], sugestoes: [] };
  if (typeof bruto === "string") return { nivel: null, resumo: bruto, mensagens: [], sugestoes: [] };
  if (Array.isArray(bruto)) {
    return {
      nivel: bruto.some((m) => ["critica", "alta"].includes(texto(m?.severidade) ?? "")) ? "falha"
        : bruto.length ? "alerta" : null,
      resumo: null,
      mensagens: bruto.map((m) => texto(m)
        || [texto(m?.titulo), texto(m?.causa) || texto(m?.mensagem) || texto(m?.texto)].filter(Boolean).join(" — ")
        || null).filter(Boolean),
      sugestoes: bruto.map((m) => texto(m?.sugestao)).filter(Boolean),
    };
  }
  const listaTexto = (v) => comoLista(v).map((m) => texto(m) || texto(m?.mensagem) || texto(m?.texto) || texto(m?.sugestao)).filter(Boolean);
  return {
    nivel: texto(bruto.nivel) || texto(bruto.estado) || texto(bruto.status) || null,
    resumo: texto(bruto.resumo) || texto(bruto.mensagem) || texto(bruto.descricao) || null,
    mensagens: listaTexto(bruto.mensagens ?? bruto.evidencias ?? bruto.problemas ?? bruto.avisos),
    sugestoes: listaTexto(bruto.sugestoes ?? bruto.recomendacoes ?? bruto.acoes),
  };
}

/** Normaliza o snapshot do coletor local (Web Vitals/FPS/memória/rede). */
export function normalizarLocal(bruto) {
  if (!bruto || typeof bruto !== "object") return {};
  const vitals = bruto.vitals ?? bruto.webVitals ?? bruto.web_vitals ?? bruto;
  const memoria = bruto.memoria ?? bruto.memory ?? {};
  const redeInfo = bruto.rede && typeof bruto.rede === "object" ? bruto.rede : {};
  const memoriaMb = primeiroNumero(bruto, ["memoria_mb", "memoriaMb"])
    ?? primeiroNumero(memoria, ["usado_mb", "used_mb", "memoria_mb"])
    ?? (num(memoria.usadoBytes) !== null ? memoria.usadoBytes / 1024 ** 2 : null)
    ?? (num(memoria.usedJSHeapSize) !== null ? memoria.usedJSHeapSize / 1024 ** 2 : null);
  const memoriaLimiteMb = primeiroNumero(memoria, ["limite_mb", "limit_mb"])
    ?? (num(memoria.limiteBytes) !== null ? memoria.limiteBytes / 1024 ** 2 : null)
    ?? (num(memoria.jsHeapSizeLimit) !== null ? memoria.jsHeapSizeLimit / 1024 ** 2 : null);
  const resultado = {
    lcpMs: primeiroNumero(vitals, ["lcpMs", "lcp_ms", "lcp"]),
    cls: primeiroNumero(vitals, ["cls"]),
    inpMs: primeiroNumero(vitals, ["inpMs", "inp_ms", "inp"]),
    fcpMs: primeiroNumero(vitals, ["fcpMs", "fcp_ms", "fcp"]),
    ttfbMs: primeiroNumero(vitals, ["ttfbMs", "ttfb_ms", "ttfb"]),
    fps: primeiroNumero(bruto.fps, ["media", "atual"]) ?? primeiroNumero(bruto, ["fps"]),
    memoriaMb,
    memoriaLimiteMb,
    longTasks: primeiroNumero(bruto.longTasks, ["quantidade"]),
    redeTipo: texto(redeInfo.effectiveType) || texto(redeInfo.tipo),
    downlinkMbps: primeiroNumero(redeInfo, ["downlinkMbps", "downlink"]),
    rttMs: primeiroNumero(redeInfo, ["rttMs", "rtt"]),
    online: typeof redeInfo.online === "boolean" ? redeInfo.online : null,
    saveData: typeof redeInfo.saveData === "boolean" ? redeInfo.saveData : null,
  };
  return Object.fromEntries(Object.entries(resultado).filter(([, v]) => v !== null));
}

/** Normaliza o retorno de medirPing/medirDownload/medirUpload (telemetria.js). */
export function normalizarMedicaoRede(tipo, bruto) {
  if (bruto === null || bruto === undefined) return { ok: false, erro: "Sem retorno da medição." };
  if (typeof bruto === "number") {
    return tipo === "ping" ? { ok: true, ms: bruto } : { ok: true, mbps: bruto };
  }
  if (typeof bruto !== "object") return { ok: false, erro: "Retorno de medição não reconhecido." };
  const mensagem = texto(bruto.mensagem) || texto(bruto.erro) || texto(bruto.error) || null;
  if (tipo === "ping") {
    const alvo = Array.isArray(bruto.alvos) ? bruto.alvos[0] : null;
    const resumo = bruto.resumo ?? alvo?.resumo ?? null;
    const ms = primeiroNumero(resumo, ["p50", "mediana", "media"])
      ?? primeiroNumero(bruto, ["ms", "media_ms", "ping_ms", "latencia_ms"]);
    const sucessos = primeiroNumero(alvo, ["sucessos"]) ?? (ms !== null ? 1 : 0);
    return {
      ok: ms !== null && sucessos > 0,
      erro: ms !== null && sucessos > 0 ? null : (mensagem || "Nenhuma resposta do alvo."),
      ms,
      jitterMs: primeiroNumero(bruto, ["jitterMs", "jitter_ms", "jitter"]) ?? primeiroNumero(alvo, ["jitterMs"]),
      // perdaPercentual já é percentual (0..100), não fração
      perdaPct: primeiroNumero(bruto, ["perdaPercentual", "perda_pct", "perda"])
        ?? primeiroNumero(alvo, ["perdaPercentual"]),
      tentativas: primeiroNumero(alvo, ["tentativas"]) ?? primeiroNumero(bruto, ["tentativas"]),
      statusHttp: primeiroNumero(bruto, ["statusHttp"]),
    };
  }
  const mbps = primeiroNumero(bruto, ["mbps", "velocidade_mbps", "taxa_mbps"]);
  const bytes = primeiroNumero(bruto, ["bytes", "tamanho_bytes"]);
  const duracaoMs = primeiroNumero(bruto, ["duracaoMs", "duracao_ms", "ms"]);
  const ok = bruto.medido === true && mbps !== null;
  return {
    ok,
    erro: ok ? null : (mensagem || "Velocidade não medida."),
    nota: ok ? mensagem : null,
    confianca: texto(bruto.confianca),
    mbps,
    bytes,
    ms: duracaoMs,
    statusHttp: primeiroNumero(bruto, ["statusHttp"]),
  };
}

/**
 * Idade legível de uma medição ("há 5 s", "há 2 min"). Sem instante válido
 * devolve null — frescor desconhecido nunca vira "agora".
 */
export function idadeTexto(desdeIso, agoraMs = Date.now()) {
  const t = desdeIso ? Date.parse(desdeIso) : NaN;
  if (!Number.isFinite(t) || !Number.isFinite(agoraMs)) return null;
  const seg = Math.max(0, Math.round((agoraMs - t) / 1000));
  if (seg < 5) return "agora mesmo";
  if (seg < 60) return `há ${seg} s`;
  const min = Math.floor(seg / 60);
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `há ${h} h` : `há ${Math.floor(h / 24)} d`;
}

/** Dado está velho quando passou de 2 intervalos de polling sem renovar. */
export function dadoDesatualizado(desdeIso, agoraMs, intervaloMs) {
  const t = desdeIso ? Date.parse(desdeIso) : NaN;
  if (!Number.isFinite(t) || !Number.isFinite(agoraMs) || !Number.isFinite(intervaloMs)) return null;
  return agoraMs - t > intervaloMs * 2;
}

/**
 * Tendência da latência: média das últimas amostras contra as anteriores.
 * Exige pelo menos 6 amostras reais; sem isso devolve null (não medido).
 */
export function tendenciaLatencia(valores) {
  const vs = (Array.isArray(valores) ? valores : []).map(num).filter((n) => n !== null);
  if (vs.length < 6) return null;
  const metade = Math.floor(vs.length / 2);
  const anteriores = vs.slice(0, metade);
  const recentes = vs.slice(-metade);
  const media = (lista) => lista.reduce((s, v) => s + v, 0) / lista.length;
  const base = media(anteriores);
  const atual = media(recentes);
  if (!(base > 0)) return null;
  const pct = ((atual - base) / base) * 100;
  return {
    direcao: Math.abs(pct) < 5 ? "estavel" : pct > 0 ? "subindo" : "descendo",
    pct,
    amostras: vs.length,
    mediaRecenteMs: atual,
    mediaAnteriorMs: base,
  };
}

/** Jitter local: variação média absoluta entre amostras consecutivas. */
export function jitterLocal(valores) {
  const vs = (Array.isArray(valores) ? valores : []).map(num).filter((n) => n !== null);
  if (vs.length < 2) return null;
  let soma = 0;
  for (let i = 1; i < vs.length; i += 1) soma += Math.abs(vs[i] - vs[i - 1]);
  return soma / (vs.length - 1);
}

/** Estabilidade: fração das amostras abaixo do limiar de latência elevada. */
export function estabilidadeLatencia(valores, limiarMs = LIMIAR_LATENCIA_ELEVADA_MS) {
  const vs = (Array.isArray(valores) ? valores : []).map(num).filter((n) => n !== null);
  if (!vs.length) return null;
  return { fracao: vs.filter((v) => v < limiarMs).length / vs.length, amostras: vs.length };
}

/** Contagem honesta de serviços por estado (sem dado conta separado). */
export function resumoServicos(servicos) {
  const lista = Array.isArray(servicos) ? servicos : [];
  const contagem = { total: lista.length, ok: 0, alerta: 0, falha: 0, desconhecido: 0 };
  for (const s of lista) contagem[s?.estado in contagem ? s.estado : "desconhecido"] += 1;
  return contagem;
}

/** Rota com maior p95 medido; null quando nenhuma rota tem p95. */
export function piorRota(rotas) {
  const comP95 = (Array.isArray(rotas) ? rotas : []).filter((r) => num(r?.p95) !== null);
  if (!comP95.length) return null;
  return comP95.reduce((pior, r) => (r.p95 > pior.p95 ? r : pior));
}

/** Estado de um indicador de latência para o selo do cartão (texto + cor). */
export function estadoLatenciaCartao(ms) {
  const n = num(ms);
  if (n === null) return "desconhecido";
  if (n >= LIMIAR_LATENCIA_ELEVADA_MS) return "falha";
  if (n >= 800) return "alerta";
  return "ok";
}

/**
 * Resumo de diagnóstico em texto puro para copiar/compartilhar. Só inclui
 * valores medidos e estados; nunca segredo, token, e-mail ou dado pessoal.
 */
export function textoDiagnosticoCopiavel({ mensagem, latenciaMs, p50, p95, p99, taxaSucesso, servicos = [], incidentes = [], verificadoEm = null } = {}) {
  const linha = (rotulo, valor) => `${rotulo}: ${valor === null || valor === undefined ? "Não medido" : valor}`;
  const resumo = resumoServicos(servicos);
  return [
    "SKYNETchat — diagnóstico de telemetria",
    linha("Estado", mensagem || null),
    linha("Latência atual", num(latenciaMs) === null ? null : formatarMs(latenciaMs)),
    linha("P50 / P95 / P99", [p50, p95, p99].every((v) => num(v) === null)
      ? null
      : [p50, p95, p99].map((v) => (num(v) === null ? "Não medido" : formatarMs(v))).join(" / ")),
    linha("Taxa de sucesso", num(taxaSucesso) === null ? null : formatarPct(taxaSucesso)),
    linha("Serviços", resumo.total
      ? `${resumo.ok} operacional(is), ${resumo.alerta} em atenção, ${resumo.falha} em falha, ${resumo.desconhecido} sem dado (de ${resumo.total})`
      : null),
    linha("Incidentes abertos", Array.isArray(incidentes) ? String(incidentes.length) : null),
    linha("Última verificação do backend", verificadoEm || null),
  ].join("\n");
}

/** Sugestões locais de reserva, só a partir de valores realmente medidos. */
export function sugestoesLocais({ erro = "", latenciaMs = null, local = {}, rede = {} } = {}) {
  const sugestoes = [];
  if (erro) sugestoes.push("Confira sua conexão e tente atualizar; o painel continua tentando sozinho com espera crescente.");
  if (num(latenciaMs) !== null && latenciaMs >= LIMIAR_LATENCIA_ELEVADA_MS) {
    sugestoes.push(`A consulta de status levou ${formatarMs(latenciaMs)}: rede lenta ou backend sob carga são as causas prováveis.`);
  }
  if (num(local.lcpMs) !== null && local.lcpMs > 2500) sugestoes.push(`LCP de ${formatarMs(local.lcpMs)} está acima do alvo de 2,5 s desta página.`);
  if (num(local.cls) !== null && local.cls > 0.1) sugestoes.push(`CLS de ${local.cls.toFixed(3)} indica deslocamentos de layout perceptíveis.`);
  if (num(local.inpMs) !== null && local.inpMs > 200) sugestoes.push(`INP de ${formatarMs(local.inpMs)} indica resposta lenta a interações.`);
  if (num(local.fps) !== null && local.fps < 30) sugestoes.push(`FPS medido de ${Math.round(local.fps)}: a interface pode parecer travada neste aparelho.`);
  if (num(rede.ping?.perdaPct) !== null && rede.ping.perdaPct > 0) {
    sugestoes.push(`Perda estimada de ${rede.ping.perdaPct.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}% nos probes de ping.`);
  }
  return sugestoes;
}

// ---------------------------------------------------------------------------
// Componente
// ---------------------------------------------------------------------------

const ROTULO_ESTADO = { ok: "operacional", alerta: "atenção", falha: "falha", desconhecido: "sem dado" };

function Indicador({ rotulo, valor, detalhe, estado = null, destaque = false }) {
  return (
    <div className={`telem-indicador${estado ? ` telem-indicador-${estado}` : ""}${destaque ? " telem-indicador-destaque" : ""}`}>
      <span className="telem-indicador-rotulo">
        {estado ? <span className={`telem-ponto telem-ponto-${estado}`} aria-hidden="true" /> : null}
        {rotulo}
        {estado ? <span className="telem-selo">{ROTULO_ESTADO[estado]}</span> : null}
      </span>
      <b>{valor}</b>
      {detalhe ? <small>{detalhe}</small> : null}
    </div>
  );
}

export default function PainelTelemetria({ dadosIniciais = null, automatico = true } = {}) {
  const tituloId = useId();
  const [status, setStatus] = useState(dadosIniciais);
  const [verificando, setVerificando] = useState(!dadosIniciais);
  const [erroPoll, setErroPoll] = useState("");
  const [latenciaMs, setLatenciaMs] = useState(null);
  const [historico, setHistorico] = useState(() => normalizarApiTelemetria(dadosIniciais).historico);
  const [contadores, setContadores] = useState({ sucesso: 0, erros: 0 });
  const [falhasSeguidas, setFalhasSeguidas] = useState(0);
  const [localColetor, setLocalColetor] = useState({});
  const [rede, setRede] = useState({ ping: null, download: null, upload: null, rodando: null });
  const [redeBruta, setRedeBruta] = useState({ ping: null, download: null, upload: null });
  const [localBruto, setLocalBruto] = useState(null);
  const [consentimentoAnaliticos, setConsentimentoAnaliticos] = useState(() => permitido("analiticos"));
  const [agoraMs, setAgoraMs] = useState(() => Date.now());
  const [copiado, setCopiado] = useState(false);
  const inicioSessaoRef = useRef(Date.now());

  const vivoRef = useRef(true);
  const emVooRef = useRef(null);
  const timerRef = useRef(null);
  const abortPollRef = useRef(null);
  const abortRedeRef = useRef(null);
  const falhasRef = useRef(0);
  const ultimaBuscaRef = useRef(0);
  const buscarRef = useRef(null);
  const coletorRef = useRef(null);

  const local = localColetor; // fonte unica: coletor de telemetria.js
  const apiTel = useMemo(() => normalizarApiTelemetria(status), [status]);
  const servicos = useMemo(() => normalizarServicos(status), [status]);
  const modelos = useMemo(() => normalizarModelosUso(status), [status]);
  const incidentes = useMemo(() => normalizarIncidentes(status), [status]);
  const diagnosticoBackend = useMemo(
    () => normalizarDiagnostico(status?.telemetria?.diagnostico ?? status?.diagnostico),
    [status],
  );
  const resumoLocal = useMemo(
    () => normalizarResumoAmostras(historico.map((h) => h.ms)),
    [historico],
  );

  const p50 = apiTel.p50 ?? resumoLocal.p50;
  const p95 = apiTel.p95 ?? resumoLocal.p95;
  const p99 = apiTel.p99 ?? resumoLocal.p99;
  const fontePercentis = apiTel.p95 !== null ? "backend" : "consultas deste painel";
  // Fonte única p/ sucesso/erros (nunca misturar painel com backend):
  // bloco detalhado da API > uso_24h público > consultas deste painel.
  const uso24 = status?.uso_24h;
  const usoChamadas = num(uso24?.chamadas_api);
  const usoErros = num(uso24?.erros);
  const fonteUso = apiTel.temBloco ? "API no backend (24h)"
    : usoChamadas !== null ? "uso público agregado (24h)" : "consultas deste painel";
  const sucessoTotal = apiTel.sucesso
    ?? (usoChamadas !== null && usoErros !== null ? Math.max(0, usoChamadas - usoErros) : null)
    ?? (contadores.sucesso + contadores.erros > 0 ? contadores.sucesso : null);
  const errosTotal = apiTel.erros ?? usoErros
    ?? (contadores.sucesso + contadores.erros > 0 ? contadores.erros : null);
  const taxaSucesso = apiTel.taxaSucesso
    ?? (sucessoTotal !== null && errosTotal !== null && sucessoTotal + errosTotal > 0
      ? sucessoTotal / (sucessoTotal + errosTotal)
      : null);

  const degradado = status?.banco === "falha" || servicos.some((s) => s.estado === "falha")
    || incidentes.itens.some((i) => !/resolvid|fechad|encerrad/i.test(i.estado ?? ""));
  const mensagem = mensagemPrincipal({
    verificando, temDados: Boolean(status), erro: erroPoll, latenciaMs, degradado,
  });
  const temProblema = Boolean(erroPoll) || degradado
    || (latenciaMs !== null && latenciaMs >= LIMIAR_LATENCIA_ELEVADA_MS)
    || servicos.some((s) => s.estado === "alerta" || s.estado === "desconhecido")
    || (status && status.banco && status.banco !== "ok")
    || (usoChamadas !== null && usoChamadas >= 10 && num(uso24?.taxa_erro) !== null && uso24.taxa_erro >= 0.1)
    || ["alerta", "falha", "degradado", "erro"].includes((diagnosticoBackend.nivel ?? "").toLowerCase());

  const diagnosticoLocal = useMemo(() => {
    let bruto = null;
    try {
      bruto = diagnosticarLocal({
        online: local.online,
        ping: redeBruta.ping,
        download: redeBruta.download,
        vitals: { lcpMs: local.lcpMs, cls: local.cls, inpMs: local.inpMs, fcpMs: local.fcpMs, ttfbMs: local.ttfbMs },
        fps: local.fps,
        longTasks: localBruto?.longTasks ?? null,
        rede: localBruto?.rede ?? null,
      });
    } catch { bruto = null; }
    const normalizado = normalizarDiagnostico(bruto);
    // "inconclusivo" sem probes é só ausência de medição: não vira diagnóstico.
    if (normalizado.nivel && normalizado.nivel !== "inconclusivo") return normalizado;
    if (normalizado.nivel === "ok") return normalizado;
    return { nivel: null, resumo: null, mensagens: [], sugestoes: sugestoesLocais({ erro: erroPoll, latenciaMs, local, rede }) };
  }, [latenciaMs, erroPoll, local, rede, redeBruta, localBruto]);

  const otimizacao = useMemo(() => {
    try {
      return decidirOtimizacao({
        pingP95Ms: redeBruta.ping?.resumo?.p95 ?? redeBruta.ping?.p95 ?? null,
        jitterMs: redeBruta.ping?.jitterMs ?? redeBruta.ping?.jitter ?? null,
        perdaPct: redeBruta.ping?.perdaPct ?? redeBruta.ping?.perdaPercentual ?? null,
        downloadMbps: redeBruta.download?.mbps ?? null,
        lcpMs: local.lcpMs, cls: local.cls, inpMs: local.inpMs,
        fps: local.fps,
        downlinkMbps: local.downlinkMbps,
        rttMs: local.rttMs,
        tipoConexao: local.redeTipo,
        saveData: localBruto?.rede?.saveData,
        online: local.online,
      });
    } catch { return null; }
  }, [p95, local, localBruto, redeBruta]);

  // --- polling adaptativo: só aba visível, sem duplicar requisição em voo ---
  const agendar = useCallback((ms) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!vivoRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return; // visibilitychange retoma
      buscarRef.current?.();
    }, ms);
  }, []);

  const buscar = useCallback(() => {
    // dedup: requisição em voo é reaproveitada (exceto se já foi abortada,
    // ex.: cleanup do StrictMode — aí uma nova precisa nascer)
    if (emVooRef.current && !abortPollRef.current?.signal.aborted) return emVooRef.current;
    const ctl = new AbortController();
    abortPollRef.current = ctl;
    setVerificando(true);
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const promessa = (async () => {
      try {
        const dados = await api("status", { timeoutMs: 15000, signal: ctl.signal });
        if (!vivoRef.current) return;
        if (!dados?.ok) throw new Error(dados?.error || "A função status não respondeu como esperado.");
        const ms = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
        ultimaBuscaRef.current = Date.now();
        falhasRef.current = 0;
        setFalhasSeguidas(0);
        setStatus(dados);
        setLatenciaMs(ms);
        setErroPoll("");
        setContadores((c) => ({ ...c, sucesso: c.sucesso + 1 }));
        try { coletorRef.current?.registrarLatencia?.({ ms, ok: true, rotulo: "status" }); } catch { /* coletor opcional */ }
        setHistorico((atual) => mesclarHistorico(atual, [
          ...normalizarApiTelemetria(dados).historico,
          { em: dados.verificado_em ?? new Date().toISOString(), ms },
        ]));
        if (automatico) agendar(proximoIntervaloMs({ latenciaMs: ms }));
      } catch (e) {
        if (!vivoRef.current || ctl.signal.aborted) return;
        falhasRef.current += 1;
        setFalhasSeguidas(falhasRef.current);
        setErroPoll(e?.message || "Sem conexão com o Supabase para consultar o status.");
        setContadores((c) => ({ ...c, erros: c.erros + 1 }));
        try { coletorRef.current?.registrarLatencia?.({ ms: null, ok: false, rotulo: "status" }); } catch { /* idem */ }
        if (automatico) agendar(proximoIntervaloMs({ falhasConsecutivas: falhasRef.current }));
      } finally {
        if (emVooRef.current === promessa) emVooRef.current = null;
        if (vivoRef.current) setVerificando(false);
      }
    })();
    emVooRef.current = promessa;
    return promessa;
  }, [agendar, automatico]);
  buscarRef.current = buscar;

  useEffect(() => {
    vivoRef.current = true;
    if (automatico) buscar();

    const aoVisibilidade = () => {
      if (document.hidden) {
        if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
        return;
      }
      // voltou para a aba: só consulta se a última já venceu o intervalo
      const intervalo = proximoIntervaloMs({ falhasConsecutivas: falhasRef.current, latenciaMs });
      if (automatico && Date.now() - ultimaBuscaRef.current >= intervalo) buscar();
      else if (automatico) agendar(intervalo - (Date.now() - ultimaBuscaRef.current));
    };
    const aoOnline = () => { if (automatico && !document.hidden) buscar(); };
    document.addEventListener("visibilitychange", aoVisibilidade);
    window.addEventListener("online", aoOnline);
    return () => {
      vivoRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      abortPollRef.current?.abort();
      abortRedeRef.current?.abort();
      document.removeEventListener("visibilitychange", aoVisibilidade);
      window.removeEventListener("online", aoOnline);
    };
    // latenciaMs fora das deps de propósito: o listener lê o valor do fechamento
    // apenas para decidir o intervalo; recriar o efeito reiniciaria o polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [automatico, buscar, agendar]);

  // --- coletor local do contrato + medições próprias de reserva -------------
  useEffect(() => {
    let coletor = null;
    const receber = (bruto) => {
      if (!vivoRef.current || !bruto || typeof bruto !== "object") return;
      setLocalBruto((atual) => (JSON.stringify(atual) === JSON.stringify(bruto) ? atual : bruto));
      const normalizado = normalizarLocal(bruto);
      if (Object.keys(normalizado).length) {
        setLocalColetor((atual) => {
          const mesclado = { ...atual, ...normalizado };
          return JSON.stringify(mesclado) === JSON.stringify(atual) ? atual : mesclado;
        });
      }
      // histórico local persistido pelo coletor (ping p50 de sessões anteriores)
      const registros = bruto.historico?.registros;
      if (Array.isArray(registros) && registros.length) {
        const pontosAntigos = registros
          .filter((r) => num(r?.pingP50Ms) !== null && num(r?.t) !== null)
          .map((r) => ({ em: new Date(r.t).toISOString(), ms: r.pingP50Ms }));
        if (pontosAntigos.length) {
          setHistorico((atual) => {
            const mesclado = mesclarHistorico(pontosAntigos, atual);
            return JSON.stringify(mesclado) === JSON.stringify(atual) ? atual : mesclado;
          });
        }
      }
    };
    try {
      coletor = criarColetorTelemetria({ onUpdate: receber, historico: { habilitado: permitido("analiticos") } });
      coletorRef.current = coletor;
      receber(coletor.iniciar());
    } catch { coletor = null; coletorRef.current = null; }
    return () => {
      coletorRef.current = null;
      try { coletor?.parar?.(); } catch { /* já parado */ }
    };
  }, [consentimentoAnaliticos]);

  useEffect(() => aoMudarConsentimento(() => setConsentimentoAnaliticos(permitido("analiticos"))), []);

  // Relógio de frescor: atualiza o "há Xs" a cada 5 s, só com a aba visível.
  // É texto visual comum (sem aria-live) para não anunciar a cada tique.
  useEffect(() => {
    const tique = () => { if (!document.hidden) setAgoraMs(Date.now()); };
    const id = setInterval(tique, 5000);
    document.addEventListener("visibilitychange", tique);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", tique); };
  }, []);

  // --- teste de internet sob demanda (consome dados: só no clique) ----------
  const testarRede = useCallback(async () => {
    if (rede.rodando) return;
    const ctl = new AbortController();
    abortRedeRef.current = ctl;
    // Alvo real: a própria função status (ping/upload usam ?acao=ping,
    // download lê a resposta dela — amostra pequena, confiança sinalizada).
    const sessao = await getSession().catch(() => null);
    if (!sessao?.access_token) {
      setRede((r) => ({ ...r, rodando: null, ping: { ok: false, erro: "Faça login para testar ping, download e upload (endpoint autenticado e limitado)." } }));
      return;
    }
    const headers = { apikey: SUPA_ANON, Authorization: `Bearer ${sessao.access_token}` };
    const base = `${API}/status`;
    const etapas = [
      ["ping", () => medirPing(`${base}?acao=ping`, { tentativas: 5, signal: ctl.signal, headers })],
      ["download", () => medirDownload(`${base}?acao=download&bytes=262144`, { signal: ctl.signal, headers, maxBytes: 262144 })],
      ["upload", () => medirUpload(base, { signal: ctl.signal, headers })],
    ];
    for (const [tipo, executar] of etapas) {
      if (ctl.signal.aborted || !vivoRef.current) break;
      setRede((r) => ({ ...r, rodando: tipo }));
      let resultado;
      try {
        const bruto = await executar();
        if (vivoRef.current) setRedeBruta((r) => ({ ...r, [tipo]: bruto }));
        resultado = normalizarMedicaoRede(tipo, bruto);
      } catch (e) {
        resultado = { ok: false, erro: ctl.signal.aborted ? "Teste cancelado." : (e?.message || "Medição falhou.") };
      }
      if (!vivoRef.current) return;
      setRede((r) => ({ ...r, [tipo]: resultado }));
      if (ctl.signal.aborted) break;
    }
    if (vivoRef.current) setRede((r) => ({ ...r, rodando: null }));
  }, [rede.rodando]);

  const cancelarRede = useCallback(() => abortRedeRef.current?.abort(), []);

  const cartoes = useMemo(() => cartoesPerformance({
    vitals: { lcpMs: local.lcpMs, inpMs: local.inpMs, cls: local.cls, fcpMs: local.fcpMs, ttfbMs: local.ttfbMs },
    latenciaMs, fps: local.fps, memoriaMb: local.memoriaMb,
  }), [local, latenciaMs]);
  const geralLocal = estadoGeral(cartoes);
  const alertasDiag = useMemo(() => derivarAlertas(
    { vitals: { lcpMs: local.lcpMs, inpMs: local.inpMs, cls: local.cls, fcpMs: local.fcpMs, ttfbMs: local.ttfbMs },
      latenciaMs, fps: local.fps, memoriaMb: local.memoriaMb, online: local.online },
    servicos,
  ), [local, latenciaMs, servicos]);

  const valoresHistorico = historico.map((h) => h.ms);
  const pontos = pontosSparkline(valoresHistorico);
  const intervaloAtual = proximoIntervaloMs({ falhasConsecutivas: falhasSeguidas, latenciaMs });
  const tendencia = useMemo(() => tendenciaLatencia(valoresHistorico), [historico]); // eslint-disable-line react-hooks/exhaustive-deps
  const jitter = useMemo(() => jitterLocal(valoresHistorico), [historico]); // eslint-disable-line react-hooks/exhaustive-deps
  const estabilidade = useMemo(() => estabilidadeLatencia(valoresHistorico), [historico]); // eslint-disable-line react-hooks/exhaustive-deps
  const servicosResumo = useMemo(() => resumoServicos(servicos), [servicos]);
  const rotaMaisLenta = useMemo(() => piorRota(apiTel.rotas), [apiTel.rotas]);
  const frescor = idadeTexto(status?.verificado_em, agoraMs);
  const desatualizado = dadoDesatualizado(status?.verificado_em, agoraMs, intervaloAtual);
  const modelosCooldown = modelos.filter((m) => m.detalhe === "em cooldown").length;

  const copiarDiagnostico = useCallback(async () => {
    const textoCopiar = textoDiagnosticoCopiavel({
      mensagem, latenciaMs, p50, p95, p99, taxaSucesso,
      servicos, incidentes: incidentes.itens, verificadoEm: status?.verificado_em ?? null,
    });
    try {
      await navigator.clipboard.writeText(textoCopiar);
      setCopiado(true);
      setTimeout(() => { if (vivoRef.current) setCopiado(false); }, 2500);
    } catch { setCopiado(false); }
  }, [mensagem, latenciaMs, p50, p95, p99, taxaSucesso, servicos, incidentes.itens, status]);

  const valorLocal = (v, formato = formatarMs) => (num(v) === null ? "Não medido" : formato(v));

  return (
    <section className="telem" aria-labelledby={tituloId}>
      <div className="telem-topo">
        <h2 id={tituloId}>Telemetria</h2>
        <p className={`telem-estado telem-estado-${erroPoll ? "falha" : degradado || mensagem === "Latência elevada" ? "alerta" : "ok"}`}>
          <span className="telem-ponto" aria-hidden="true" />
          <span role="status" aria-live="polite">{mensagem}</span>
          {verificando && status ? <span className="telem-atualizando" aria-hidden="true"> · atualizando…</span> : null}
          {desatualizado ? <span className="telem-selo telem-selo-velho">desatualizado</span> : null}
        </p>
        <button type="button" onClick={() => buscar()} aria-disabled={verificando || undefined}>
          {verificando ? "Verificando…" : "Atualizar agora"}
        </button>
        <button type="button" onClick={copiarDiagnostico} disabled={!status}>
          {copiado ? "Diagnóstico copiado" : "Copiar diagnóstico"}
        </button>
      </div>
      <p className="telem-meta">
        {status?.verificado_em
          ? `Última verificação do backend: ${new Date(status.verificado_em).toLocaleString("pt-BR")}${frescor ? ` (${frescor})` : ""}. `
          : "Ainda sem resposta do backend nesta sessão. "}
        Consulta automática a cada {Math.round(intervaloAtual / 1000)}s com a aba visível; o backend pode servir cache de até 30s (probes de até 5 min), então o frescor real é o da verificação acima.
        {status?.cache === true ? " Esta resposta veio do cache do backend." : ""}
      </p>

      {erroPoll ? (
        <p className="telem-erro" role="alert">
          Tentando restabelecer conexão — {erroPoll}
          <span aria-hidden="true">{falhasSeguidas > 1 ? ` (${falhasSeguidas} falhas seguidas; próxima tentativa automática em ${Math.round(intervaloAtual / 1000)}s)` : ""}</span>
        </p>
      ) : null}

      <div className="telem-grade telem-grade-resumo">
        <Indicador
          destaque
          rotulo="Serviços"
          valor={servicosResumo.total ? `${servicosResumo.ok}/${servicosResumo.total} operacionais` : "Não medido"}
          detalhe={servicosResumo.total
            ? `${servicosResumo.alerta} em atenção · ${servicosResumo.falha} em falha · ${servicosResumo.desconhecido} sem dado`
            : "aguardando o backend reportar"}
          estado={!servicosResumo.total ? "desconhecido" : servicosResumo.falha ? "falha" : servicosResumo.alerta || servicosResumo.desconhecido ? "alerta" : "ok"}
        />
        <Indicador
          destaque
          rotulo="Frescor do dado"
          valor={frescor || "Não medido"}
          detalhe={desatualizado ? "passou de 2 intervalos sem renovar" : status ? "dentro do intervalo esperado" : "sem resposta nesta sessão"}
          estado={!status ? "desconhecido" : desatualizado ? "alerta" : "ok"}
        />
        <Indicador
          destaque
          rotulo="Tendência da latência"
          valor={tendencia ? `${tendencia.direcao === "estavel" ? "estável" : tendencia.direcao} (${tendencia.pct >= 0 ? "+" : ""}${tendencia.pct.toLocaleString("pt-BR", { maximumFractionDigits: 0 })}%)` : "Não medido"}
          detalhe={tendencia ? `média recente ${formatarMs(tendencia.mediaRecenteMs)} × anterior ${formatarMs(tendencia.mediaAnteriorMs)} · ${tendencia.amostras} amostras` : "precisa de 6 amostras reais"}
          estado={!tendencia ? "desconhecido" : tendencia.direcao === "subindo" ? "alerta" : "ok"}
        />
        <Indicador
          destaque
          rotulo="Estabilidade"
          valor={estabilidade ? formatarPct(estabilidade.fracao) : "Não medido"}
          detalhe={estabilidade ? `das amostras abaixo de ${formatarMs(LIMIAR_LATENCIA_ELEVADA_MS)} · ${estabilidade.amostras} amostra(s)` : "sem amostras ainda"}
          estado={!estabilidade ? "desconhecido" : estabilidade.fracao >= 0.95 ? "ok" : estabilidade.fracao >= 0.8 ? "alerta" : "falha"}
        />
      </div>

      <div className="telem-grade">
        <Indicador rotulo="Latência atual" valor={latenciaMs === null ? "Não medido" : formatarMs(latenciaMs)} detalhe="navegador → função status" estado={estadoLatenciaCartao(latenciaMs)} />
        <Indicador rotulo="P50" valor={p50 === null ? "Não medido" : formatarMs(p50)} detalhe={`metade das consultas abaixo disto · ${fontePercentis}`} estado={estadoLatenciaCartao(p50)} />
        <Indicador rotulo="P95" valor={p95 === null ? "Não medido" : formatarMs(p95)} detalhe={`95% das consultas abaixo disto · ${fontePercentis}`} estado={estadoLatenciaCartao(p95)} />
        <Indicador rotulo="P99" valor={p99 === null ? "Não medido" : formatarMs(p99)} detalhe={`99% das consultas abaixo disto · ${fontePercentis}`} estado={estadoLatenciaCartao(p99)} />
        <Indicador rotulo="Variação (jitter)" valor={jitter === null ? "Não medido" : formatarMs(jitter)} detalhe="salto médio entre amostras seguidas" estado={estadoLatenciaCartao(jitter)} />
        <Indicador
          rotulo="Sucesso"
          valor={sucessoTotal === null ? "Não medido" : `${sucessoTotal.toLocaleString("pt-BR")}${taxaSucesso !== null ? ` (${formatarPct(taxaSucesso)})` : ""}`}
          detalhe={fonteUso}
        />
        <Indicador rotulo="Erros" valor={errosTotal === null ? "Não medido" : errosTotal.toLocaleString("pt-BR")} detalhe={fonteUso} estado={errosTotal === null ? "desconhecido" : errosTotal > 0 ? "alerta" : "ok"} />
        <Indicador
          rotulo="Rota mais lenta"
          valor={rotaMaisLenta ? rotaMaisLenta.nome : "Não medido"}
          detalhe={rotaMaisLenta ? `p95 ${formatarMs(rotaMaisLenta.p95)}${rotaMaisLenta.chamadas !== null ? ` · ${rotaMaisLenta.chamadas.toLocaleString("pt-BR")} chamada(s)` : ""}` : "nenhuma rota com p95 medido"}
          estado={rotaMaisLenta ? estadoLatenciaCartao(rotaMaisLenta.p95) : "desconhecido"}
        />
        <Indicador
          rotulo="Modelos em espera"
          valor={modelos.length ? String(modelosCooldown) : "Não medido"}
          detalhe={modelos.length ? `de ${modelos.length} modelo(s) reportado(s) (cooldown)` : "nenhum modelo reportado"}
          estado={!modelos.length ? "desconhecido" : modelosCooldown ? "alerta" : "ok"}
        />
        <Indicador
          rotulo="Modelos saudáveis"
          valor={num(status?.telemetria?.modelos?.medidos) !== null ? `${status.telemetria.modelos.saudaveis ?? "Não medido"}/${status.telemetria.modelos.medidos}` : "Não medido"}
          detalhe={status?.telemetria?.detalhado ? "detalhe de admin/dev" : status?.telemetria?.rotulo || "agregado público"}
          estado={num(status?.telemetria?.modelos?.medidos) === null ? "desconhecido" : status.telemetria.modelos.saudaveis < status.telemetria.modelos.medidos ? "alerta" : "ok"}
        />
      </div>

      <div className="telem-cartao">
        <h3>Histórico de latência</h3>
        {pontos ? (
          <>
            <svg
              className="telem-sparkline"
              viewBox="0 0 260 64"
              role="img"
              aria-label={`Sparkline com ${valoresHistorico.length} amostras: mínimo ${formatarMs(resumoLocal.minimo)}, máximo ${formatarMs(resumoLocal.maximo)}, última ${formatarMs(valoresHistorico[valoresHistorico.length - 1])}`}
              preserveAspectRatio="none"
            >
              <title>Histórico de latência em milissegundos</title>
              <polygon className="telem-sparkline-area" points={`4,60 ${pontos} 256,60`} />
              <polyline points={pontos} fill="none" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              {(() => {
                const ultimo = pontos.split(" ").pop().split(",");
                return <circle className="telem-sparkline-ultimo" cx={ultimo[0]} cy={ultimo[1]} r="3" />;
              })()}
            </svg>
            <p className="telem-meta">
              {valoresHistorico.length} amostra(s) · mínimo {formatarMs(resumoLocal.minimo)} · máximo {formatarMs(resumoLocal.maximo)}
              {apiTel.historico.length ? " · inclui histórico do backend" : " · só medições locais até aqui"}
            </p>
          </>
        ) : (
          <p className="telem-vazio">Histórico insuficiente — aguardando novas medições para desenhar o gráfico.</p>
        )}
      </div>

      <div className="telem-cartao">
        <h3>Este navegador</h3>
        <p className="telem-meta">
          Estado geral das medições locais: <strong>{{ bom: "bom", melhorar: "precisa melhorar", ruim: "ruim", "sem-dados": "sem dados (nada medido ainda)" }[geralLocal]}</strong>
          {" "}(limiares Web Vitals; sem medição nunca vira "bom").
        </p>
        <div className="telem-grade">
          {cartoes.map((c) => (
            <Indicador key={c.chave} rotulo={c.rotulo} valor={c.texto}
              detalhe={c.estado === "nao-medido" ? "sem medição neste navegador" : `${{ bom: "bom", melhorar: "precisa melhorar", ruim: "ruim", info: "medido" }[c.estado]}${c.limiar ? ` · ${c.limiar}` : ""}`} />
          ))}
          <Indicador rotulo="Rede" valor={local.redeTipo || "Não medido"} detalhe={local.online === null || local.online === undefined ? undefined : local.online ? "online" : "offline"} />
          <Indicador rotulo="Downlink estimado" valor={num(local.downlinkMbps) === null ? "Não medido" : formatarMbps(local.downlinkMbps)} detalhe="Network Information API" />
          <Indicador rotulo="RTT estimado" valor={valorLocal(local.rttMs)} detalhe="Network Information API" />
          <Indicador rotulo="Long tasks" valor={num(local.longTasks) === null ? "Não medido" : String(local.longTasks)} detalhe="tarefas > 50 ms na sessão" />
          <Indicador rotulo="Limite de memória JS" valor={num(local.memoriaLimiteMb) === null ? "Não medido" : `${Math.round(local.memoriaLimiteMb)} MB`} detalhe="navegador não expõe em todos" />
        </div>
      </div>

      <div className="telem-cartao">
        <h3>Internet (sob demanda)</h3>
        <p className="telem-meta">
          Ping, jitter, perda, download e upload só rodam quando você clica — o teste consome dados e nunca é automático.
          {local.saveData ? " Seu navegador está em modo de economia de dados (Save-Data)." : ""}
        </p>
        <div className="telem-acoes">
          <button type="button" onClick={testarRede} disabled={Boolean(rede.rodando)}>
            {rede.rodando ? `Medindo ${rede.rodando}…` : "Testar conexão"}
          </button>
          {rede.rodando ? <button type="button" onClick={cancelarRede}>Cancelar teste</button> : null}
          <span aria-live="polite" className="telem-meta">
            {rede.rodando ? `Medindo ${rede.rodando} agora.` : rede.ping || rede.download || rede.upload ? "Teste concluído." : "Nenhum teste executado ainda."}
          </span>
        </div>
        <div className="telem-grade">
          <Indicador
            rotulo="Ping"
            valor={rede.ping?.ok ? formatarMs(rede.ping.ms) : "Não medido"}
            detalhe={rede.ping?.erro || (rede.ping?.tentativas ? `${rede.ping.tentativas} tentativa(s)` : undefined)}
          />
          <Indicador rotulo="Jitter" valor={rede.ping?.ok && num(rede.ping.jitterMs) !== null ? formatarMs(rede.ping.jitterMs) : "Não medido"} />
          <Indicador rotulo="Perda estimada" valor={num(rede.ping?.perdaPct) !== null ? `${rede.ping.perdaPct.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%` : "Não medido"} detalhe="probes sem resposta" />
          <Indicador
            rotulo="Download"
            valor={rede.download?.ok ? formatarMbps(rede.download.mbps) : "Não medido"}
            detalhe={rede.download?.erro || [rede.download?.bytes ? formatarBytes(rede.download.bytes) : null, rede.download?.confianca ? `confiança ${rede.download.confianca}` : null, rede.download?.nota].filter(Boolean).join(" · ") || undefined}
          />
          <Indicador
            rotulo="Upload"
            valor={rede.upload?.ok ? formatarMbps(rede.upload.mbps) : "Não medido"}
            detalhe={rede.upload?.erro || [rede.upload?.bytes ? formatarBytes(rede.upload.bytes) : null, rede.upload?.nota].filter(Boolean).join(" · ") || undefined}
          />
        </div>
      </div>

      <div className="telem-cartao">
        <h3>Servidores e APIs</h3>
        {servicos.length ? (
          <ul className="telem-lista">
            {servicos.slice(0, 30).map((s, i) => (
              <li key={`${s.id}-${i}`}>
                <span className={`telem-ponto telem-ponto-${s.estado}`} aria-hidden="true" />
                <span className="telem-lista-nome">{s.nome}</span>
                <span>{ROTULO_ESTADO[s.estado]}{s.ms !== null ? ` · ${formatarMs(s.ms)}` : ""}{idadeTexto(s.medidoEm, agoraMs) ? ` · medido ${idadeTexto(s.medidoEm, agoraMs)}` : ""}</span>
                {s.detalhe ? <small>{s.detalhe}</small> : null}
              </li>
            ))}
            {servicos.length > 30 ? <li><small>…e mais {servicos.length - 30} serviço(s) não exibidos nesta lista.</small></li> : null}
          </ul>
        ) : (
          <p className="telem-vazio">{status ? "Nenhum serviço reportado pelo backend nesta resposta." : "Verificando conexão com o backend…"}</p>
        )}
        {apiTel.naoMedidoMotivo ? (
          <p className="telem-vazio">Telemetria da API não medida pelo backend ({apiTel.naoMedidoMotivo}).</p>
        ) : null}
        {apiTel.truncadoPossivel ? (
          <p className="telem-meta">Amostra de 24h possivelmente truncada pelo teto de leitura do backend.</p>
        ) : null}
        {apiTel.rotas.length ? (
          <SecaoDropdown titulo="Rotas da API" contador={apiTel.rotas.length}>
            <ul className="telem-lista">
              {apiTel.rotas.slice(0, 30).map((r, i) => (
                <li key={`${r.id}-${i}`}>
                  <span className="telem-lista-nome">{r.nome}</span>
                  <span>
                    {r.chamadas !== null ? `${r.chamadas} chamada(s)` : "chamadas não medidas"}
                    {r.erros !== null ? ` · ${r.erros} erro(s)` : ""}
                    {r.p95 !== null ? ` · p95 ${formatarMs(r.p95)}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </SecaoDropdown>
        ) : null}
      </div>

      <div className="telem-cartao">
        <h3>Modelos</h3>
        {modelos.length ? (
          <ul className="telem-lista">
            {modelos.slice(0, 30).map((m, i) => (
              <li key={`${m.id}-${i}`}>
                <span className="telem-lista-nome">{m.nome}</span>
                <span>
                  {m.chamadas !== null ? `${m.chamadas} chamada(s)` : "uso não medido"}
                  {m.sucesso !== null ? ` · ${m.sucesso} sucesso(s)` : ""}
                  {m.erros !== null ? ` · ${m.erros} erro(s)` : ""}
                  {m.ms !== null ? ` · ${formatarMs(m.ms)}` : ""}
                </span>
                {m.detalhe ? <small>{m.detalhe}</small> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="telem-vazio">Nenhum modelo medido ainda — a medição nasce do uso no chat.</p>
        )}
      </div>

      <div className="telem-cartao">
        <h3>Incidentes</h3>
        {incidentes.itens.length ? (
          <ul className="telem-lista">
            {incidentes.itens.map((inc) => (
              <li key={inc.id}>
                <span className="telem-lista-nome">{inc.titulo}</span>
                <span>
                  {[inc.severidade, inc.estado, inc.em ? new Date(inc.em).toLocaleString("pt-BR") : null].filter(Boolean).join(" · ") || "sem detalhe"}
                </span>
                {inc.detalhe ? <small>{inc.detalhe}</small> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="telem-vazio">
            {!status
              ? "Verificando conexão antes de afirmar qualquer coisa sobre incidentes."
              : incidentes.temBloco
                ? "Nenhum incidente reportado pelo backend."
                : "O backend ainda não reporta incidentes nesta resposta."}
          </p>
        )}
      </div>

      <div className="telem-cartao">
        <h3>Diagnóstico e sugestões</h3>
        {status && !temProblema && (!diagnosticoLocal.nivel || diagnosticoLocal.nivel === "ok") ? (
          <p className="telem-ok" role="status">Nenhum problema encontrado</p>
        ) : null}
        {otimizacao ? (
          <p className="telem-meta">
            Otimização automática: nível <strong>{otimizacao.nivel}</strong>
            {otimizacao.motivos?.length ? ` — ${otimizacao.motivos.join("; ")}` : ""}
            {otimizacao.naoMedidos?.length ? ` · Não medido: ${otimizacao.naoMedidos.join(", ")}` : ""}
          </p>
        ) : null}
        {diagnosticoBackend.resumo ? <p>{diagnosticoBackend.resumo}</p> : null}
        {diagnosticoLocal.resumo && diagnosticoLocal.resumo !== diagnosticoBackend.resumo ? (
          <p>{diagnosticoLocal.resumo}</p>
        ) : null}
        {alertasDiag.length ? (
          <ul className="telem-sugestoes">
            {alertasDiag.map((a) => <li key={a.texto}>{a.nivel === "critico" ? "Crítico: " : a.nivel === "atencao" ? "Atenção: " : ""}{a.texto}</li>)}
          </ul>
        ) : null}
        {[...diagnosticoBackend.mensagens, ...diagnosticoLocal.mensagens].length ? (
          <ul className="telem-sugestoes">
            {[...new Set([...diagnosticoBackend.mensagens, ...diagnosticoLocal.mensagens])].map((m) => <li key={m}>{m}</li>)}
          </ul>
        ) : null}
        {[...diagnosticoBackend.sugestoes, ...diagnosticoLocal.sugestoes].length ? (
          <ul className="telem-sugestoes">
            {[...new Set([...diagnosticoBackend.sugestoes, ...diagnosticoLocal.sugestoes])].map((s) => <li key={s}>{s}</li>)}
          </ul>
        ) : status && temProblema ? (
          <p className="telem-vazio">Sem sugestão automática para o estado atual — veja os indicadores acima.</p>
        ) : null}
        {!status && !erroPoll ? <p className="telem-vazio">Verificando conexão para montar o diagnóstico.</p> : null}
      </div>
    </section>
  );
}
