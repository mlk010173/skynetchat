// ============================================================================
// SKYNET · observabilidade — NÚCLEO PURO (sem rede, sem Deno, sem imports)
// ----------------------------------------------------------------------------
// Um ID de execução correlaciona frontend -> edge function -> worker -> modelo.
// Logs são estruturados (um JSON por linha) e NUNCA carregam segredo nem
// conteúdo do usuário: chaves sensíveis são removidas, textos são mascarados
// e truncados. Métricas agregam latência/sucesso/erro/tokens/tarefas em
// memória do isolate (snapshot para log/painel; a persistência é uso_modelos).
// ============================================================================

/** Formato aceito do ID de execução (o mesmo da idempotência do chat). */
export const EXECUCAO_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function execucaoIdValido(v: unknown): v is string {
  return typeof v === "string" && EXECUCAO_RE.test(v);
}

/** Gera um ID novo (prefixo curto + aleatório). Nunca deriva de dado do usuário. */
export function novoExecucaoId(prefixo = "r"): string {
  const bruto = (globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`)
    .replace(/[^A-Za-z0-9_-]/g, "");
  const p = String(prefixo).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "r";
  return `${p}${bruto}`.slice(0, 48);
}

/**
 * Resolve o ID de correlação de uma requisição: corpo (execucaoId) tem
 * prioridade — é a chave de idempotência do chat —, depois os headers
 * x-execucao-id / x-request-id. Valor inválido é ignorado (nunca ecoado),
 * e sem nenhum válido gera um novo. `doCliente` diz se veio de fora.
 */
export function resolverExecucaoId(
  headers: { get(nome: string): string | null } | Record<string, string | undefined> | null | undefined,
  corpo?: { execucaoId?: unknown } | null,
): { id: string; doCliente: boolean } {
  if (execucaoIdValido(corpo?.execucaoId)) return { id: corpo.execucaoId, doCliente: true };
  const ler = (nome: string): string | null => {
    if (!headers) return null;
    if (typeof (headers as any).get === "function") return (headers as any).get(nome);
    const rec = headers as Record<string, string | undefined>;
    return rec[nome] ?? rec[nome.toLowerCase()] ?? null;
  };
  for (const nome of ["x-execucao-id", "x-request-id"]) {
    const v = ler(nome)?.trim();
    if (execucaoIdValido(v)) return { id: v, doCliente: true };
  }
  return { id: novoExecucaoId(), doCliente: false };
}

/** Headers de correlação para propagar a chamada interna/worker e a resposta. */
export function headersCorrelacao(id: string): Record<string, string> {
  return execucaoIdValido(id) ? { "x-execucao-id": id } : {};
}

/* ------------------------------------------------------------------ redação */

const CHAVES_SENSIVEIS =
  /(authorization|cookie|x-session|apikey|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|senha|password|passwd|credential|private[_-]?key|service[_-]?role)/i;
/** Conteúdo do usuário não vai para log: só metadados (tamanho, contagem). */
const CHAVES_CONTEUDO =
  /^(content|conteudo|prompt|texto|mensagem|message|resposta|response|body|corpo|pergunta|query|consulta|email|e-mail)$/i;

const MASCARAS: [RegExp, string][] = [
  [/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/g, "eyJ...•"],
  [/\b(sk-|sk_|nvapi-|gsk_|gh[pousr]_|github_pat_|sbp_|sb_secret_|AKIA|AIza|xox[baprs]-)[A-Za-z0-9_-]{6,}/g, "$1•••"],
  [/\bbearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer •••"],
  [/[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, "•••@•••"],
  [/(postgres|postgresql|mysql|mongodb(\+srv)?|redis):\/\/[^\s]+/gi, "$1://•••"],
];

/** Mascara segredos/e-mails reconhecíveis num texto curto de log. */
export function mascararTexto(texto: unknown, limite = 240): string {
  let t = String(texto ?? "");
  for (const [re, troca] of MASCARAS) t = t.replace(re, troca);
  return t.length > limite ? `${t.slice(0, limite - 1)}…` : t;
}

/**
 * Limpa um objeto para log: remove chaves sensíveis e de conteúdo, mascara
 * strings, limita profundidade/tamanho. O resultado é seguro para console.
 */
export function limparParaLog(valor: unknown, profundidade = 0): unknown {
  if (valor === null || valor === undefined) return valor ?? null;
  if (typeof valor === "number" || typeof valor === "boolean") return valor;
  if (typeof valor === "string") return mascararTexto(valor);
  if (valor instanceof Error) return { erro: valor.name, mensagem: mascararTexto(valor.message, 160) };
  if (Array.isArray(valor)) {
    if (profundidade >= 3) return `[${valor.length} itens]`;
    return valor.slice(0, 20).map((v) => limparParaLog(v, profundidade + 1));
  }
  if (typeof valor === "object") {
    if (profundidade >= 3) return "[objeto]";
    const saida: Record<string, unknown> = {};
    for (const [chave, v] of Object.entries(valor as Record<string, unknown>).slice(0, 40)) {
      // contagem de tokens é métrica, não credencial
      if (CHAVES_SENSIVEIS.test(chave) && !/^tokens(_|Entrada|Saida|Estimados)/.test(chave)) continue;
      if (CHAVES_CONTEUDO.test(chave)) {
        saida[`${chave}_chars`] = typeof v === "string" ? v.length : null;
        continue;
      }
      saida[chave] = limparParaLog(v, profundidade + 1);
    }
    return saida;
  }
  return mascararTexto(String(valor), 80);
}

/* ---------------------------------------------------------------------- log */

export type NivelLog = "debug" | "info" | "warn" | "error";

export interface EventoLog {
  servico: string;
  evento: string;
  nivel?: NivelLog;
  execucaoId?: string | null;
  duracaoMs?: number | null;
  status?: number | null;
  ok?: boolean | null;
  modelo?: string | null;
  provedor?: string | null;
  tokensEntrada?: number | null;
  tokensSaida?: number | null;
  tokensEstimados?: boolean | null;
  tarefas?: number | null;
  erroCodigo?: string | null;
  [chave: string]: unknown;
}

/** Monta o registro estruturado (sem emitir). Campos nulos são omitidos. */
export function montarLog(e: EventoLog, agora = new Date()): Record<string, unknown> {
  const { servico, evento, nivel, execucaoId, ...resto } = e;
  const base: Record<string, unknown> = {
    ts: agora.toISOString(),
    nivel: nivel ?? "info",
    servico: mascararTexto(servico, 40),
    evento: mascararTexto(evento, 80),
  };
  if (execucaoIdValido(execucaoId)) base.execucao_id = execucaoId;
  const limpo = limparParaLog(resto) as Record<string, unknown>;
  for (const [k, v] of Object.entries(limpo)) {
    if (v !== null && v !== undefined) base[k] = v;
  }
  return base;
}

/**
 * Emite uma linha JSON. `destino` é injetável para teste; o padrão é o
 * console do runtime (Supabase/Render coletam stdout/stderr).
 */
export function registrarLog(
  e: EventoLog,
  destino: (linha: string, nivel: NivelLog) => void = (linha, nivel) => {
    if (nivel === "error") console.error(linha);
    else if (nivel === "warn") console.warn(linha);
    else console.log(linha);
  },
): Record<string, unknown> {
  const registro = montarLog(e);
  try {
    destino(JSON.stringify(registro), (registro.nivel as NivelLog) ?? "info");
  } catch { /* log nunca derruba a requisição */ }
  return registro;
}

/* ------------------------------------------------------------------ métricas */

export interface AmostraMetrica {
  /** ex.: "chat", "memorias.buscar", "modelo", "tarefa" */
  operacao: string;
  ok: boolean;
  duracaoMs?: number | null;
  tokensEntrada?: number | null;
  tokensSaida?: number | null;
  tarefas?: number | null;
}

export interface ResumoOperacao {
  operacao: string;
  total: number;
  sucessos: number;
  erros: number;
  taxaErro: number;
  latenciaMediaMs: number | null;
  latenciaP95Ms: number | null;
  tokensEntrada: number;
  tokensSaida: number;
  tarefas: number;
}

const percentil = (ordenados: number[], p: number): number | null => {
  if (!ordenados.length) return null;
  const i = Math.min(ordenados.length - 1, Math.ceil((p / 100) * ordenados.length) - 1);
  return ordenados[Math.max(0, i)];
};

/**
 * Agregador em memória (por isolate/processo). Guarda só números — nenhum
 * conteúdo. Serve para snapshot em log de saúde e para teste; a série
 * histórica persistida continua sendo uso_modelos/atividades_agente.
 */
export class ColetorMetricas {
  private porOperacao = new Map<string, {
    total: number; sucessos: number; latencias: number[];
    tokensEntrada: number; tokensSaida: number; tarefas: number;
  }>();

  private maxLatencias: number;
  constructor(maxLatencias = 500) {
    this.maxLatencias = maxLatencias;
  }

  registrar(a: AmostraMetrica): void {
    const op = String(a.operacao ?? "").slice(0, 60) || "desconhecida";
    let e = this.porOperacao.get(op);
    if (!e) {
      e = { total: 0, sucessos: 0, latencias: [], tokensEntrada: 0, tokensSaida: 0, tarefas: 0 };
      this.porOperacao.set(op, e);
    }
    e.total += 1;
    if (a.ok) e.sucessos += 1;
    if (Number.isFinite(a.duracaoMs) && (a.duracaoMs as number) >= 0) {
      e.latencias.push(Math.round(a.duracaoMs as number));
      if (e.latencias.length > this.maxLatencias) e.latencias.splice(0, e.latencias.length - this.maxLatencias);
    }
    if (Number.isFinite(a.tokensEntrada)) e.tokensEntrada += Math.max(0, Math.round(a.tokensEntrada as number));
    if (Number.isFinite(a.tokensSaida)) e.tokensSaida += Math.max(0, Math.round(a.tokensSaida as number));
    if (Number.isFinite(a.tarefas)) e.tarefas += Math.max(0, Math.round(a.tarefas as number));
  }

  resumo(): ResumoOperacao[] {
    return [...this.porOperacao.entries()].map(([operacao, e]) => {
      const ord = [...e.latencias].sort((x, y) => x - y);
      return {
        operacao,
        total: e.total,
        sucessos: e.sucessos,
        erros: e.total - e.sucessos,
        taxaErro: e.total ? (e.total - e.sucessos) / e.total : 0,
        latenciaMediaMs: ord.length ? Math.round(ord.reduce((s, n) => s + n, 0) / ord.length) : null,
        latenciaP95Ms: percentil(ord, 95),
        tokensEntrada: e.tokensEntrada,
        tokensSaida: e.tokensSaida,
        tarefas: e.tarefas,
      };
    }).sort((a, b) => a.operacao.localeCompare(b.operacao));
  }

  limpar(): void {
    this.porOperacao.clear();
  }
}

/** Coletor compartilhado do isolate (edge functions importam este). */
export const metricas = new ColetorMetricas();
