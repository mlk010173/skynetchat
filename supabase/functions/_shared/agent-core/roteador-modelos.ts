// SKYNET Agent Core · Model Router (núcleo puro/testável, relógio e sono injetáveis).
//
// Complementa o router.ts existente (que monta a fila a partir do catálogo
// SKYNET_CATALOG/SKYNET_MODELS + saúde no banco): aqui vive o registro
// dinâmico por especialidade, a seleção auto/manual por modo, e a execução
// com fallback, retry com backoff, timeout, circuit breaker, limite de
// concorrência e medição de latência (EWMA). Sem rede própria: quem chama
// o provedor é a função `executar` injetada (ver provedores.ts).

import { orcamentoDoModo, type ModoInteligencia, type TierModelo } from "./modos.ts";
import type { Especialidade } from "./orquestrador.ts";

export interface ModeloRegistrado {
  id: string;
  provider: string;
  label: string;
  tier: TierModelo;
  priority: number; // menor = preferido
  especialidades: Especialidade[];
}

export interface SaudeModelo {
  ok: number;
  fail: number;
  /** latência média móvel (EWMA) em ms; 0 = sem amostra */
  latenciaMs: number;
  ultimoErro: string | null;
}

/** Infere especialidades pelo id/tier quando o catálogo não as declara. */
export function especialidadesDe(id: string, tier: TierModelo): Especialidade[] {
  const s = id.toLowerCase();
  const out = new Set<Especialidade>(["geral"]);
  if (/coder|code|devstral|starcoder|qwen[^/]*coder/.test(s)) out.add("codigo");
  if (/reason|thinking|deepseek-r1|(^|[-/])o[134](-|$)|nemotron[^/]*ultra|550b/.test(s)) out.add("raciocinio");
  if (/vision|-vl\b|llava|pixtral|multimodal/.test(s)) out.add("visao");
  if (/flux|stable-diffusion|sdxl|imagen|cosmos/.test(s)) out.add("midia");
  if (tier === "rapido" || /bolt|lightning|mini|nano|small|8b|3b/.test(s)) out.add("rapido");
  if (tier === "potente" || tier === "raciocinio") out.add("raciocinio");
  if (tier === "equilibrado") out.add("pesquisa");
  return [...out];
}

// ------------------------------------------------------------- circuit breaker
export type EstadoCircuito = "fechado" | "aberto" | "meio-aberto";

export class CircuitBreaker {
  falhasSeguidas = 0;
  abertoAte = 0;
  provaEmVoo = false;
  opts: { limiarFalhas?: number; janelaAbertoMs?: number; agora?: () => number };
  constructor(opts: { limiarFalhas?: number; janelaAbertoMs?: number; agora?: () => number } = {}) {
    this.opts = opts;
  }
  agoraInterno() { return this.opts.agora?.() ?? Date.now(); }
  get estado(): EstadoCircuito {
    if (this.abertoAte > this.agoraInterno()) return "aberto";
    if (this.abertoAte > 0) return "meio-aberto";
    return "fechado";
  }
  /** Pode tentar agora? Meio-aberto deixa passar UMA prova por vez. */
  permite(): boolean {
    const e = this.estado;
    if (e === "fechado") return true;
    if (e === "aberto") return false;
    if (this.provaEmVoo) return false;
    this.provaEmVoo = true;
    return true;
  }
  sucesso(): void {
    this.falhasSeguidas = 0;
    this.abertoAte = 0;
    this.provaEmVoo = false;
  }
  falha(): void {
    this.provaEmVoo = false;
    this.falhasSeguidas++;
    const limiar = this.opts.limiarFalhas ?? 3;
    if (this.estado === "meio-aberto" || this.falhasSeguidas >= limiar) {
      this.abertoAte = this.agoraInterno() + (this.opts.janelaAbertoMs ?? 30_000);
    }
  }
  get falhas(): number { return this.falhasSeguidas; }
}

// ------------------------------------------------------------- concorrência
/** Semáforo simples: no máximo N execuções simultâneas, resto espera em fila. */
export class LimitadorConcorrencia {
  ativos = 0;
  fila: (() => void)[] = [];
  maximo: number;
  constructor(maximo: number) {
    this.maximo = maximo;
    if (maximo < 1) throw new Error("concorrência máxima precisa ser >= 1");
  }
  get emUso(): number { return this.ativos; }
  get esperando(): number { return this.fila.length; }
  async executar<T>(fn: () => Promise<T>): Promise<T> {
    if (this.ativos >= this.maximo) {
      await new Promise<void>((resolve) => this.fila.push(resolve));
    }
    this.ativos++;
    try {
      return await fn();
    } finally {
      this.ativos--;
      this.fila.shift()?.();
    }
  }
}

// ------------------------------------------------------------- retry / timeout
export interface OpcoesRetry {
  tentativas?: number; // total, incluindo a 1ª
  baseMs?: number;
  tetoMs?: number;
  /** jitter 0..1 (fração aleatória somada); injetável p/ teste determinístico */
  aleatorio?: () => number;
  dormir?: (ms: number) => Promise<void>;
  /** decide se o erro merece nova tentativa (padrão: 429/5xx/timeout/rede) */
  repetivel?: (erro: unknown) => boolean;
}

/** Backoff exponencial com jitter: base * 2^(n-1), limitado ao teto. */
export function backoffMs(tentativa: number, opts: OpcoesRetry = {}): number {
  const base = opts.baseMs ?? 250;
  const teto = opts.tetoMs ?? 4_000;
  const bruto = Math.min(teto, base * 2 ** Math.max(0, tentativa - 1));
  const jitter = bruto * 0.25 * (opts.aleatorio?.() ?? Math.random());
  return Math.round(bruto + jitter);
}

export function erroRepetivel(erro: unknown): boolean {
  const e = erro as { status?: number; name?: string; message?: string } | null;
  if (!e) return false;
  if (typeof e.status === "number") return e.status === 429 || e.status >= 500;
  const texto = `${e.name ?? ""} ${e.message ?? ""}`.toLowerCase();
  return /timeout|timed out|abort|econnreset|fetch failed|network|429|50[0-9]/.test(texto);
}

const dormirPadrao = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function comRetry<T>(fn: (tentativa: number) => Promise<T>, opts: OpcoesRetry = {}): Promise<T> {
  const total = Math.max(1, opts.tentativas ?? 3);
  const repetivel = opts.repetivel ?? erroRepetivel;
  const dormir = opts.dormir ?? dormirPadrao;
  let ultimo: unknown;
  for (let tentativa = 1; tentativa <= total; tentativa++) {
    try {
      return await fn(tentativa);
    } catch (erro) {
      ultimo = erro;
      if (tentativa >= total || !repetivel(erro)) throw erro;
      await dormir(backoffMs(tentativa, opts));
    }
  }
  throw ultimo;
}

export class ErroTimeout extends Error {
  constructor(ms: number) {
    super(`timeout após ${ms}ms`);
    this.name = "ErroTimeout";
  }
}

export async function comTimeout<T>(fn: (sinal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(ctrl.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctrl.abort();
          reject(new ErroTimeout(ms));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ------------------------------------------------------------- registro + seleção
export interface OpcoesSelecao {
  modo?: ModoInteligencia;
  especialidade?: Especialidade;
  /** id pedido manualmente: abre a fila, resto vira rede de segurança */
  manual?: string;
  complexidade?: number;
  maxCandidatos?: number;
}

export class RegistroModelos {
  modelos = new Map<string, ModeloRegistrado>();
  saudeMapa = new Map<string, SaudeModelo>();
  circuitos = new Map<string, CircuitBreaker>();
  opts: { agora?: () => number; limiarFalhas?: number; janelaAbertoMs?: number };
  constructor(opts: { agora?: () => number; limiarFalhas?: number; janelaAbertoMs?: number } = {}) {
    this.opts = opts;
  }

  registrar(modelo: Omit<ModeloRegistrado, "especialidades"> & { especialidades?: Especialidade[] }): ModeloRegistrado {
    const completo: ModeloRegistrado = {
      ...modelo,
      especialidades: modelo.especialidades?.length
        ? modelo.especialidades
        : especialidadesDe(modelo.id, modelo.tier),
    };
    this.modelos.set(`${completo.provider}:${completo.id}`, completo);
    return completo;
  }

  /** Sincroniza com o catálogo existente (router.ts catalog()/SKYNET_CATALOG). */
  sincronizarCatalogo(catalogo: { id: string; provider: string; label: string; tier: TierModelo; priority: number }[]): void {
    const chaves = new Set<string>();
    for (const m of catalogo) {
      chaves.add(`${m.provider}:${m.id}`);
      if (!this.modelos.has(`${m.provider}:${m.id}`)) this.registrar(m);
    }
    for (const chave of [...this.modelos.keys()]) {
      if (!chaves.has(chave)) this.modelos.delete(chave); // saiu do catálogo: sai do registro
    }
  }

  listar(): ModeloRegistrado[] { return [...this.modelos.values()]; }

  circuitoDe(id: string): CircuitBreaker {
    let c = this.circuitos.get(id);
    if (!c) {
      c = new CircuitBreaker({
        limiarFalhas: this.opts.limiarFalhas,
        janelaAbertoMs: this.opts.janelaAbertoMs,
        agora: this.opts.agora,
      });
      this.circuitos.set(id, c);
    }
    return c;
  }

  saudeDe(id: string): SaudeModelo {
    return this.saudeMapa.get(id) ?? { ok: 0, fail: 0, latenciaMs: 0, ultimoErro: null };
  }

  registrarResultado(id: string, sucesso: boolean, ms: number, erro?: string): void {
    const s = this.saudeDe(id);
    if (sucesso) {
      s.ok++;
      s.latenciaMs = s.latenciaMs ? Math.round(s.latenciaMs * 0.7 + ms * 0.3) : ms;
      s.ultimoErro = null;
      this.circuitoDe(id).sucesso();
    } else {
      s.fail++;
      s.ultimoErro = (erro ?? "erro").slice(0, 180);
      this.circuitoDe(id).falha();
    }
    this.saudeMapa.set(id, s);
  }

  pontuar(m: ModeloRegistrado, opts: OpcoesSelecao, tiers: TierModelo[]): number {
    const s = this.saudeDe(m.id);
    const total = s.ok + s.fail;
    const taxa = total === 0 ? 0.85 : s.ok / total;
    let pontos = 100 * taxa - m.priority * 0.8;
    if (s.latenciaMs > 0) pontos -= Math.min(s.latenciaMs / 1000, 30) * 1.6;
    const idxTier = tiers.indexOf(m.tier);
    if (idxTier >= 0) pontos += (tiers.length - idxTier) * 6; // tier preferido do modo pesa
    if (opts.especialidade && opts.especialidade !== "geral") {
      pontos += m.especialidades.includes(opts.especialidade) ? 25 : -10;
    }
    return pontos;
  }

  /**
   * Fila ordenada de candidatos. Manual abre a fila (mesmo com circuito
   * aberto: pedido explícito do usuário é respeitado); no automático,
   * circuito aberto sai da fila — se todos estiverem abertos, devolve
   * todos (melhor tentar do que calar, mesma regra do router.ts).
   */
  selecionar(opts: OpcoesSelecao = {}): ModeloRegistrado[] {
    const orcamento = orcamentoDoModo(opts.modo ?? "automatico", opts.complexidade ?? 0.5);
    const teto = opts.maxCandidatos ?? orcamento.maxCandidatos;
    const todos = this.listar();
    if (!todos.length) return [];

    const manual = opts.manual
      ? todos.find((m) => m.id.toLowerCase() === opts.manual!.trim().toLowerCase())
      : undefined;
    const ordenados = [...todos].sort(
      (a, b) => this.pontuar(b, opts, orcamento.tiersPreferidos) - this.pontuar(a, opts, orcamento.tiersPreferidos),
    );
    const abertos = new Set(todos.filter((m) => this.circuitoDe(m.id).estado === "aberto").map((m) => m.id));
    const disponiveis = ordenados.filter((m) => !abertos.has(m.id));
    let fila = disponiveis.length ? disponiveis : ordenados;
    if (manual) fila = [manual, ...fila.filter((m) => m.id !== manual.id)];
    return fila.slice(0, Math.max(1, teto));
  }
}

// ------------------------------------------------------------- execução com fallback
export interface ResultadoExecucao<T> {
  valor: T;
  modelo: ModeloRegistrado;
  /** ids tentados, na ordem (inclui o que respondeu) */
  tentativas: string[];
  latenciaMs: number;
}

export interface OpcoesExecucao extends OpcoesRetry {
  timeoutMs?: number;
  /** teto total somando candidatos; estourou, para de tentar */
  orcamentoTotalMs?: number;
  limitador?: LimitadorConcorrencia;
  agora?: () => number;
}

/**
 * Tenta cada candidato com retry+timeout; erro não repetível ou retry
 * esgotado cai para o próximo (fallback). Registra saúde/latência e
 * alimenta o circuit breaker de cada modelo no registro.
 */
export async function executarComFallback<T>(
  registro: RegistroModelos,
  candidatos: ModeloRegistrado[],
  executar: (modelo: ModeloRegistrado, sinal: AbortSignal) => Promise<T>,
  opts: OpcoesExecucao = {},
): Promise<ResultadoExecucao<T>> {
  const agora = opts.agora ?? Date.now;
  const inicio = agora();
  const tentativas: string[] = [];
  let ultimoErro: unknown = new Error("nenhum candidato");

  for (const modelo of candidatos) {
    if (opts.orcamentoTotalMs && agora() - inicio >= opts.orcamentoTotalMs) break;
    const circuito = registro.circuitoDe(modelo.id);
    // aberto (ou prova meio-aberta já em voo) pula — exceto se for o último
    // candidato e ninguém tentou ainda: melhor tentar do que calar.
    const ultimoRecurso = tentativas.length === 0 && modelo === candidatos[candidatos.length - 1];
    if (!circuito.permite() && !ultimoRecurso) continue;
    tentativas.push(modelo.id);
    const inicioModelo = agora();
    try {
      const rodar = () =>
        comRetry(
          () => comTimeout((sinal) => executar(modelo, sinal), opts.timeoutMs ?? 8_000),
          opts,
        );
      const valor = opts.limitador ? await opts.limitador.executar(rodar) : await rodar();
      const latenciaMs = agora() - inicioModelo;
      registro.registrarResultado(modelo.id, true, latenciaMs);
      return { valor, modelo, tentativas, latenciaMs };
    } catch (erro) {
      ultimoErro = erro;
      registro.registrarResultado(
        modelo.id,
        false,
        agora() - inicioModelo,
        erro instanceof Error ? erro.message : String(erro),
      );
    }
  }
  throw ultimoErro;
}
