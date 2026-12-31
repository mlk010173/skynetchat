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
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null; // objeto/array/bool: nunca "[object Object]" na interface
};

// Título/mensagem/erro que chegam como JSON bruto de ação
// (ex.: '{"consulta":"…"}') não vão para a tela: só um campo humano
// conhecido sai dele; sem campo humano, o texto some (null).
const CAMPOS_HUMANOS = [
  "titulo", "title", "mensagem", "message", "erro", "error",
  "consulta", "query", "pedido", "detalhe", "resumo", "nome", "url",
  "expressao", "expr",
];
const humanoDe = (obj) => {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  // nome da ferramenta é o último recurso (ver execucao.js)
  for (const campo of CAMPOS_HUMANOS) {
    if (campo === "nome") continue;
    const humano = texto(obj[campo]);
    if (humano) return humano;
  }
  for (const aninhado of ["payload", "arguments", "args", "parametros"]) {
    const humano = humanoDe(obj[aninhado]);
    if (humano) return humano;
  }
  return texto(obj.nome);
};
const textoLegivel = (v) => {
  const t = texto(v);
  if (!t) return null;
  const semCerca = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const candidato = semCerca !== t ? semCerca : t;
  if (candidato.startsWith("{") || candidato.startsWith("[")) {
    try {
      return humanoDe(JSON.parse(candidato));
    } catch {
      // JSON truncado/inválido: nunca o fragmento bruto na tela.
      const m = candidato.match(
        /"(?:consulta|query|expressao|erro|error|mensagem|message|detalhe|titulo|title|pedido|url)"\s*:\s*"([^"]{1,160})(?:"|$)/,
      );
      return m ? m[1] : null;
    }
  }
  if (/\{\s*"(?:acao|action|tool|ferramenta|function|name|consulta|expressao)"\s*:/.test(t)) {
    const limpo = t.replace(/\{[^{}]*\}/g, (bloco) => {
      try { return humanoDe(JSON.parse(bloco)) ?? ""; } catch { return ""; }
    }).replace(/\s{2,}/g, " ").trim();
    return limpo || null;
  }
  return t;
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
      title: textoLegivel(bruto.title ?? bruto.titulo),
      message: textoLegivel(bruto.message ?? bruto.mensagem),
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
  // Terminal do agente é único por tarefa, de qualquer tipo: o primeiro
  // desfecho vence. Cancelamento local + persistido não duplicam, e um
  // completed tardio nunca contradiz um cancelled/failed já registrado
  // (nem o contrário) — nada de "concluída + falhou" no mesmo feed.
  const TERMINAIS_AGENTE = new Set(["agent.completed", "agent.failed", "agent.cancelled"]);
  if (TERMINAIS_AGENTE.has(evento.type) && base.eventos.some((e) =>
    TERMINAIS_AGENTE.has(e.type) && (e.task_id ?? null) === (evento.task_id ?? null))) return base;
  const eventos = [...base.eventos, evento].sort(compararEventos);
  return {
    conversationId: base.conversationId ?? evento.conversation_id,
    taskId: base.taskId ?? evento.task_id,
    eventos,
  };
}

/**
 * Aplica um evento ao vivo na mensagem que está sendo gerada.
 * O fallback de modelo no cliente abre uma NOVA execução (task_id novo)
 * para a mesma mensagem: sem isto, o isolamento por tarefa descartaria
 * todos os eventos da tentativa que realmente respondeu e a tela ficaria
 * presa na tentativa que falhou. Nova execução só substitui a anterior
 * quando ela se anuncia (agent.started) ou a anterior já terminou —
 * evento avulso de outra tarefa continua ignorado. O feed da tentativa
 * anterior sai da tela (o estado é de uma execução só, por desenho:
 * seq reinicia por tarefa e misturar as duas embaralharia a ordem).
 */
export function aplicarEventoAoVivo(estado, bruto) {
  const base = estado && Array.isArray(estado.eventos) ? estado : estadoInicialAtividade();
  const { ok, evento } = validarEvento(bruto);
  if (!ok) return base;
  const outraTarefa = base.taskId && evento.task_id && evento.task_id !== base.taskId;
  if (!outraTarefa) return aplicarEvento(base, bruto);
  const anteriorTerminou = base.eventos.some((e) =>
    ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type));
  if (evento.type !== "agent.started" && !anteriorTerminou) return base;
  const nova = estadoInicialAtividade({
    conversationId: base.conversationId ?? evento.conversation_id,
    taskId: evento.task_id,
  });
  return aplicarEvento(nova, bruto);
}

/**
 * Mescla eventos persistidos (histórico pós-reconexão/reload) no estado,
 * sem duplicar e respeitando o isolamento. Devolve o mesmo estado (===)
 * se nada novo entrou.
 */
export function mesclarHistorico(estado, eventosPersistidos) {
  const base = estado && Array.isArray(estado.eventos) ? estado : estadoInicialAtividade();
  // Em lote (uma ordenação só): replay paginado pode trazer milhares de
  // eventos; aplicar um a um reordenava a lista inteira a cada evento.
  // Mesma semântica de aplicarEvento em sequência: inválido/duplicado/
  // outra conversa-tarefa fora, primeiro evento válido define o dono
  // quando o estado não tem, terminal do agente único por tipo+tarefa.
  const TERMINAIS_AGENTE = new Set(["agent.completed", "agent.failed", "agent.cancelled"]);
  let conversationId = base.conversationId;
  let taskId = base.taskId;
  const ids = new Set(base.eventos.map((e) => e.event_id));
  const terminais = new Set(base.eventos
    .filter((e) => TERMINAIS_AGENTE.has(e.type))
    .map((e) => `${e.task_id ?? ""}`));
  const novos = [];
  for (const bruto of Array.isArray(eventosPersistidos) ? eventosPersistidos : []) {
    const { ok, evento } = validarEvento(bruto);
    if (!ok) continue;
    if (conversationId && evento.conversation_id &&
        evento.conversation_id !== conversationId) continue;
    if (taskId && evento.task_id && evento.task_id !== taskId) continue;
    if (ids.has(evento.event_id)) continue;
    const chaveTerminal = `${evento.task_id ?? ""}`;
    if (TERMINAIS_AGENTE.has(evento.type) && terminais.has(chaveTerminal)) continue;
    ids.add(evento.event_id);
    if (TERMINAIS_AGENTE.has(evento.type)) terminais.add(chaveTerminal);
    conversationId = conversationId ?? evento.conversation_id;
    taskId = taskId ?? evento.task_id;
    novos.push(evento);
  }
  if (!novos.length) return base;
  return {
    conversationId,
    taskId,
    eventos: [...base.eventos, ...novos].sort(compararEventos),
  };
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
  ["research", ["research", "pesquisa", "pesquisador", "busca", "search"]],
  ["code", ["code", "codigo", "dev", "programacao", "programador"]],
  ["browser", ["browser", "navegador", "web", "site"]],
  ["file", ["file", "arquivo", "documento", "doc"]],
  ["automation", ["automation", "automacao", "workflow", "tarefa", "operador"]],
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
const TERMINAIS_AGENTE_TIPOS = new Set(["agent.completed", "agent.failed", "agent.cancelled"]);

/**
 * Execução que terminou (agent.completed) mas com etapa em erro sem
 * recuperação: marca do backend (metadata.etapas_com_erro) ou, em replay
 * antigo sem a marca, etapa falhada sem outra etapa real concluída
 * depois dela ("Conferindo a resposta" não é recuperação). Etapa que
 * falhou e outra ferramenta recuperou = concluído normal.
 */
function terminouComErroDe(eventos, itens) {
  const terminal = [...eventos].reverse()
    .find((e) => TERMINAIS_AGENTE_TIPOS.has(e.type));
  if (terminal?.type !== "agent.completed") return false;
  if (Number(terminal.metadata?.etapas_com_erro) > 0) return true;
  const etapas = itens.filter((i) => CATEGORIAS_ETAPA.has(i.categoria));
  const falhadas = etapas.filter((i) => i.status === "failed");
  if (!falhadas.length) return false;
  const ultimaFalha = Math.max(...falhadas.map((i) => i.fim ?? i.inicio ?? 0));
  const recuperou = etapas.some((i) =>
    i.status === "completed" &&
    !/conferindo|pedindo a resposta/i.test(i.titulo ?? "") &&
    (i.fim ?? i.inicio ?? 0) > ultimaFalha);
  return !recuperou;
}

// Identidade da etapa para agrupar started/progress/completed/failed.
function chaveDoEvento(e) {
  const [categoria] = e.type.split(".");
  const m = e.metadata;
  // Um item de fase do agente por execução: evento local (espera) não
  // carrega agent_id e não pode abrir um segundo item deixando o do
  // backend "running" para sempre. O TERMINAL é item próprio: ele nasce
  // no fim e fica no fim do feed cronológico — antes ele atualizava o
  // item inicial no topo e a timeline parecia newest-first ("Execução
  // concluída" na primeira linha, etapas embaixo).
  if (categoria === "agent") {
    return TERMINAIS_AGENTE_TIPOS.has(e.type) ? "agent-terminal" : "agent";
  }
  if (categoria === "response") return "response";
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

// O item "agent" representa a execução inteira, não a fase: o backend
// emite agent.planning com status completed logo após o started (a fase
// de plano terminou, a execução não). Status final em evento de agente
// não-terminal NÃO fecha o item — só agent.completed/failed/cancelled
// encerram a execução. Sem isto a tela mostrava "concluído" (e progresso
// 100) no meio da geração.
function statusDoItem(e) {
  const [categoria] = e.type.split(".");
  if (categoria === "agent" && !TERMINAIS_AGENTE_TIPOS.has(e.type) && FINAIS.has(e.status)) {
    return "running";
  }
  return e.status;
}

function novoItem(e, chave, instancia) {
  const [categoria] = e.type.split(".");
  const status = statusDoItem(e);
  return {
    id: instancia > 1 ? `${chave}#${instancia}` : chave,
    chave,
    categoria,
    tipo: e.type,
    tipos: [e.type],
    titulo: e.title ?? tituloDoTipo(e.type),
    descricao: e.type === "response.delta" ? null : e.message,
    icone: e.icon,
    status,
    agentId: e.agent_id,
    inicio: e.timestamp,
    fim: FINAIS.has(status) ? e.timestamp : null,
    duracaoMs: null,
    erro: null,
    eventos: [e.event_id],
    ultimoSeq: e.seq,
    deltas: e.type === "response.delta" ? 1 : 0,
  };
}

function atualizarItem(item, e) {
  const status = statusDoItem(e);
  const final = FINAIS.has(status);
  const fim = final ? e.timestamp : item.fim;
  return {
    ...item,
    tipo: e.type,
    tipos: item.tipos.includes(e.type) ? item.tipos : [...item.tipos, e.type],
    // Título customizado do backend nunca é trocado pelo genérico do tipo;
    // só título genérico acompanha a mudança de fase (iniciado -> concluído).
    titulo: e.title ?? (item.titulo === tituloDoTipo(item.tipo) &&
      (final || e.type.endsWith(".started") || e.type === "file.processing" ||
        item.categoria === "agent" || item.categoria === "response")
      ? tituloDoTipo(e.type) : item.titulo),
    // delta de resposta é texto da resposta, não descrição de atividade.
    descricao: e.type === "response.delta" ? item.descricao : (e.message ?? item.descricao),
    icone: e.icon ?? item.icone,
    status,
    agentId: e.agent_id ?? item.agentId,
    fim,
    duracaoMs: fim != null && item.inicio != null && fim >= item.inicio ? fim - item.inicio : null,
    erro: status === "failed"
      ? (textoLegivel(e.metadata.error ?? e.metadata.erro) ?? e.message ?? item.erro)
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
export function itensFeed(estado, { trabalhoExternoRodando = false } = {}) {
  // cronológico sempre (seq/timestamp crescente), mesmo se o estado
  // chegou newest-first de um replay — o feed nunca inverte a ordem
  const eventos = [...(estado && Array.isArray(estado.eventos) ? estado.eventos : [])]
    .sort(compararEventos);
  const itens = [];
  const abertos = new Map(); // chave -> índice em itens
  const instancias = new Map(); // chave -> quantos itens já abertos

  let viuTerminalAgente = false;
  for (const e of eventos) {
    // Fase de agente depois do terminal não reabre a execução (ex.:
    // agent.waiting local sem seq, ordenado depois do agent.completed
    // que o replay trouxe com seq).
    if (viuTerminalAgente && e.type.startsWith("agent.") &&
        !TERMINAIS_AGENTE_TIPOS.has(e.type)) continue;
    if (TERMINAIS_AGENTE_TIPOS.has(e.type)) viuTerminalAgente = true;
    const chave = chaveDoEvento(e);
    const idx = abertos.get(chave);
    if (idx != null) {
      itens[idx] = atualizarItem(itens[idx], e);
      if (FINAIS.has(itens[idx].status)) abertos.delete(chave);
      continue;
    }
    const instancia = (instancias.get(chave) ?? 0) + 1;
    instancias.set(chave, instancia);
    const item = novoItem(e, chave, instancia);
    if (item.status === "failed") {
      item.erro = textoLegivel(e.metadata.error ?? e.metadata.erro) ?? e.message;
    }
    itens.push(item);
    if (!FINAIS.has(item.status)) abertos.set(chave, itens.length - 1);
  }

  // Desfecho do agente encerra o que ficou aberto: em cancelamento/falha,
  // tudo; em conclusão, só itens instantâneos (model/memory/connection) —
  // ferramenta em execução continua aberta (nunca concluída enquanto executa).
  const CATEGORIAS_INSTANTANEAS = new Set(["model", "memory", "connection", "response"]);
  const finalAgente = [...eventos].reverse()
    .find((e) => ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type));
  if (finalAgente) {
    for (let i = 0; i < itens.length; i++) {
      const item = itens[i];
      if (item.chave === "agent-terminal" || !ATIVOS.has(item.status)) continue;
      // a fase do agente fecha com o desfecho (o item terminal, no fim
      // do feed, é quem anuncia o resultado)
      if (finalAgente.type === "agent.completed" && item.chave !== "agent" &&
          !CATEGORIAS_INSTANTANEAS.has(item.categoria)) continue;
      const fim = finalAgente.timestamp ?? item.fim;
      itens[i] = {
        ...item,
        status: finalAgente.status,
        fim,
        duracaoMs: fim != null && item.inicio != null && fim >= item.inicio ? fim - item.inicio : null,
      };
    }
    // Terminal "concluída" com etapa ainda rodando é contraditório:
    // enquanto houver etapa ativa, o item terminal fica processando
    // (status/progresso já faziam isso; o feed agora também).
    if (finalAgente.type === "agent.completed") {
      // trabalhoExternoRodando: trabalho real fora dos eventos (ex.: a
      // pesquisa em segundo plano do Home, que vive no artefato da
      // mensagem e nunca vira evento) — sem isto o terminal se declarava
      // concluído/100% com o painel "rodando agora" ao lado.
      const etapaRodando = trabalhoExternoRodando || itens.some((i) =>
        i.chave !== "agent-terminal" && ATIVOS.has(i.status));
      if (etapaRodando) {
        const idx = itens.findIndex((i) => i.chave === "agent-terminal");
        if (idx >= 0) {
          itens[idx] = {
            ...itens[idx],
            status: "running",
            fim: null,
            duracaoMs: null,
            descricao: trabalhoExternoRodando ? "aguardando pesquisa em segundo plano" : "aguardando etapa em execução",
          };
        }
      } else if (terminouComErroDe(eventos, itens)) {
        // Terminou, mas com etapa em erro: o terminal não anuncia
        // "Execução concluída" como sucesso (divisão por zero/câmbio).
        const idx = itens.findIndex((i) => i.chave === "agent-terminal");
        if (idx >= 0) {
          itens[idx] = {
            ...itens[idx],
            titulo: "Execução terminou com erro",
            descricao: "uma etapa falhou; veja o detalhe acima",
          };
        }
      }
    }
  }
  return itens;
}

/**
 * Status atual para o texto dinâmico: o item ativo mais recente manda
 * (running/waiting/retrying); sem nada ativo, vale o terminal do agente
 * (completed/failed/cancelled) ou, sem ele, o último evento como etapa
 * (final=false). Sem eventos: pending.
 * Retorna { status, tipo, titulo, mensagem, agentId, eventoId, ativo, final,
 * icone, categoria, inicio } — icone/categoria/inicio (timestamp ms ou
 * null) vêm do item/evento real que manda no status, para o ícone
 * animado e o horário do DynamicStatusText; sem evento, null.
 */
export function statusAtual(estado, { trabalhoExternoRodando = false } = {}) {
  const eventos = estado && Array.isArray(estado.eventos) ? estado.eventos : [];
  if (!eventos.length) {
    return {
      status: "pending", tipo: null, titulo: "Aguardando início",
      mensagem: null, agentId: null, eventoId: null, ativo: false, final: false,
      icone: null, categoria: null, inicio: null,
    };
  }
  const itens = itensFeed(estado, { trabalhoExternoRodando });
  const ultimoEvento = eventos[eventos.length - 1];
  const ativos = itens.filter((i) => ATIVOS.has(i.status));
  // Item instantâneo (model/connection/memory) aberto não é "o que está
  // acontecendo agora" depois que eventos posteriores já chegaram: sem
  // isto, model.selected/connection.reconnecting velhos venciam o status
  // mesmo com a ferramenta já concluída. Ele só manda se for o último
  // evento; havendo item ativo de verdade (agente/etapa/resposta), é ele.
  const INSTANTANEAS = new Set(["model", "memory", "connection"]);
  let ativosReais = ativos.filter((i) =>
    !INSTANTANEAS.has(i.categoria) ||
    i.eventos[i.eventos.length - 1] === ultimoEvento.event_id);
  // terminal rebaixado a "running" (etapa ainda executando) não anuncia
  // o status: quem manda é a etapa que está rodando de verdade
  if (ativosReais.some((i) => i.chave !== "agent-terminal")) {
    ativosReais = ativosReais.filter((i) => i.chave !== "agent-terminal");
  }
  // Terminal completed + pesquisa externa ainda rodando: o status real é
  // a pesquisa (o item terminal já foi rebaixado a running no feed).
  if (trabalhoExternoRodando && !ativosReais.some((i) => i.chave !== "agent-terminal") &&
      eventos.some((e) => e.type === "agent.completed")) {
    return {
      status: "running", tipo: "search.started",
      titulo: "Pesquisa em segundo plano", mensagem: "rodando agora",
      agentId: ultimoEvento.agent_id, eventoId: ultimoEvento.event_id,
      ativo: true, final: false,
      icone: "search", categoria: "search", inicio: null,
    };
  }
  if (ativosReais.length) {
    // Ativo mais recente = o cujo último evento é o mais recente na ordem
    // já ordenada. (Não é maior seq: evento local sem seq — ex.:
    // connection.reconnecting do backoff — é o último e precisa vencer o
    // item do agente, senão o status não mostra a reconexão.)
    const posicao = new Map(eventos.map((e, i) => [e.event_id, i]));
    const atual = ativosReais.reduce((a, b) =>
      (posicao.get(b.eventos[b.eventos.length - 1]) ?? -1) >=
        (posicao.get(a.eventos[a.eventos.length - 1]) ?? -1) ? b : a);
    return {
      status: atual.status,
      tipo: atual.tipo,
      titulo: atual.titulo,
      mensagem: atual.descricao,
      agentId: atual.agentId ?? ultimoEvento.agent_id,
      eventoId: atual.eventos[atual.eventos.length - 1],
      ativo: true,
      final: false,
      icone: atual.icone ?? null,
      categoria: atual.categoria ?? null,
      inicio: atual.inicio ?? null,
    };
  }
  // Sem nada ativo, o desfecho é o terminal DO AGENTE, quando existe —
  // não o último evento qualquer (ex.: tool.started tardio depois do
  // cancelamento já foi fechado como cancelled no feed; mostrar
  // "running" aqui contradizia o feed). Sem terminal do agente, o
  // último evento descreve a etapa, mas não é o fim da execução:
  // final=false (search.completed sozinho não conclui a tarefa).
  const terminal = [...eventos].reverse()
    .find((e) => TERMINAIS_AGENTE_TIPOS.has(e.type));
  const ultimo = terminal ?? ultimoEvento;
  const terminouComErro = terminouComErroDe(eventos, itens);
  return {
    status: ultimo.status,
    tipo: ultimo.type,
    titulo: terminouComErro ? "Execução terminou com erro" : (ultimo.title ?? tituloDoTipo(ultimo.type)),
    mensagem: ultimo.type === "response.delta" ? null : ultimo.message,
    agentId: ultimo.agent_id,
    eventoId: ultimo.event_id,
    ativo: false,
    final: Boolean(terminal),
    icone: ultimo.icon ?? null,
    categoria: String(ultimo.type ?? "").split(".")[0] || null,
    inicio: ultimo.timestamp ?? null,
  };
}

function totalConhecido(eventos) {
  let total = null;
  for (const e of eventos) {
    const bruto = e.metadata.total_steps ?? e.metadata.total_etapas ??
      e.metadata.etapas_total ?? e.metadata.total;
    const n = typeof bruto === "number" ? bruto
      : typeof bruto === "string" && bruto.trim() ? Number(bruto) : NaN;
    if (Number.isFinite(n) && n > 0) total = Math.floor(n);
  }
  return total;
}

function percentualExplicito(eventos) {
  let pct = null;
  for (const e of eventos) {
    const bruto = e.metadata.percentual ?? e.metadata.progresso_percentual;
    const n = typeof bruto === "number" ? bruto
      : typeof bruto === "string" && bruto.trim() ? Number(bruto) : NaN;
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
 * 100 só com agent.completed e nada executando: etapa concluída, total
 * atingido ou percentual explícito 100 no meio da execução têm teto 99 —
 * nunca "concluído" enquanto algo ainda executa (ou sem o terminal).
 * Retorna { percentual, determinado, feitas, total, totalConhecido,
 *           executando, falhou, concluido, cancelado, rotulo }.
 * `falhou` = alguma etapa falhou (pode ter havido recuperação depois);
 * concluido/cancelado são o desfecho da execução inteira.
 */
export function progressoAtividade(estado, { trabalhoExternoRodando = false } = {}) {
  const eventos = estado && Array.isArray(estado.eventos) ? estado.eventos : [];
  const itens = itensFeed(estado, { trabalhoExternoRodando });
  const etapas = itens.filter((i) => CATEGORIAS_ETAPA.has(i.categoria));
  const feitas = etapas.filter((i) => i.status === "completed").length;
  const finais = etapas.filter((i) => FINAIS.has(i.status)).length;
  const comErro = etapas.filter((i) => i.status === "failed").length;
  const executando = trabalhoExternoRodando || itens.some((i) => ATIVOS.has(i.status));
  const falhou = itens.some((i) => i.status === "failed");
  const total = totalConhecido(eventos);
  const explicito = percentualExplicito(eventos);
  const terminal = [...eventos].reverse()
    .find((e) => TERMINAIS_AGENTE_TIPOS.has(e.type));
  const concluido = terminal?.type === "agent.completed" && !executando;
  const cancelado = terminal?.type === "agent.cancelled" && !executando;
  const falhouExecucao = terminal?.type === "agent.failed" && !executando;

  const etapasComErro = comErro;
  // Erro FINAL é o sem recuperação (terminouComErroDe): etapa que falhou
  // e outra ferramenta recuperou depois conclui normal, 100% verde.
  const comErroFinal = concluido && terminouComErroDe(eventos, itens);
  let percentual = null;
  // Terminou com etapa em erro (ex.: divisão por zero, câmbio): não é
  // "concluído 100%" — teto 99 e rótulo honesto abaixo.
  if (concluido && !comErroFinal) percentual = 100;
  else if (total) percentual = Math.min(99, Math.round((finais / total) * 100));
  else if (explicito != null) percentual = Math.min(99, explicito);
  else if (concluido) percentual = 99;
  const rotulo = !eventos.length
    ? "aguardando o servidor"
    : trabalhoExternoRodando && terminal?.type === "agent.completed"
      ? "aguardando pesquisa em segundo plano"
      : concluido
      ? (comErroFinal
        ? `terminou com erro · ${etapasComErro} etapa${etapasComErro === 1 ? "" : "s"} com erro`
        : "concluído")
      : cancelado
        ? "cancelado"
        : falhouExecucao
          ? "falhou"
          : total
            ? `etapa ${Math.min(finais + 1, total)} de ${total}`
            : etapas.length
              ? `${feitas} de ${etapas.length} etapa${etapas.length === 1 ? "" : "s"} concluída${feitas === 1 ? "" : "s"}${comErro ? ` · ${comErro} com erro` : ""}`
              : "trabalhando";

  return {
    percentual,
    determinado: percentual != null,
    feitas,
    finais,
    comErro,
    terminouComErro: comErroFinal,
    total: total ?? etapas.length,
    totalConhecido: total,
    executando,
    falhou,
    concluido,
    cancelado,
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
  // Quem chama só com mensagem (o say() do Home) não pode gerar toast de
  // título vazio: a mensagem vira o título (senão sobra uma linha vazia
  // e o botão de fechar fica "Fechar aviso: " para leitor de tela).
  const tituloOk = texto(titulo);
  const mensagemOk = texto(mensagem);
  const toast = {
    id: texto(id) ?? `toast-${agora}-${++contadorToast}`,
    tipo: tipoOk,
    titulo: tituloOk ?? mensagemOk ?? "",
    mensagem: tituloOk ? mensagemOk : null,
    criadoEm: agora,
    expiraEm: duracao != null && duracao > 0 ? agora + duracao : null,
  };
  // Mesmo id substitui (ex.: loading -> success), sem duplicar. Aviso
  // idêntico repetido também não empilha: renova o que já está na tela.
  const semMesmo = lista.filter((t) => t.id !== toast.id &&
    !(t.tipo === toast.tipo && t.titulo === toast.titulo && t.mensagem === toast.mensagem));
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
