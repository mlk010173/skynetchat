// Cancelamento ponta a ponta (AbortSignal real) — lógica pura, testável em
// Node (tests/cancelamento.test.mts) sem Deno nem rede.
//
// Contrato:
// - Um único AbortController por execução (chat) é a fonte da verdade:
//   req.signal (cliente desconectou) e o cancel() do ReadableStream abortam
//   o MESMO controlador, e todo fetch/ferramenta/fonte recebe esse sinal
//   combinado com o seu timeout próprio — nunca só o timeout.
// - Cancelado nunca vira failed/completed e nenhum evento sai depois do
//   terminal: o portão de terminal abaixo é quem garante isso no emissor,
//   mesmo se uma ferramenta/resposta direta terminar tarde.

/** Erro de cancelamento com nome estável (AbortError, como o fetch). */
export function erroCancelamento(motivo = "execução cancelada"): Error {
  const e = new Error(motivo);
  e.name = "AbortError";
  return e;
}

/** true se o erro é abort/cancelamento (e não falha real da operação). */
export function ehCancelamento(erro: unknown, sinal?: AbortSignal | null): boolean {
  if (sinal?.aborted) return true;
  const nome = String((erro as Error)?.name ?? "");
  // TimeoutError é prazo da operação, não cancelamento do cliente.
  return nome === "AbortError";
}

/** Lança AbortError se o sinal já foi abortado (checkpoint entre etapas). */
export function lancarSeCancelado(sinal?: AbortSignal | null): void {
  if (sinal?.aborted) {
    throw sinal.reason instanceof Error ? sinal.reason : erroCancelamento();
  }
}

/**
 * Combina sinais (cancelamento do cliente + timeout da operação etc.).
 * Usa AbortSignal.any quando existe; senão liga manualmente. Sinais
 * ausentes são ignorados; sem nenhum sinal, devolve um que nunca aborta.
 */
export function combinarSinais(
  ...sinais: (AbortSignal | null | undefined)[]
): AbortSignal {
  const validos = sinais.filter((s): s is AbortSignal => Boolean(s));
  if (!validos.length) return new AbortController().signal;
  if (validos.length === 1) return validos[0];
  const qualquer = (AbortSignal as unknown as {
    any?: (s: AbortSignal[]) => AbortSignal;
  }).any;
  if (typeof qualquer === "function") return qualquer(validos);
  const ctl = new AbortController();
  for (const s of validos) {
    if (s.aborted) {
      ctl.abort(s.reason);
      break;
    }
    s.addEventListener("abort", () => ctl.abort(s.reason), { once: true });
  }
  return ctl.signal;
}

/** Sinal da operação: cancelamento do cliente OU timeout próprio. */
export function sinalComTimeout(
  sinal: AbortSignal | null | undefined,
  timeoutMs: number,
): AbortSignal {
  return combinarSinais(sinal, AbortSignal.timeout(Math.max(timeoutMs, 1)));
}

/**
 * Liga um sinal externo (req.signal) a um controlador próprio: abortar o
 * externo aborta o controlador com o mesmo motivo. Devolve o desligar().
 */
export function ligarSinal(
  ctl: AbortController,
  externo?: AbortSignal | null,
): () => void {
  if (!externo) return () => {};
  if (externo.aborted) {
    ctl.abort(externo.reason);
    return () => {};
  }
  const aoAbortar = () => ctl.abort(externo.reason);
  externo.addEventListener("abort", aoAbortar, { once: true });
  return () => externo.removeEventListener("abort", aoAbortar);
}

// ---- portão de terminal único ---------------------------------------------

export const TERMINAIS_ATIVIDADE = new Set([
  "agent.completed",
  "agent.failed",
  "agent.waiting",
  "agent.cancelled",
]);

export interface PortaoTerminal {
  /**
   * Registra um evento: true se ele pode sair. Depois do primeiro terminal
   * NADA sai (nem outro terminal, nem evento comum tardio de ferramenta/
   * fonte que terminou depois do cancelamento).
   */
  podeEmitir(type: string): boolean;
  /** Tipo terminal já registrado, ou null se a execução segue aberta. */
  terminal(): string | null;
  finalizado(): boolean;
}

export function criarPortaoTerminal(): PortaoTerminal {
  let terminal: string | null = null;
  return {
    podeEmitir(type: string): boolean {
      if (terminal) return false;
      if (TERMINAIS_ATIVIDADE.has(type)) terminal = type;
      return true;
    },
    terminal: () => terminal,
    finalizado: () => terminal !== null,
  };
}
