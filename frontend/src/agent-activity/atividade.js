// SKYNET · atividade do agente em tempo real (lógica pura, sem React).
//
// Consome os eventos de atividade emitidos pelo backend no contrato:
//   { event_id, task_id, conversation_id, agent_id, type, status, title,
//     message, icon, timestamp, seq, metadata }
// e deriva o que a interface mostra: feed agrupado, status atual, progresso
// honesto e toasts. Nada é inventado: sem evento, sem etapa; porcentagem só
// quando há total de etapas conhecido (ou percentual explícito do backend,
// ou tarefa concluída); nunca "concluído" enquanto algo ainda executa.
//
// Todas as funções são puras e imutáveis: aplicarEvento devolve um estado
// novo, ou o MESMO estado (referência igual) quando o evento é inválido,
// duplicado ou de outra conversa/tarefa — quem chama pode comparar por ===.

export const TIPOS_EVENTO = [
  "agent.started", "agent.planning", "agent.thinking", "agent.status",
  "agent.waiting", "agent.completed", "agent.failed", "agent.cancelled",
  "tool.started", "tool.progress", "tool.completed", "tool.failed", "tool.waiting",
  "search.started", "search.completed", "search.failed",
  "file.processing", "file.completed", "file.failed",
  "code.started", "code.completed", "code.failed",
  "model.selected", "model.fallback", "model.retrying",
  "memory.retrieved", "memory.saved",
  "response.started", "response.delta", "response.completed",
  "connection.reconnecting",
];

export const STATUS_EVENTO = [
  "pending", "running", "completed", "failed", "cancelled", "waiting", "retrying",
];

export const STATUS_FINAIS = ["completed", "failed", "cancelled"];
export const STATUS_ATIVOS = ["pending", "running", "waiting", "retrying"];

const TIPOS = new Set(TIPOS_EVENTO);
const STATUS = new Set(STATUS_EVENTO);
const FINAIS = new Set(STATUS_FINAIS);
const ATIVOS = new Set(STATUS_ATIVOS);

// Status presumido pelo sufixo do tipo quando o backend não manda `status`.
function statusDoTipo(type) {
  if (type.endsWith(".completed") || type === "model.selected" ||
      type === "memory.retrieved" || type === "memory.saved") return "completed";
  if (type.endsWith(".failed")) return "failed";
  if (type.endsWith(".cancelled")) return "cancelled";
  if (type === "agent.waiting") return "waiting";
  if (type === "connection.reconnecting" || type === "model.fallback") return "retrying";
  return "running";
}

const texto = (v) => {
  const s = typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
  return s || null;
};

// timestamp aceito: ms (número), segundos (número < 1e11) ou string ISO.
function timestampMs(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === "string" && v.trim()) {
    const n = Date.parse(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Valida e normaliza um evento bruto do backend.
 * Devolve { ok: true, evento } com campos limpos (timestamp em ms ou null,
 * seq numérico ou null, metadata sempre objeto) ou { ok: false, erro }.
 * Rejeita: não-objeto, sem event_id, sem type ou type fora do contrato,
 * status presente fora do contrato.
 */
export function validarEvento(bruto) {
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) {
    return { ok: false, erro: "evento não é um objeto" };
  }
  const eventId = texto(bruto.event_id ?? bruto.eventId ?? bruto.id);
  if (!eventId) return { ok: false, erro: "evento sem event_id" };
  const type = texto(bruto.type ?? bruto.tipo);
  if (!type) return { ok: false, erro: "evento sem type" };
  if (!TIPOS.has(type)) return { ok: false, erro: `type fora do contrato: ${type}` };
  let status = texto(bruto.status);
  if (status && !STATUS.has(status)) {
    return { ok: false, erro: `status fora do contrato: ${status}` };
  }
  if (!status) status = statusDoTipo(type);
  // Contrato: agent.cancelled é cancelled, nunca failed (linhas antigas do
  // banco persistiam failed; normalizar na entrada protege replay e ao vivo).
  if (type === "agent.cancelled") status = "cancelled";
  const seq = typeof bruto.seq === "number" && Number.isFinite(bruto.seq) ? bruto.seq : null;
  const metadata = bruto.metadata && typeof bruto.metadata === "object" && !Array.isArray(bruto.metadata)
    ? { ...bruto.metadata }
    : {};
  return {
    ok: true,
    evento: {
      event_id: eventId,
      task_id: texto(bruto.task_id ?? bruto.taskId),
      conversation_id: texto(bruto.conversation_id ?? bruto.conversationId),
      agent_id: texto(bruto.agent_id ?? bruto.agentId),
      type,
      status,
      title: texto(bruto.title ?? bruto.titulo),
      message: texto(bruto.message ?? bruto.mensagem),
      icon: texto(bruto.icon ?? bruto.icone),
      timestamp: timestampMs(bruto.timestamp ?? bruto.ts),
      seq,
      metadata,
    },
  };
}

/**
 * Estado inicial da atividade de uma conversa/tarefa.
 * conversationId/taskId definem o dono: eventos de outro dono são ignorados.
 * Sem dono definido, o primeiro evento válido define o dono.
 */
export function estadoInicialAtividade({ conversationId = null, taskId = null } = {}) {
  return {
    conversationId: texto(conversationId),
    taskId: texto(taskId),
    eventos: [],
  };
}

// Ordenação: seq manda quando os dois têm; senão timestamp; senão ordem de
// chegada (sort estável). Evento fora de ordem entra no lugar certo.
function compararEventos(a, b) {
  if (a.seq != null && b.seq != null && a.seq !== b.seq) return a.seq - b.seq;
  if (a.timestamp != null && b.timestamp != null && a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp;
  }
  if (a.seq != null && b.seq == null) return -1;
  if (a.seq == null && b.seq != null) return 1;
  return 0;
}

/**
 * Aplica um evento bruto ao estado (imutável).
 * Devolve o mesmo estado (===) se o evento for inválido, duplicado
 * (mesmo event_id) ou de outra conversation_id/task_id que a do estado.
 */
export function aplicarEvento(estado, bruto) {
  const base = estado && Array.isArray(estado.eventos) ? estado : estadoInicialAtividade();
  const { ok, evento } = validarEvento(bruto);
  if (!ok) return base;
  if (base.conversationId && evento.conversation_id &&
      evento.conversation_id !== base.conversationId) return base;
  if (base.taskId && evento.task_id && evento.task_id !== base.taskId) return base;
  if (base.eventos.some((e) => e.event_id === evento.event_id)) return base;
  // Terminal do agente é único por tipo+tarefa: cancelamento local e o
  // persistido (event_id diferente) não duplicam o desfecho no replay.
  const TERMINAIS_AGENTE = new Set(["agent.completed", "agent.failed", "agent.cancelled"]);
  if (TERMINAIS_AGENTE.has(evento.type) && base.eventos.some((e) =>
    e.type === evento.type && (e.task_id ?? null) === (evento.task_id ?? null))) return base;
  const eventos = [...base.eventos, evento].sort(compararEventos);
  return {
    conversationId: base.conversationId ?? evento.conversation_id,
    taskId: base.taskId ?? evento.task_id,
    eventos,
  };
}

/**
 * Mescla eventos persistidos (histórico pós-reconexão/reload) no estado,
 * sem duplicar e respeitando o isolamento. Devolve o mesmo estado (===)
 * se nada novo entrou.
 */
export function mesclarHistorico(estado, eventosPersistidos) {
  let atual = estado && Array.isArray(estado.eventos) ? estado : estadoInicialAtividade();
  for (const bruto of Array.isArray(eventosPersistidos) ? eventosPersistidos : []) {
    atual = aplicarEvento(atual, bruto);
  }
  return atual;
}

// --- Rótulos ---------------------------------------------------------------

export const ROTULOS_AGENTE = {
  research: "Agente de pesquisa",
  code: "Agente de código",
  browser: "Agente navegador",
  file: "Agente de arquivos",
  automation: "Agente de automação",
  knowledge: "Agente de conhecimento",
  general: "Agente geral",
};

const semAcento = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

const PALAVRAS_AGENTE = [
  ["research", ["research", "pesquisa", "busca", "search"]],
  ["code", ["code", "codigo", "dev", "programacao"]],
  ["browser", ["browser", "navegador", "web", "site"]],
  ["file", ["file", "arquivo", "documento", "doc"]],
  ["automation", ["automation", "automacao", "workflow", "tarefa"]],
  ["knowledge", ["knowledge", "conhecimento", "memoria", "memory", "rag"]],
  ["general", ["general", "geral", "main", "principal", "skynet"]],
];

/** Rótulo amigável do agente a partir do agent_id (desconhecido = geral). */
export function rotuloAgente(agentId) {
  const id = semAcento(String(agentId ?? ""));
  if (!id) return ROTULOS_AGENTE.general;
  for (const [chave, palavras] of PALAVRAS_AGENTE) {
    if (palavras.some((p) => id.includes(p))) return ROTULOS_AGENTE[chave];
  }
  return ROTULOS_AGENTE.general;
}

const TITULOS_TIPO = {
  "agent.started": "Agente iniciado",
  "agent.planning": "Planejando",
  "agent.thinking": "Pensando",
  "agent.status": "Trabalhando",
  "agent.waiting": "Aguardando",
  "agent.completed": "Concluído",
  "agent.failed": "Falhou",
  "agent.cancelled": "Cancelado",
  "tool.started": "Usando ferramenta",
  "tool.progress": "Ferramenta em execução",
  "tool.completed": "Ferramenta concluída",
  "tool.failed": "Ferramenta falhou",
  "tool.waiting": "Aguardando autorização",
  "search.failed": "Pesquisa falhou",
  "file.failed": "Arquivo falhou",
  "code.failed": "Código falhou",
  "model.retrying": "Tentando de novo",
  "search.started": "Pesquisando",
  "search.completed": "Pesquisa concluída",
  "file.processing": "Processando arquivo",
  "file.completed": "Arquivo processado",
  "code.started": "Executando código",
  "code.completed": "Código executado",
  "model.selected": "Modelo selecionado",
  "model.fallback": "Trocando de modelo",
  "memory.retrieved": "Memória recuperada",
  "memory.saved": "Memória salva",
  "response.started": "Gerando resposta",
  "response.delta": "Gerando resposta",
  "response.completed": "Resposta gerada",
  "connection.reconnecting": "Reconectando",
};

export function tituloDoTipo(type) {
  return TITULOS_TIPO[type] ?? "Atividade";
}

// --- Feed derivado -----------------------------------------------------------

const CATEGORIAS_ETAPA = new Set(["tool", "search", "file", "code"]);

// Identidade da etapa para agrupar started/progress/completed/failed.
function chaveDoEvento(e) {
  const [categoria] = e.type.split(".");
  const m = e.metadata;
  if (categoria === "agent") return `agent:${e.agent_id ?? "geral"}`;
  if (categoria === "response") return `response:${e.agent_id ?? "geral"}`;
  if (CATEGORIAS_ETAPA.has(categoria)) {
    const chamada = texto(m.tool_call_id ?? m.call_id ?? m.step_id ?? m.execution_id);
    if (chamada) return `${categoria}:call:${chamada}`;
    const nome = texto(m.tool_id ?? m.tool ?? m.tool_name ?? m.ferramenta ?? m.name ??
      m.file_id ?? m.filename ?? m.arquivo) ?? e.title ?? categoria;
    return `${categoria}:${nome}`;
  }
  // model/memory/connection: cada evento é um item próprio (instantâneo).
  return `${categoria}:${e.event_id}`;
}

function novoItem(e, chave, instancia) {
  const [categoria] = e.type.split(".");
  return {
    id: instancia > 1 ? `${chave}#${instancia}` : chave,
    chave,
    categoria,
    tipo: e.type,
    tipos: [e.type],
    titulo: e.title ?? tituloDoTipo(e.type),
    descricao: e.type === "response.delta" ? null : e.message,
    icone: e.icon,
    status: e.status,
    agentId: e.agent_id,
    inicio: e.timestamp,
    fim: FINAIS.has(e.status) ? e.timestamp : null,
    duracaoMs: null,
    erro: null,
    eventos: [e.event_id],
    ultimoSeq: e.seq,
    deltas: e.type === "response.delta" ? 1 : 0,
  };
}

function atualizarItem(item, e) {
  const final = FINAIS.has(e.status);
  const fim = final ? e.timestamp : item.fim;
  return {
    ...item,
    tipo: e.type,
    tipos: item.tipos.includes(e.type) ? item.tipos : [...item.tipos, e.type],
    // Título customizado do backend nunca é trocado pelo genérico do tipo;
    // só título genérico acompanha a mudança de fase (iniciado -> concluído).
    titulo: e.title ?? (item.titulo === tituloDoTipo(item.tipo) &&
      (final || e.type.endsWith(".started") || e.type === "file.processing")
      ? tituloDoTipo(e.type) : item.titulo),
    // delta de resposta é texto da resposta, não descrição de atividade.
    descricao: e.type === "response.delta" ? item.descricao : (e.message ?? item.descricao),
    icone: e.icon ?? item.icone,
    status: e.status,
    agentId: e.agent_id ?? item.agentId,
    fim,
    duracaoMs: fim != null && item.inicio != null ? Math.max(0, fim - item.inicio) : null,
    erro: e.status === "failed"
      ? (texto(e.metadata.error ?? e.metadata.erro) ?? e.message ?? item.erro)
      : item.erro,
    eventos: [...item.eventos, e.event_id],
    ultimoSeq: e.seq ?? item.ultimoSeq,
    deltas: item.deltas + (e.type === "response.delta" ? 1 : 0),
  };
}

/**
 * Itens do feed derivados dos eventos, em ordem cronológica do primeiro
 * evento de cada item. started/progress/completed/failed da mesma
 * ferramenta (metadata.tool/tool_id/name ou título) viram UM item com
 * início, fim, duração e erro. Reusar a mesma ferramenta depois de ela
 * terminar abre um item novo. Cancelamento/falha do agente encerra os
 * itens ainda abertos com o mesmo desfecho; conclusão do agente NÃO fecha
 * item em execução (nunca concluído enquanto executa).
 */
export function itensFeed(estado) {
  const eventos = estado && Array.isArray(estado.eventos) ? estado.eventos : [];
  const itens = [];
  const abertos = new Map(); // chave -> índice em itens
  const instancias = new Map(); // chave -> quantos itens já abertos

  for (const e of eventos) {
    const chave = chaveDoEvento(e);
    const idx = abertos.get(chave);
    if (idx != null) {
      itens[idx] = atualizarItem(itens[idx], e);
      if (FINAIS.has(e.status)) abertos.delete(chave);
      continue;
    }
    const instancia = (instancias.get(chave) ?? 0) + 1;
    instancias.set(chave, instancia);
    const item = novoItem(e, chave, instancia);
    if (e.status === "failed") {
      item.erro = texto(e.metadata.error ?? e.metadata.erro) ?? e.message;
    }
    itens.push(item);
    if (!FINAIS.has(e.status)) abertos.set(chave, itens.length - 1);
  }

  // Desfecho do agente encerra o que ficou aberto: em cancelamento/falha,
  // tudo; em conclusão, só itens instantâneos (model/memory/connection) —
  // ferramenta em execução continua aberta (nunca concluída enquanto executa).
  const CATEGORIAS_INSTANTANEAS = new Set(["model", "memory", "connection"]);
  const finalAgente = [...eventos].reverse()
    .find((e) => ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type));
  if (finalAgente) {
    for (let i = 0; i < itens.length; i++) {
      const item = itens[i];
      if (item.categoria === "agent" || !ATIVOS.has(item.status)) continue;
      if (finalAgente.type === "agent.completed" &&
          !CATEGORIAS_INSTANTANEAS.has(item.categoria)) continue;
      const fim = finalAgente.timestamp ?? item.fim;
      itens[i] = {
        ...item,
        status: finalAgente.status,
        fim,
        duracaoMs: fim != null && item.inicio != null ? Math.max(0, fim - item.inicio) : null,
      };
    }
  }
  return itens;
}

/**
 * Status atual para o texto dinâmico: o item ativo mais recente manda
 * (running/waiting/retrying); sem nada ativo, vale o último evento
 * (completed/failed/cancelled). Sem eventos: pending.
 * Retorna { status, tipo, titulo, mensagem, agentId, eventoId, ativo, final }.
 */
export function statusAtual(estado) {
  const eventos = estado && Array.isArray(estado.eventos) ? estado.eventos : [];
  if (!eventos.length) {
    return {
      status: "pending", tipo: null, titulo: "Aguardando início",
      mensagem: null, agentId: null, eventoId: null, ativo: false, final: false,
    };
  }
  const itens = itensFeed(estado);
  const ativos = itens.filter((i) => ATIVOS.has(i.status));
  if (ativos.length) {
    // Ativo mais recente = maior seq (ou último na ordem do feed).
    const atual = ativos.reduce((a, b) =>
      (b.ultimoSeq ?? -Infinity) >= (a.ultimoSeq ?? -Infinity) ? b : a);
    const ultimoEvento = eventos[eventos.length - 1];
    return {
      status: atual.status,
      tipo: atual.tipo,
      titulo: atual.titulo,
      mensagem: atual.descricao,
      agentId: atual.agentId ?? ultimoEvento.agent_id,
      eventoId: atual.eventos[atual.eventos.length - 1],
      ativo: true,
      final: false,
    };
  }
  const ultimo = eventos[eventos.length - 1];
  return {
    status: ultimo.status,
    tipo: ultimo.type,
    titulo: ultimo.title ?? tituloDoTipo(ultimo.type),
    mensagem: ultimo.type === "response.delta" ? null : ultimo.message,
    agentId: ultimo.agent_id,
    eventoId: ultimo.event_id,
    ativo: false,
    final: FINAIS.has(ultimo.status),
  };
}

function totalConhecido(eventos) {
  let total = null;
  for (const e of eventos) {
    const bruto = e.metadata.total_steps ?? e.metadata.total_etapas ??
      e.metadata.etapas_total ?? e.metadata.total;
    const n = typeof bruto === "number" ? bruto : Number(bruto);
    if (Number.isFinite(n) && n > 0) total = Math.floor(n);
  }
  return total;
}

function percentualExplicito(eventos) {
  let pct = null;
  for (const e of eventos) {
    const bruto = e.metadata.percentual ?? e.metadata.progresso_percentual;
    const n = typeof bruto === "number" ? bruto : Number(bruto);
    if (Number.isFinite(n) && n >= 0 && n <= 100) pct = Math.round(n);
  }
  return pct;
}

/**
 * Progresso honesto. percentual só existe quando mensurável:
 * - total de etapas conhecido (metadata.total_steps/total_etapas/total em
 *   algum evento): etapas finais / total;
 * - percentual explícito do backend (metadata.percentual 0–100);
 * - tarefa concluída (agent.completed e nada executando): 100.
 * Caso contrário percentual = null (indeterminado), mesmo já havendo etapas.
 * Retorna { percentual, determinado, feitas, total, totalConhecido,
 *           executando, falhou, rotulo }.
 */
export function progressoAtividade(estado) {
  const eventos = estado && Array.isArray(estado.eventos) ? estado.eventos : [];
  const itens = itensFeed(estado);
  const etapas = itens.filter((i) => CATEGORIAS_ETAPA.has(i.categoria));
  const feitas = etapas.filter((i) => FINAIS.has(i.status)).length;
  const executando = itens.some((i) => ATIVOS.has(i.status));
  const falhou = itens.some((i) => i.status === "failed");
  const total = totalConhecido(eventos);
  const explicito = percentualExplicito(eventos);
  const atual = statusAtual(estado);

  let percentual = null;
  if (atual.status === "completed" && !executando) percentual = 100;
  else if (total) percentual = Math.min(100, Math.round((feitas / total) * 100));
  else if (explicito != null) percentual = explicito;

  const rotulo = !eventos.length
    ? "aguardando o servidor"
    : atual.status === "completed" && !executando
      ? "concluído"
      : atual.status === "cancelled"
        ? "cancelado"
        : atual.status === "failed" && !executando
          ? "falhou"
          : total
            ? `etapa ${Math.min(feitas + 1, total)} de ${total}`
            : etapas.length
              ? `${feitas} de ${etapas.length} etapa${etapas.length === 1 ? "" : "s"} concluída${feitas === 1 ? "" : "s"}`
              : "trabalhando";

  return {
    percentual,
    determinado: percentual != null,
    feitas,
    total: total ?? etapas.length,
    totalConhecido: total,
    executando,
    falhou,
    rotulo,
  };
}

// --- Toasts ------------------------------------------------------------------

export const TIPOS_TOAST = ["success", "warning", "error", "info", "loading"];
export const LIMITE_TOASTS = 4;
export const DURACAO_PADRAO_TOAST_MS = 5000;

let contadorToast = 0;

/**
 * Adiciona um toast à lista (imutável), mantendo no máximo LIMITE_TOASTS
 * (os mais antigos saem). tipo inválido vira "info". Toast "loading" não
 * expira sozinho salvo duracaoMs explícita; os demais expiram em
 * duracaoMs (padrão DURACAO_PADRAO_TOAST_MS) a partir de `agora`.
 * Toast: { id, tipo, titulo, mensagem, criadoEm, expiraEm }.
 */
export function adicionarToast(toasts, { id = null, tipo = "info", titulo = "", mensagem = null, duracaoMs = null, agora = Date.now() } = {}) {
  const lista = Array.isArray(toasts) ? toasts : [];
  const tipoOk = TIPOS_TOAST.includes(tipo) ? tipo : "info";
  const duracao = duracaoMs != null
    ? duracaoMs
    : tipoOk === "loading" ? null : DURACAO_PADRAO_TOAST_MS;
  const toast = {
    id: texto(id) ?? `toast-${agora}-${++contadorToast}`,
    tipo: tipoOk,
    titulo: texto(titulo) ?? "",
    mensagem: texto(mensagem),
    criadoEm: agora,
    expiraEm: duracao != null && duracao > 0 ? agora + duracao : null,
  };
  // Mesmo id substitui (ex.: loading -> success), sem duplicar.
  const semMesmo = lista.filter((t) => t.id !== toast.id);
  return [...semMesmo, toast].slice(-LIMITE_TOASTS);
}

/** Remove um toast pelo id (imutável; id inexistente devolve a mesma lista). */
export function removerToast(toasts, id) {
  const lista = Array.isArray(toasts) ? toasts : [];
  if (!lista.some((t) => t.id === id)) return lista;
  return lista.filter((t) => t.id !== id);
}

/** Remove toasts expirados em `agora` (imutável; sem expiração, mesma lista). */
export function expirarToasts(toasts, agora = Date.now()) {
  const lista = Array.isArray(toasts) ? toasts : [];
  if (!lista.some((t) => t.expiraEm != null && t.expiraEm <= agora)) return lista;
  return lista.filter((t) => t.expiraEm == null || t.expiraEm > agora);
}
