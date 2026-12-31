// SKYNET · replay da atividade do agente (histórico persistido).
//
// Ao abrir uma conversa ou reconectar, lê `agent_activity_events` pelo
// cliente Supabase já autenticado do frontend (PostgREST com a sessão do
// usuário): quem decide o que volta é a RLS da tabela (leitura só do dono),
// nunca service_role no navegador. Fail-soft total: tabela ainda não
// migrada (404/PGRST205), sem sessão, erro de rede ou qualquer exceção
// devolvem lista vazia e o chat segue só com os eventos ao vivo.
//
// A associação evento -> mensagem é por execução (`task_id`): cada tarefa
// vira o `atividadeEventos` de UMA mensagem do assistente, mesclado com
// mesclarHistorico (dedup por event_id, ordenação por seq, isolamento por
// conversa/tarefa). A coluna `message_id` existe na migration corretiva
// mas ainda não é selecionada aqui (selecionar coluna de migration não
// aplicada derrubaria o replay inteiro para []); quando vier preenchida
// numa linha, ela manda. Sem ela, o casamento usa, nesta ordem:
// (0) message_id da linha = id da mensagem; (1) mensagem que já carrega
// aquela task_id (reconexão no meio do
// stream); (2) primeira mensagem do assistente do turno (gravada após o
// início da execução, sem outra pergunta do usuário no meio — a resposta
// pode ser gravada antes de eventos tardios; execução que falhou e
// não gerou resposta NÃO é colada na resposta do turno seguinte);
// (3) sem nenhum carimbo de tempo nas mensagens (sessão ao vivo), ordem
// sequencial tarefa -> assistente ainda sem atividade. Tarefa sem
// mensagem correspondente (cancelada/falhou/em execução: o backend só
// grava a mensagem do assistente no fim, então reload/cancelamento
// deixam a tarefa órfã) ganha uma mensagem-placeholder no lugar do
// turno (após a pergunta que a originou), nunca colada na resposta de
// outro turno e nunca descartada em silêncio.

import { estadoInicialAtividade, mesclarHistorico } from "./atividade.js";

// PostgREST devolve no máximo ~1000 linhas por resposta: o replay pagina
// de 1000 em 1000 (range) até este teto total, mantendo os mais recentes.
export const LIMITE_REPLAY = 5000;
export const TAMANHO_PAGINA_REPLAY = 1000;

const COLUNAS = "event_id, task_id, conversation_id, agent_id, event_type, status, title, message, icon, seq, metadata, created_at";

/** Linha do banco (event_type/created_at) -> evento do contrato ao vivo. */
export function linhaParaEvento(linha) {
  if (!linha || typeof linha !== "object") return null;
  return {
    event_id: linha.event_id,
    message_id: linha.message_id ?? null,
    task_id: linha.task_id ?? null,
    conversation_id: linha.conversation_id ?? null,
    agent_id: linha.agent_id ?? null,
    type: linha.event_type ?? linha.type,
    status: (linha.event_type ?? linha.type) === "agent.cancelled" ? "cancelled" : linha.status,
    title: linha.title ?? null,
    message: linha.message ?? null,
    icon: linha.icon ?? null,
    timestamp: linha.created_at ?? linha.timestamp ?? null,
    seq: typeof linha.seq === "number" ? linha.seq : null,
    metadata: linha.metadata && typeof linha.metadata === "object" ? linha.metadata : {},
  };
}

function tempoMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  const n = Date.parse(v ?? "");
  return Number.isFinite(n) ? n : null;
}

// Ordem do replay: cronológica. Dentro da mesma tarefa, seq manda
// (a busca pagina newest-first; aqui volta para oldest-first).
// Evento sem timestamp não pula para o começo: sem tempo dos dois
// lados, vale seq; sem nenhum dos dois, a ordem de chegada (estável).
function ordenarEventos(eventos) {
  return [...eventos].sort((a, b) => {
    if (a.task_id === b.task_id && a.seq != null && b.seq != null && a.seq !== b.seq) {
      return a.seq - b.seq;
    }
    const ta = tempoMs(a.timestamp);
    const tb = tempoMs(b.timestamp);
    if (ta != null && tb != null && ta !== tb) return ta - tb;
    if (a.seq != null && b.seq != null && a.seq !== b.seq) return a.seq - b.seq;
    return 0;
  });
}

/**
 * Busca o histórico persistido da conversa (e da tarefa, quando houver)
 * pelo cliente autenticado. Devolve eventos já no contrato ao vivo,
 * ordenados. Qualquer falha (inclusive tabela ausente) -> [].
 */
export async function buscarHistoricoAtividade({ cliente, conversationId = null, taskId = null, limite = LIMITE_REPLAY } = {}) {
  if (!cliente?.from || (!conversationId && !taskId)) return [];
  try {
    // Sem sessão não há dono para a RLS entregar: nem tenta (anônimo
    // também não persiste evento, então não haveria o que ler).
    if (cliente.auth?.getSession) {
      const { data } = await cliente.auth.getSession();
      if (!data?.session) return [];
    }
    const teto = Number.isFinite(limite) && limite > 0 ? Math.floor(limite) : LIMITE_REPLAY;
    const linhas = [];
    const vistos = new Set();
    // Mais recentes primeiro, paginando: conversa com >1000 eventos não
    // perde o começo das tarefas recentes no teto de uma resposta só.
    // event_id como desempate final deixa a paginação estável (created_at
    // empata e seq se repete entre tarefas). Linha nova inserida entre
    // páginas desloca o offset e pode repetir uma linha: dedup por
    // event_id. Erro na 1ª página (tabela ausente etc.) = []; erro numa
    // página seguinte devolve o que já veio (fail-soft parcial).
    for (let inicio = 0; inicio < teto; inicio += TAMANHO_PAGINA_REPLAY) {
      const fim = Math.min(inicio + TAMANHO_PAGINA_REPLAY, teto) - 1;
      let consulta = cliente.from("agent_activity_events").select(COLUNAS);
      if (conversationId) consulta = consulta.eq("conversation_id", conversationId);
      if (taskId) consulta = consulta.eq("task_id", taskId);
      const { data, error } = await consulta
        .order("created_at", { ascending: false })
        .order("seq", { ascending: false })
        .order("event_id", { ascending: false })
        .range(inicio, fim);
      if (error || !Array.isArray(data)) {
        if (!linhas.length) return [];
        break;
      }
      for (const linha of data) {
        if (linha?.event_id && vistos.has(linha.event_id)) continue;
        if (linha?.event_id) vistos.add(linha.event_id);
        linhas.push(linha);
      }
      if (data.length < fim - inicio + 1) break; // última página
    }
    return ordenarEventos(linhas.map(linhaParaEvento).filter(Boolean));
  } catch {
    return []; // fail-soft: replay é melhoria, nunca requisito do chat
  }
}

/**
 * Mescla eventos persistidos (linhas do banco ou eventos do contrato) nas
 * mensagens da conversa. Imutável: devolve o MESMO array se nada novo
 * entrou (tudo duplicado, de outra conversa ou sem mensagem destino).
 */
export function associarHistoricoMensagens(mensagens, eventosBrutos, { conversationId = null } = {}) {
  const lista = Array.isArray(mensagens) ? mensagens : [];
  const eventos = ordenarEventos(
    (Array.isArray(eventosBrutos) ? eventosBrutos : [])
      .map((e) => (e && (e.event_type || e.created_at) ? linhaParaEvento(e) : e))
      .filter((e) => e && e.event_id)
      // isolamento: evento de outra conversa nunca entra nesta tela
      .filter((e) => !conversationId || !e.conversation_id || e.conversation_id === conversationId),
  );
  if (!lista.length || !eventos.length) return lista;

  // Agrupa por execução, na ordem em que cada execução começou.
  const tarefas = new Map();
  for (const e of eventos) {
    const chave = e.task_id ?? "__sem_tarefa__";
    if (!tarefas.has(chave)) tarefas.set(chave, []);
    tarefas.get(chave).push(e);
  }

  const tempoMensagem = (m) => tempoMs(m?.created_at ?? m?.ts ?? m?.started);
  const algumTempo = lista.some((m) => tempoMensagem(m) != null);
  const resultado = [...lista];
  const ocupadas = new Set(); // índices que já receberam uma tarefa neste replay
  let mudou = false;

  for (const [taskId, eventosTarefa] of tarefas) {
    const tempos = eventosTarefa.map((e) => tempoMs(e.timestamp)).filter((t) => t != null);
    const inicioTarefa = tempos.length ? Math.min(...tempos) : null;
    const fimTarefa = tempos.length ? Math.max(...tempos) : 0;
    const messageId = eventosTarefa.find((e) => e.message_id)?.message_id ?? null;
    let idx = messageId
      ? resultado.findIndex(
        (m, i) => m?.role === "assistant" && !ocupadas.has(i) &&
          (m.id === messageId || m.message_id === messageId),
      )
      : -1;
    if (idx < 0) {
      idx = resultado.findIndex(
        (m) => m?.role === "assistant" && taskId !== "__sem_tarefa__" &&
          m.atividadeEventos?.taskId === taskId,
      );
    }
    if (idx < 0 && algumTempo) {
      idx = resultado.findIndex((m, i) => {
        if (m?.role !== "assistant" || ocupadas.has(i)) return false;
        if (m.atividadeEventos?.eventos?.length) return false; // já tem a sua
        const t = tempoMensagem(m);
        // A resposta é gravada antes de eventos tardios (ex.: etapa
        // persistida depois do agent.cancelled): exigir t >= fimTarefa
        // descartava a atividade inteira. O turno é delimitado pelo
        // INÍCIO da execução + nenhuma pergunta nova no meio.
        if (t == null || (inicioTarefa != null && t < inicioTarefa)) return false;
        return !resultado.some((u) => {
          if (u?.role !== "user") return false;
          const tu = tempoMensagem(u);
          return tu != null && inicioTarefa != null && tu > inicioTarefa && tu < t;
        });
      });
    }
    if (idx < 0 && !algumTempo) {
      idx = resultado.findIndex(
        (m, i) => m?.role === "assistant" && !ocupadas.has(i) && !m.atividadeEventos?.eventos?.length,
      );
    }
    if (idx < 0) {
      // Órfã: sem mensagem do assistente (cancelada/falhou antes da
      // resposta, ou ainda executando num reload). Marcador honesto no
      // lugar do turno — logo após a pergunta que a originou — com a
      // atividade real; nunca colada na resposta de outro turno e nunca
      // descartada em silêncio (o cancelamento "perdia o estado" no
      // reload, reteste 2026-12-31). Sem âncora (pergunta anterior ao
      // início), não inventa posição: fica fora da tela.
      if (taskId === "__sem_tarefa__") continue;
      let ancora = -1;
      resultado.forEach((m, i) => {
        if (m?.role !== "user") return;
        const tu = tempoMensagem(m);
        if (!algumTempo || tu == null || inicioTarefa == null || tu <= inicioTarefa) ancora = i;
      });
      if (ancora < 0) continue;
      const terminal = [...eventosTarefa].reverse()
        .find((e) => ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type));
      const pos = ancora + 1;
      resultado.splice(pos, 0, {
        role: "assistant",
        id: null,
        mid: `replay-${taskId}`,
        text: terminal?.type === "agent.cancelled"
          ? "Tarefa cancelada."
          : terminal?.type === "agent.failed"
            ? "A execução falhou antes de gerar resposta."
            : "",
        created_at: fimTarefa || inicioTarefa
          ? new Date(fimTarefa || inicioTarefa).toISOString()
          : (eventosTarefa[0]?.timestamp ?? null),
        started: inicioTarefa,
        cancelada: terminal?.type === "agent.cancelled",
        incompleto: terminal?.type !== "agent.completed",
        replaySemResposta: true,
        replayOrfa: true,
        atividadeEventos: mesclarHistorico(
          estadoInicialAtividade({
            conversationId: conversationId ?? eventosTarefa[0]?.conversation_id ?? null,
            taskId,
          }),
          eventosTarefa,
        ),
      });
      // índices ocupados depois da inserção deslocam um lugar
      for (const i of [...ocupadas]) if (i >= pos) { ocupadas.delete(i); ocupadas.add(i + 1); }
      ocupadas.add(pos);
      mudou = true;
      continue;
    }
    ocupadas.add(idx);
    const atual = resultado[idx];
    const base = atual.atividadeEventos
      ?? estadoInicialAtividade({
        conversationId: conversationId ?? eventosTarefa[0]?.conversation_id ?? null,
        taskId: taskId === "__sem_tarefa__" ? null : taskId,
      });
    const mesclado = mesclarHistorico(base, eventosTarefa);
    // Cancelada com resposta que chegou depois (background antigo): a
    // mensagem é marcada cancelada/incompleta — nunca parece resposta
    // completa de execução concluída.
    const foiCancelada = eventosTarefa.some((e) => e.type === "agent.cancelled");
    const terminalTarefa = [...eventosTarefa].reverse()
      .find((e) => ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type));
    // Marcador órfão que ganha o terminal num replay seguinte (poll do
    // reload): texto/flags acompanham o desfecho real.
    const marcadorAtualizado = (atual.replaySemResposta || atual.replayOrfa) && terminalTarefa
      ? {
        text: atual.text || (terminalTarefa.type === "agent.cancelled"
          ? "Tarefa cancelada."
          : terminalTarefa.type === "agent.failed"
            ? "A execução falhou antes de gerar resposta."
            : atual.text),
        cancelada: terminalTarefa.type === "agent.cancelled",
        incompleto: terminalTarefa.type !== "agent.completed",
      }
      : null;
    if (mesclado !== base || (foiCancelada && !atual.cancelada) ||
        (marcadorAtualizado && (marcadorAtualizado.text !== atual.text ||
          marcadorAtualizado.cancelada !== Boolean(atual.cancelada) ||
          marcadorAtualizado.incompleto !== Boolean(atual.incompleto)))) {
      resultado[idx] = {
        ...atual,
        atividadeEventos: mesclado,
        ...(marcadorAtualizado ?? {}),
        ...(foiCancelada ? { cancelada: true, incompleto: true } : {}),
      };
      mudou = true;
    }
  }
  return mudou ? resultado : lista;
}

/**
 * Há tarefa restaurada ainda sem terminal do agente (reload no meio da
 * execução)? Quem chama usa para continuar relendo o replay até o
 * desfecho real chegar, em vez de congelar o estado do reload.
 */
export function tarefaEmAberto(mensagens) {
  if (!Array.isArray(mensagens)) return false;
  return mensagens.some((m) => {
    const eventos = m?.atividadeEventos?.eventos;
    if (!Array.isArray(eventos) || !eventos.length) return false;
    return !eventos.some((e) =>
      ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type));
  });
}
