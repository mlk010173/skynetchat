import { describe, expect, it } from "vitest";
import { aplicarEvento, estadoInicialAtividade } from "./atividade.js";
import { associarHistoricoMensagens, buscarHistoricoAtividade, linhaParaEvento } from "./replay.js";

const linha = (extra = {}) => ({
  event_id: "e1",
  task_id: "t1",
  conversation_id: "c1",
  agent_id: "general",
  event_type: "agent.started",
  status: "running",
  title: "Agente iniciado",
  message: null,
  icon: "brain",
  seq: 1,
  metadata: {},
  created_at: "2026-12-30T12:00:01.000Z",
  ...extra,
});

// Cliente Supabase falso: registra a consulta e devolve o combinado.
function clienteFalso({ linhas = [], erro = null, sessao = { user: { id: "u1" } }, explodir = false } = {}) {
  const chamadas = [];
  const consulta = {
    select: (c) => { chamadas.push(["select", c]); return consulta; },
    eq: (c, v) => { chamadas.push(["eq", c, v]); return consulta; },
    order: (c, o) => { chamadas.push(["order", c, o]); return consulta; },
    limit: (n) => {
      chamadas.push(["limit", n]);
      if (explodir) return Promise.reject(new Error("rede caiu"));
      return Promise.resolve({ data: erro ? null : linhas, error: erro });
    },
  };
  return {
    chamadas,
    auth: { getSession: async () => ({ data: { session: sessao } }) },
    from: (tabela) => { chamadas.push(["from", tabela]); return consulta; },
  };
}

describe("linhaParaEvento", () => {
  it("mapeia event_type/created_at para type/timestamp do contrato", () => {
    const e = linhaParaEvento(linha());
    expect(e.type).toBe("agent.started");
    expect(e.timestamp).toBe("2026-12-30T12:00:01.000Z");
    expect(e.task_id).toBe("t1");
    expect(linhaParaEvento(null)).toBeNull();
  });
});

describe("buscarHistoricoAtividade", () => {
  it("lê pela sessão do usuário filtrando conversa e tarefa, ordenado", async () => {
    const cliente = clienteFalso({
      linhas: [
        linha({ event_id: "e2", event_type: "agent.completed", status: "completed", seq: 2, created_at: "2026-12-30T12:00:03.000Z" }),
        linha(),
      ],
    });
    const eventos = await buscarHistoricoAtividade({ cliente, conversationId: "c1", taskId: "t1" });
    expect(eventos.map((e) => e.event_id)).toEqual(["e1", "e2"]); // ordem refeita
    expect(cliente.chamadas).toContainEqual(["from", "agent_activity_events"]);
    expect(cliente.chamadas).toContainEqual(["eq", "conversation_id", "c1"]);
    expect(cliente.chamadas).toContainEqual(["eq", "task_id", "t1"]);
  });

  it("tabela ausente (migração pendente) = lista vazia, sem quebrar", async () => {
    const cliente = clienteFalso({ erro: { code: "PGRST205", status: 404, message: "table not found" } });
    await expect(buscarHistoricoAtividade({ cliente, conversationId: "c1" })).resolves.toEqual([]);
  });

  it("exceção de rede, sem sessão e sem conversa/tarefa = lista vazia", async () => {
    await expect(buscarHistoricoAtividade({ cliente: clienteFalso({ explodir: true }), conversationId: "c1" })).resolves.toEqual([]);
    const semSessao = clienteFalso({ sessao: null, linhas: [linha()] });
    await expect(buscarHistoricoAtividade({ cliente: semSessao, conversationId: "c1" })).resolves.toEqual([]);
    expect(semSessao.chamadas).toEqual([]); // nem consulta sem dono
    await expect(buscarHistoricoAtividade({ cliente: clienteFalso() })).resolves.toEqual([]);
    await expect(buscarHistoricoAtividade()).resolves.toEqual([]);
  });
});

const mensagensDoisTurnos = () => [
  { role: "user", text: "pergunta 1", created_at: "2026-12-30T12:00:00.000Z" },
  { role: "assistant", text: "resposta 1", created_at: "2026-12-30T12:00:05.000Z" },
  { role: "user", text: "pergunta 2", created_at: "2026-12-30T12:01:00.000Z" },
  { role: "assistant", text: "resposta 2", created_at: "2026-12-30T12:01:05.000Z" },
];

describe("associarHistoricoMensagens", () => {
  it("cada tarefa vai para a resposta do seu turno, ordenada por seq", () => {
    const eventos = [
      linha({ event_id: "b2", task_id: "t2", event_type: "agent.completed", status: "completed", seq: 2, created_at: "2026-12-30T12:01:03.000Z" }),
      linha({ event_id: "a2", event_type: "agent.completed", status: "completed", seq: 2, created_at: "2026-12-30T12:00:03.000Z" }),
      linha({ event_id: "b1", task_id: "t2", seq: 1, created_at: "2026-12-30T12:01:01.000Z" }),
      linha({ event_id: "a1", seq: 1 }),
    ];
    const r = associarHistoricoMensagens(mensagensDoisTurnos(), eventos, { conversationId: "c1" });
    expect(r[1].atividadeEventos.eventos.map((e) => e.event_id)).toEqual(["a1", "a2"]);
    expect(r[1].atividadeEventos.taskId).toBe("t1");
    expect(r[3].atividadeEventos.eventos.map((e) => e.event_id)).toEqual(["b1", "b2"]);
    expect(r[0].atividadeEventos).toBeUndefined();
  });

  it("dedup com o ao vivo: evento já presente não duplica e nada novo = mesmo array", () => {
    const aoVivo = aplicarEvento(
      estadoInicialAtividade({ conversationId: "c1", taskId: "t1" }),
      { event_id: "a1", task_id: "t1", conversation_id: "c1", type: "agent.started", seq: 1, timestamp: "2026-12-30T12:00:01.000Z" },
    );
    const mensagens = [{ role: "assistant", text: "r", created_at: "2026-12-30T12:00:05.000Z", atividadeEventos: aoVivo }];
    const r = associarHistoricoMensagens(mensagens, [
      linha({ event_id: "a1" }),
      linha({ event_id: "a2", event_type: "agent.completed", status: "completed", seq: 2, created_at: "2026-12-30T12:00:03.000Z" }),
    ], { conversationId: "c1" });
    expect(r[0].atividadeEventos.eventos.map((e) => e.event_id)).toEqual(["a1", "a2"]);
    // replay de novo com os mesmos eventos: referência igual (sem re-render)
    expect(associarHistoricoMensagens(r, [linha({ event_id: "a1" })], { conversationId: "c1" })).toBe(r);
  });

  it("isolamento: evento de outra conversa não entra", () => {
    const mensagens = mensagensDoisTurnos();
    const r = associarHistoricoMensagens(mensagens, [linha({ conversation_id: "outra" })], { conversationId: "c1" });
    expect(r).toBe(mensagens);
  });

  it("execução sem resposta não é colada na resposta do turno seguinte", () => {
    const mensagens = [
      { role: "user", text: "p1", created_at: "2026-12-30T12:00:00.000Z" },
      // falhou: nenhuma resposta gravada neste turno
      { role: "user", text: "p2", created_at: "2026-12-30T12:01:00.000Z" },
      { role: "assistant", text: "r2", created_at: "2026-12-30T12:01:05.000Z" },
    ];
    const r = associarHistoricoMensagens(mensagens, [
      linha({ event_id: "f1", event_type: "agent.failed", status: "failed", created_at: "2026-12-30T12:00:03.000Z" }),
    ], { conversationId: "c1" });
    expect(r).toBe(mensagens);
  });

  it("reconexão: tarefa casa com a mensagem ao vivo que já carrega a task_id", () => {
    const aoVivo = aplicarEvento(
      estadoInicialAtividade({ conversationId: "c1" }),
      { event_id: "a1", task_id: "t1", conversation_id: "c1", type: "agent.started", seq: 1 },
    );
    const mensagens = [
      { role: "assistant", text: "antiga", atividadeEventos: estadoInicialAtividade({ conversationId: "c1", taskId: "t0" }) },
      { role: "assistant", text: "", atividadeEventos: aoVivo },
    ];
    const r = associarHistoricoMensagens(mensagens, [
      linha({ event_id: "a2", event_type: "tool.completed", status: "completed", seq: 2, created_at: "2026-12-30T12:00:02.000Z" }),
    ], { conversationId: "c1" });
    expect(r[1].atividadeEventos.eventos.map((e) => e.event_id)).toEqual(["a1", "a2"]);
    expect(r[0]).toBe(mensagens[0]);
  });

  it("sem eventos ou sem mensagens devolve a lista como veio", () => {
    const mensagens = mensagensDoisTurnos();
    expect(associarHistoricoMensagens(mensagens, [], { conversationId: "c1" })).toBe(mensagens);
    expect(associarHistoricoMensagens([], [linha()], { conversationId: "c1" })).toEqual([]);
  });
});

describe("patch 2026-12-31: cancelamento no replay", () => {
  it("linha agent.cancelled/failed vira evento cancelled", () => {
    const e = linhaParaEvento(linha({ event_type: "agent.cancelled", status: "failed" }));
    expect(e.type).toBe("agent.cancelled");
    expect(e.status).toBe("cancelled");
  });
});
