// Lógica pura do emissor de eventos de atividade do chat
// (supabase/functions/chat/index.ts). Separada do handler para ser testável
// em Node (tests/atividade-emissor.test.mts) sem Deno nem rede.
//
// Correções P0 (2026-12-31):
// 1. Persistência: todo insert de atividade é registrado via
//    EdgeRuntime.waitUntil (segundoPlano) — antes era `void`, e o isolate
//    podia ser encerrado ao fechar o stream, perdendo justamente o evento
//    terminal (agent.completed/failed/waiting/cancelled). Sem waitUntil
//    (dev/local), as promessas ficam rastreadas e quem fecha o stream
//    aguarda (com teto) antes de fechar.
// 2. agent.planning único por execução: plano/pensando/retomando mapeavam
//    todos para agent.planning e a timeline mostrava 2-3 "planejando".
//    Só a primeira etapa de planejamento emite; as etapas (quadro `etapa`)
//    continuam saindo normalmente para quem já as consome.
// 3. model.fallback honesto: só quando há origem E destino reais e
//    distintos. Tentativas > 1 sozinho não é fallback (no hedge o vencedor
//    pode ser o 1º lançado, com o 2º cancelado em paralelo). Destino
//    desconhecido ("auto"/vazio, sem vencedor) não emite evento inventado.

export interface EventoModelo {
  type: "model.selected" | "model.fallback";
  status: "running" | "retrying";
  title: string;
  message: string;
  metadata: Record<string, unknown>;
}

const TERMINAIS = new Set([
  "agent.completed",
  "agent.failed",
  "agent.waiting",
  "agent.cancelled",
]);

export function ehEventoTerminalAtividade(type: string): boolean {
  return TERMINAIS.has(type);
}

// ---- planning único -------------------------------------------------------

const FERRAMENTAS_PLANNING = new Set(["plano", "pensando", "retomando"]);

export interface ControlePlanning {
  /** true só na 1ª etapa de planejamento da execução. */
  deveEmitir(ferramenta: string): boolean;
  emitido(): boolean;
}

export function criarControlePlanning(): ControlePlanning {
  let jaEmitiu = false;
  return {
    deveEmitir(ferramenta: string): boolean {
      if (!FERRAMENTAS_PLANNING.has(ferramenta)) return false;
      if (jaEmitiu) return false;
      jaEmitiu = true;
      return true;
    },
    emitido: () => jaEmitiu,
  };
}

// ---- model.selected / model.fallback --------------------------------------

// Tentativas chegam como "modelo", "modelo!" (falhou) ou "modelo~"
// (cancelado pelo hedge — não é falha do modelo).
export function analisarTentativas(
  tentativas: readonly string[],
): { id: string; estado: "" | "!" | "~" }[] {
  return (tentativas ?? [])
    .map((t) => {
      const bruto = String(t ?? "").trim();
      const estado = bruto.endsWith("!") || bruto.endsWith("~")
        ? (bruto.slice(-1) as "!" | "~")
        : "";
      return { id: estado ? bruto.slice(0, -1) : bruto, estado };
    })
    .filter((t) => t.id.length > 0);
}

const modeloReal = (m: string | null | undefined): string | null => {
  const id = String(m ?? "").trim();
  return id && id !== "auto" ? id : null;
};

/**
 * Decide o evento de modelo a partir de fatos reais.
 * - destino desconhecido ("auto"/vazio): null — nenhum evento inventado.
 * - fallback: só com origem real distinta do destino (explícita do
 *   chamador, ou derivada das tentativas: quem falhou, ou quem foi lançado
 *   antes do vencedor e não entregou). Metadata carrega
 *   modelo_origem/modelo_destino reais.
 * - resto: model.selected (inclusive hedge vencido pelo 1º lançado).
 */
export function decidirEventoModelo(
  modelo: string,
  tentativas: readonly string[],
  origemExplicita?: string | null,
): EventoModelo | null {
  const destino = modeloReal(modelo);
  if (!destino) return null;

  const analisadas = analisarTentativas(tentativas);
  const ids = analisadas.map((t) => t.id);

  let origem = modeloReal(origemExplicita);
  if (origem === destino) origem = null;
  if (!origem) {
    const falhou = analisadas.find((t) => t.estado === "!" && t.id !== destino);
    if (falhou) {
      origem = falhou.id;
    } else {
      // Hedge: vencedor lançado depois de outro candidato que não entregou
      // (cancelado "~" ou ainda correndo) = outro modelo assumiu de verdade.
      const posDestino = ids.indexOf(destino);
      if (posDestino > 0 && ids[0] !== destino) origem = ids[0];
    }
  }

  const base: Record<string, unknown> = {
    modelo: destino,
    tentativas: analisadas.length,
    ...(ids.length ? { modelos_tentados: ids } : {}),
  };

  if (origem) {
    return {
      type: "model.fallback",
      status: "retrying",
      title: "Modelo alternativo assumiu",
      message: `${origem} → ${destino}`,
      metadata: { ...base, modelo_origem: origem, modelo_destino: destino },
    };
  }
  return {
    type: "model.selected",
    status: "running",
    title: "Modelo selecionado",
    message: destino,
    metadata: base,
  };
}

// ---- persistência com waitUntil -------------------------------------------

export interface PersistenciaSegundoPlano {
  /**
   * Registra uma gravação fail-soft. Retorna true se a plataforma aceitou
   * via waitUntil (o isolate vive até ela terminar, mesmo após o stream
   * fechar); false se ficou rastreada para `aguardar()`.
   */
  registrar(p: Promise<unknown>): boolean;
  /**
   * Aguarda só o que NÃO foi entregue ao waitUntil (dev/local sem
   * EdgeRuntime), com teto para nunca travar o fechamento do stream.
   * Com waitUntil ativo resolve na hora.
   */
  aguardar(): Promise<void>;
  pendentesSemWaitUntil(): number;
}

export function criarPersistenciaSegundoPlano(
  segundoPlano: (p: Promise<unknown>) => boolean,
  timeoutMs = 3000,
): PersistenciaSegundoPlano {
  const semWaitUntil: Promise<void>[] = [];
  return {
    registrar(p: Promise<unknown>): boolean {
      const segura = Promise.resolve(p).then(
        () => {},
        () => {}, // fail-soft: persistência nunca derruba o stream
      );
      let entregue = false;
      try {
        entregue = segundoPlano(segura) === true;
      } catch {
        entregue = false;
      }
      if (!entregue) semWaitUntil.push(segura);
      return entregue;
    },
    async aguardar(): Promise<void> {
      if (!semWaitUntil.length) return;
      const pendentes = semWaitUntil.splice(0, semWaitUntil.length);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pendentes),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(timeoutMs, 0));
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    pendentesSemWaitUntil: () => semWaitUntil.length,
  };
}
