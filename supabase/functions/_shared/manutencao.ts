// manutencao — núcleo puro do estado de manutenção (sem Deno/rede,
// testável em Node: tests/manutencao-estado.test.mts).
//
// Fonte real de verdade: tabela public.manutencao_estado (singleton),
// escrita só pela RPC manutencao_definir via Edge Function
// `manutencao` atrás do RBAC admin existente (ehAdmin). Este módulo
// só valida o pedido do admin e monta a resposta pública.
//
// Regras honestas:
// - previsao_retorno é OPCIONAL e só existe se o admin informou uma
//   real; null = "sem previsão" (nunca inventar ETA).
// - Status indisponível (tabela ausente, erro, timeout) NÃO trava o
//   site: resposta fail-open com medido=false e modo=null — o
//   frontend mostra "não medido/indisponível", nunca uma tela de
//   manutenção falsa nem um "normal" fingido.

export const MODOS_MANUTENCAO = [
  "normal",
  "manutencao",
  "somente_leitura",
  "degradado",
] as const;
export type ModoManutencao = (typeof MODOS_MANUTENCAO)[number];

export const MENSAGEM_MAX = 500;
export const COMPONENTES_MAX = 12;
const COMPONENTE_RE = /^[a-z0-9_-]{1,40}$/;

export type PedidoManutencao = {
  modo: ModoManutencao;
  mensagem: string | null;
  previsaoRetorno: string | null;
  /** Prazo duro: ao passar, o modo efetivo volta a normal sozinho
   * (auto-desligar preguiçoso, calculado no servidor a cada leitura/
   * guard — sem cron). null = sem prazo (só admin desliga). */
  expiraEm: string | null;
  componentes: string[];
};

/** Teto do prazo de auto-desligar: 7 dias (decisão pendente do Pedro). */
export const EXPIRA_MAX_MS = 7 * 24 * 3600_000;

/**
 * Anti-XSS da mensagem pública: texto puro, sem marcação. Remove tags,
 * controles e qualquer < >. O frontend também renderiza como texto
 * (React) e a página estática usa textContent — defesa em camadas.
 */
export function sanitizarMensagem(bruto: unknown): string | null {
  if (typeof bruto !== "string") return null;
  const limpo = bruto
    .replace(/<[^>]*>/g, " ")
    .replace(/[<>\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MENSAGEM_MAX);
  return limpo || null;
}

export type LinhaEstado = {
  modo?: unknown;
  mensagem?: unknown;
  inicio?: unknown;
  previsao_retorno?: unknown;
  expira_em?: unknown;
  componentes?: unknown;
  versao?: unknown;
  atualizado_em?: unknown;
};

/** Normaliza componentes: slug minúsculo, sem duplicata, teto de 12. */
export function normalizarComponentes(bruto: unknown): string[] | null {
  if (bruto === undefined || bruto === null) return [];
  if (!Array.isArray(bruto)) return null;
  const vistos = new Set<string>();
  for (const item of bruto) {
    if (typeof item !== "string") return null;
    const slug = item.trim().toLowerCase();
    if (!COMPONENTE_RE.test(slug)) return null;
    vistos.add(slug);
  }
  if (vistos.size > COMPONENTES_MAX) return null;
  return [...vistos];
}

/**
 * Valida o corpo do POST do admin. `agoraMs` injetável p/ teste.
 * Voltar ao normal limpa mensagem/previsão/componentes (a RPC faz o
 * mesmo no banco; aqui a resposta já nasce coerente).
 */
export function validarPedido(
  corpo: unknown,
  agoraMs: number = Date.now(),
): { ok: true; valor: PedidoManutencao } | { ok: false; erro: string } {
  if (!corpo || typeof corpo !== "object" || Array.isArray(corpo)) {
    return { ok: false, erro: "corpo precisa ser um objeto JSON" };
  }
  const c = corpo as Record<string, unknown>;
  const modo = c.modo;
  if (typeof modo !== "string" || !(MODOS_MANUTENCAO as readonly string[]).includes(modo)) {
    return { ok: false, erro: `modo precisa ser um de: ${MODOS_MANUTENCAO.join(", ")}` };
  }
  if (modo === "normal") {
    return { ok: true, valor: { modo, mensagem: null, previsaoRetorno: null, expiraEm: null, componentes: [] } };
  }

  const mensagem = sanitizarMensagem(c.mensagem) ?? "";
  if (!mensagem) {
    return { ok: false, erro: "mensagem obrigatória fora do modo normal (a tela precisa explicar)" };
  }
  if (typeof c.mensagem === "string" && c.mensagem.trim().length > MENSAGEM_MAX) {
    return { ok: false, erro: `mensagem longa demais (máx ${MENSAGEM_MAX} caracteres)` };
  }

  let previsaoRetorno: string | null = null;
  const previsaoBruta = c.previsao_retorno ?? c.previsaoRetorno ?? null;
  if (previsaoBruta !== null && previsaoBruta !== undefined && previsaoBruta !== "") {
    if (typeof previsaoBruta !== "string") {
      return { ok: false, erro: "previsao_retorno precisa ser data ISO ou null" };
    }
    const ms = Date.parse(previsaoBruta);
    if (!Number.isFinite(ms)) {
      return { ok: false, erro: "previsao_retorno inválida (use ISO 8601 ou null = sem previsão)" };
    }
    if (ms <= agoraMs) {
      return { ok: false, erro: "previsao_retorno precisa estar no futuro (ou null = sem previsão)" };
    }
    previsaoRetorno = new Date(ms).toISOString();
  }

  // Prazo de auto-desligar: expira_em (ISO) ou prazo_minutos.
  let expiraEm: string | null = null;
  const expiraBruto = c.expira_em ?? c.expiraEm ?? null;
  if (c.prazo_minutos !== undefined && c.prazo_minutos !== null) {
    const min = Number(c.prazo_minutos);
    if (!Number.isFinite(min) || min <= 0 || min * 60_000 > EXPIRA_MAX_MS) {
      return { ok: false, erro: "prazo_minutos precisa ser > 0 e no máx 10080 (7 dias)" };
    }
    expiraEm = new Date(agoraMs + min * 60_000).toISOString();
  } else if (expiraBruto !== null && expiraBruto !== undefined && expiraBruto !== "") {
    const ms = typeof expiraBruto === "string" ? Date.parse(expiraBruto) : NaN;
    if (!Number.isFinite(ms) || ms <= agoraMs || ms - agoraMs > EXPIRA_MAX_MS) {
      return { ok: false, erro: "expira_em precisa ser ISO no futuro, no máx 7 dias (ou null = sem prazo)" };
    }
    expiraEm = new Date(ms).toISOString();
  }

  const componentes = normalizarComponentes(c.componentes);
  if (componentes === null) {
    return {
      ok: false,
      erro: `componentes precisa ser lista de slugs [a-z0-9_-] (máx ${COMPONENTES_MAX})`,
    };
  }

  return { ok: true, valor: { modo: modo as ModoManutencao, mensagem, previsaoRetorno, expiraEm, componentes } };
}

const textoOuNull = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v : null;

/**
 * Resposta pública a partir da linha real do banco. Linha ausente ou
 * modo desconhecido NÃO vira "normal": vira não medido (fail-open).
 */
/**
 * Modo efetivo: prazo vencido = normal (auto-desligar), mesmo com a
 * linha ainda gravada fora do normal. `expirado` sinaliza isso.
 */
export function modoEfetivo(
  linha: LinhaEstado | null | undefined,
  agoraMs: number = Date.now(),
): { modo: ModoManutencao | null; expirado: boolean } {
  const modo = linha?.modo;
  if (!linha || typeof modo !== "string" || !(MODOS_MANUTENCAO as readonly string[]).includes(modo)) {
    return { modo: null, expirado: false };
  }
  if (modo !== "normal" && typeof linha.expira_em === "string") {
    const ms = Date.parse(linha.expira_em);
    if (Number.isFinite(ms) && ms <= agoraMs) return { modo: "normal", expirado: true };
  }
  return { modo: modo as ModoManutencao, expirado: false };
}

export function montarRespostaPublica(
  linha: LinhaEstado | null | undefined,
  agora: Date = new Date(),
  opcoes: { bypassPermitido?: boolean } = {},
): Record<string, unknown> {
  const { modo, expirado } = modoEfetivo(linha, agora.getTime());
  if (!linha || !modo) {
    return respostaIndisponivel(agora);
  }
  const componentes = normalizarComponentes(linha.componentes) ?? [];
  return {
    ok: true,
    medido: true,
    modo,
    // Calculado NO SERVIDOR por requisitante (admin autenticado).
    // Cliente nunca decide bypass; anônimo/comum recebe false.
    bypass_permitido: modo !== "normal" && opcoes.bypassPermitido === true,
    auto_desligado: expirado,
    bloquear_uso: modo === "manutencao",
    somente_leitura: modo === "somente_leitura",
    degradado: modo === "degradado",
    mensagem: modo === "normal" ? null : sanitizarMensagem(linha.mensagem),
    inicio: modo === "normal" ? null : textoOuNull(linha.inicio),
    previsao_retorno: modo === "normal" ? null : textoOuNull(linha.previsao_retorno),
    expira_em: modo === "normal" ? null : textoOuNull(linha.expira_em),
    componentes: modo === "normal" ? [] : componentes,
    versao: typeof linha.versao === "number" ? linha.versao : null,
    atualizado_em: textoOuNull(linha.atualizado_em),
    verificado_em: agora.toISOString(),
    fonte: "supabase:manutencao_estado",
  };
}

/**
 * Fail-open honesto: o status não pôde ser medido. Não bloqueia uso,
 * não finge normalidade — o frontend exibe "não medido/indisponível"
 * e segue funcionando.
 */
export function respostaIndisponivel(agora: Date = new Date()): Record<string, unknown> {
  return {
    ok: true,
    medido: false,
    modo: null,
    rotulo: "não medido/indisponível",
    bypass_permitido: false,
    auto_desligado: false,
    bloquear_uso: false,
    somente_leitura: false,
    degradado: false,
    mensagem: null,
    inicio: null,
    previsao_retorno: null,
    expira_em: null,
    componentes: [],
    versao: null,
    atualizado_em: null,
    verificado_em: agora.toISOString(),
    fonte: "indisponivel",
    erro_codigo: "status_indisponivel",
  };
}

/**
 * Retry-After (segundos): dica de quando tentar de novo, NÃO promessa
 * de retorno. Com previsão futura usa o tempo até ela, limitado a
 * [60, 3600]; sem previsão, 60. Nunca inventa ETA na mensagem.
 */
export function retryAfterSegundos(
  linha: LinhaEstado | null | undefined,
  agoraMs: number = Date.now(),
): number {
  const alvo = [linha?.previsao_retorno, linha?.expira_em]
    .map((v) => (typeof v === "string" ? Date.parse(v) : NaN))
    .filter((ms) => Number.isFinite(ms) && ms > agoraMs)
    .sort((a, b) => a - b)[0];
  if (!alvo) return 60;
  return Math.min(3600, Math.max(60, Math.ceil((alvo - agoraMs) / 1000)));
}

export type DecisaoBloqueio =
  | { bloquear: false; motivo: "normal" | "degradado" | "nao_medido" | "admin" | "leitura" | "expirado" }
  | { bloquear: true; modo: "manutencao" | "somente_leitura"; retryAfter: number;
      mensagem: string | null; previsaoRetorno: string | null };

/**
 * Imposição no servidor (não só tela): escrita/geração é recusada em
 * manutencao e somente_leitura para não-admin. Leitura passa
 * (drenagem: ler histórico, sessão). degradado não bloqueia.
 * Não medido (linha ausente/erro) = fail-open honesto, não bloqueia.
 * Admin nunca é trancado (break-glass: entra e desliga).
 * `sistema=true` (tick de automações): bloqueia mesmo sendo interno —
 * automação de usuário não roda durante a manutenção.
 */
export function decidirBloqueio(op: {
  linha: LinhaEstado | null | undefined;
  escrita: boolean;
  admin?: boolean;
  sistema?: boolean;
  agoraMs?: number;
}): DecisaoBloqueio {
  const agoraMs = op.agoraMs ?? Date.now();
  const { modo, expirado } = modoEfetivo(op.linha, agoraMs);
  if (!modo) return { bloquear: false, motivo: "nao_medido" };
  if (expirado) return { bloquear: false, motivo: "expirado" };
  if (modo === "normal") return { bloquear: false, motivo: "normal" };
  if (modo === "degradado") return { bloquear: false, motivo: "degradado" };
  if (!op.escrita) return { bloquear: false, motivo: "leitura" };
  if (op.admin && !op.sistema) return { bloquear: false, motivo: "admin" };
  return {
    bloquear: true,
    modo,
    retryAfter: retryAfterSegundos(op.linha, agoraMs),
    mensagem: sanitizarMensagem(op.linha?.mensagem),
    previsaoRetorno: textoOuNull(op.linha?.previsao_retorno),
  };
}
