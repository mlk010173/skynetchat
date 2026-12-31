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
// stream); (2) primeira mensagem do assistente gravada depois do fim da
// execução, sem outra pergunta do usuário no meio (execução que falhou e
// não gerou resposta NÃO é colada na resposta do turno seguinte);
// (3) sem nenhum carimbo de tempo nas mensagens (sessão ao vivo), ordem
// sequencial tarefa -> assistente ainda sem atividade. Tarefa sem
// mensagem correspondente fica fora da tela, nunca na mensagem errada.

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
    const fimTarefa = Math.max(...eventosTarefa.map((e) => tempoMs(e.timestamp) ?? 0));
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
        if (t == null || t < fimTarefa) return false;
        // pergunta nova entre o fim da execução e esta resposta = outro turno
        return !resultado.some((u) => {
          if (u?.role !== "user") return false;
          const tu = tempoMensagem(u);
          return tu != null && tu > fimTarefa && tu < t;
        });
      });
    }
    if (idx < 0 && !algumTempo) {
      idx = resultado.findIndex(
        (m, i) => m?.role === "assistant" && !ocupadas.has(i) && !m.atividadeEventos?.eventos?.length,
      );
    }
    if (idx < 0) continue; // sem destino certo: fora da tela, não na errada
    ocupadas.add(idx);
    const atual = resultado[idx];
    const base = atual.atividadeEventos
      ?? estadoInicialAtividade({
        conversationId: conversationId ?? eventosTarefa[0]?.conversation_id ?? null,
        taskId: taskId === "__sem_tarefa__" ? null : taskId,
      });
    const mesclado = mesclarHistorico(base, eventosTarefa);
    if (mesclado !== base) {
      resultado[idx] = { ...atual, atividadeEventos: mesclado };
      mudou = true;
    }
  }
  return mudou ? resultado : lista;
}
