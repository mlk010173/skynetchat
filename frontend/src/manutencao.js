// Cliente do estado de manutenção — CONTRATO ÚNICO (frente D):
//   GET {API}/manutencao   (NÃO /status: lá é saúde de modelos)
//   {
//     "ok": true, "medido": true,
//     "modo": "normal"|"manutencao"|"somente_leitura"|"degradado",
//     "mensagem": "texto puro do servidor (anti-XSS) ou null",
//     "inicio": ISO|null,
//     "previsao_retorno": ISO|null,  // null = sem previsão (nunca inventar)
//     "expira_em": ISO|null,         // prazo duro de auto-desligar
//     "componentes": ["chat","banco"], // slugs afetados (sem estado/ms)
//     "bypass_permitido": false,     // calculado NO SERVIDOR p/ o
//                                    // requisitante (só admin autenticado)
//     "auto_desligado": false
//   }
// Fail-open honesto: medido:false/modo:null (sem migration, erro) =>
// normalizarStatus devolve null = nenhuma tela, app segue. Componente
// slug vira {nome, estado:"afetado", ms:null} — ms/estado fino não
// são inventados ("ms não medido" na tela).
import { esperaBackoff } from "./conexao.js";

export const MODOS = ["normal", "manutencao", "somente_leitura", "degradado"];

const APELIDOS_MODO = {
  normal: "normal", ok: "normal", operacional: "normal",
  manutencao: "manutencao", "manutenção": "manutencao", maintenance: "manutencao",
  programada: "manutencao", agendada: "manutencao",
  somente_leitura: "somente_leitura", "somente-leitura": "somente_leitura",
  read_only: "somente_leitura", readonly: "somente_leitura", leitura: "somente_leitura",
  degradado: "degradado", degraded: "degradado", instavel: "degradado", "instável": "degradado",
};

function texto(v) {
  const t = typeof v === "string" ? v.trim() : "";
  return t ? t.slice(0, 500) : null;
}

function dataValida(v) {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalizarComponentes(bruto) {
  if (!Array.isArray(bruto)) return null; // ausente = não medido
  return bruto.slice(0, 24).map((c) => {
    if (typeof c === "string") {
      // slug do contrato único: afetado, ms não medido
      return { nome: texto(c) ?? "componente", estado: "afetado", ms: null };
    }
    const nome = texto(c?.nome ?? c?.name) ?? "componente";
    const estado = texto(c?.estado ?? c?.status) ?? null;
    const ms = typeof c?.ms === "number" && Number.isFinite(c.ms) && c.ms >= 0
      ? Math.round(c.ms) : null;
    return { nome, estado, ms };
  });
}

/**
 * Normaliza o payload de GET /manutencao. medido:false ou modo
 * inválido => null (não medido, fail-open, sem tela inventada).
 */
export function normalizarStatus(bruto, agora = Date.now()) {
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null;
  if (bruto.medido === false) return null;
  const modoBruto = texto(bruto.modo);
  const modo = modoBruto ? APELIDOS_MODO[modoBruto.toLowerCase()] : undefined;
  if (!modo) return null;
  const inicio = dataValida(bruto.inicio);
  const previsaoFim = dataValida(bruto.previsao_retorno);
  const expiraEm = dataValida(bruto.expira_em);
  const programada = modo === "manutencao" && inicio != null && inicio.getTime() > agora;
  return {
    modo,
    programada,
    // texto puro; a tela renderiza como texto (React escapa)
    mensagem: texto(bruto.mensagem)?.replace(/[<>\u0000-\u001f\u007f]/g, " ") ?? null,
    inicio,
    previsaoFim,
    expiraEm,
    componentes: normalizarComponentes(bruto.componentes),
    // só o servidor decide (admin autenticado); cliente não infere papel
    bypassPermitido: bruto.bypass_permitido === true,
  };
}

/**
 * Qual tela mostrar. `status` null (não medido) + online + sem falha repetida
 * = nenhuma tela. Manutenção em andamento bloqueia; o resto é aviso.
 */
export function telaDoEstado({ status, offline = false, falhasSeguidas = 0, bypassAtivo = false } = {}) {
  if (status?.modo === "manutencao" && !status.programada && !bypassAtivo) return "manutencao";
  if (offline) return "offline";
  if (status?.modo === "manutencao" && status.programada) return "programada";
  if (status?.modo === "somente_leitura") return "somente_leitura";
  if (status?.modo === "degradado") return "degradado";
  if (status?.modo === "manutencao" && bypassAtivo) return "bypass";
  if (falhasSeguidas >= 2) return "sem_resposta";
  return null;
}

/** Intervalo do próximo polling: curto fora do normal, longo no normal, backoff em falha. */
export function esperaPoll({ status, falhasSeguidas = 0 } = {}) {
  if (falhasSeguidas > 0) {
    return Math.min(esperaBackoff(falhasSeguidas - 1, { baseMs: 5000, tetoMs: 60000, jitterMs: 0, aleatorio: () => 0 }), 60000);
  }
  return status && status.modo !== "normal" ? 15000 : 60000;
}

/**
 * Fetch real ao endpoint de status, com ms medido de verdade.
 * 503 com corpo JSON é lido (manutenção costuma responder 503 + payload).
 * Nunca lança: devolve { ok, httpStatus, ms, status, erro }.
 */
export async function buscarStatus({ url, headers = {}, fetchImpl = globalThis.fetch, signal, agora = () => performance.now() } = {}) {
  const t0 = agora();
  try {
    const limite = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : null;
    const sinal = signal && limite && AbortSignal.any ? AbortSignal.any([signal, limite]) : signal || limite;
    const res = await fetchImpl(url, { method: "GET", headers: { accept: "application/json", ...headers }, signal: sinal, cache: "no-store" });
    const ms = Math.max(0, Math.round(agora() - t0));
    let corpo = null;
    try { corpo = await res.json(); } catch { corpo = null; }
    const status = normalizarStatus(corpo);
    if (status) return { ok: true, httpStatus: res.status, ms, status, erro: null };
    if (res.ok && corpo && typeof corpo === "object") {
      // endpoint respondeu, mas ainda sem o contrato de modo: não medido, sem tela
      return { ok: true, httpStatus: res.status, ms, status: null, erro: null };
    }
    return {
      ok: false, httpStatus: res.status, ms, status: null,
      erro: `O servidor respondeu HTTP ${res.status} sem um estado válido.`,
    };
  } catch (e) {
    const ms = Math.max(0, Math.round(agora() - t0));
    if (e?.name === "AbortError") return { ok: false, httpStatus: null, ms, status: null, erro: "Verificação cancelada.", abortado: true };
    return {
      ok: false, httpStatus: null, ms, status: null,
      erro: e?.name === "TimeoutError" ? "Tempo esgotado esperando o servidor." : "Não foi possível alcançar o servidor.",
    };
  }
}

/**
 * Tempo restante legível até um instante informado pelo servidor.
 * Sem instante válido ou já vencido devolve null — contagem nunca inventada.
 */
export function tempoRestanteTexto(alvo, agoraMs = Date.now()) {
  const t = alvo instanceof Date ? alvo.getTime() : Date.parse(alvo);
  if (!Number.isFinite(t) || !Number.isFinite(agoraMs)) return null;
  const seg = Math.ceil((t - agoraMs) / 1000);
  if (seg <= 0) return null;
  if (seg < 60) return `${seg} s`;
  const min = Math.ceil(seg / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const restoMin = min % 60;
  if (h < 24) return restoMin ? `${h} h ${restoMin} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} d ${h % 24} h`;
}

export function formatarDataHora(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function formatarHora(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
