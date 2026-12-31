import { describe, expect, it } from "vitest";
import { aplicarEvento, estadoInicialAtividade } from "./atividade.js";
import { associarHistoricoMensagens, buscarHistoricoAtividade, linhaParaEvento, tarefaEmAberto } from "./replay.js";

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
function clienteFalso({ linhas = [], erro = null, erroNaPagina = null, sessao = { user: { id: "u1" } }, explodir = false } = {}) {
  const chamadas = [];
  let pagina = 0;
  const consulta = {
    select: (c) => { chamadas.push(["select", c]); return consulta; },
    eq: (c, v) => { chamadas.push(["eq", c, v]); return consulta; },
    order: (c, o) => { chamadas.push(["order", c, o]); return consulta; },
    range: (inicio, fim) => {
      chamadas.push(["range", inicio, fim]);
      if (explodir) return Promise.reject(new Error("rede caiu"));
      pagina += 1;
      const erroPagina = erro ?? (erroNaPagina === pagina ? { code: "500", message: "falha" } : null);
      return Promise.resolve({
        data: erroPagina ? null : linhas.slice(inicio, fim + 1),
        error: erroPagina,
      });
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
    // não cola na r2: marcador órfão próprio entre p1 e p2, estado preservado
    expect(r).toHaveLength(4);
    expect(r[1].replaySemResposta).toBe(true);
    expect(r[1].replayOrfa).toBe(true);
    expect(r[3].text).toBe("r2");
    expect(r[3].atividadeEventos).toBeUndefined();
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

  it("cancelada sem resposta não some no reload: marcador no lugar certo", () => {
    const mensagens = [
      { role: "user", text: "texto longo", created_at: "2026-12-30T12:00:00.000Z" },
    ];
    const r = associarHistoricoMensagens(mensagens, [
      linha(),
      linha({ event_id: "e2", event_type: "agent.cancelled", status: "cancelled", seq: 2, created_at: "2026-12-30T12:00:04.000Z" }),
    ], { conversationId: "c1" });
    expect(r).toHaveLength(2);
    expect(r[1].role).toBe("assistant");
    expect(r[1].cancelada).toBe(true);
    expect(r[1].atividadeEventos.eventos.map((e) => e.type)).toEqual(["agent.started", "agent.cancelled"]);
    expect(tarefaEmAberto(r)).toBe(false);
    // replay de novo não duplica o marcador
    const r2 = associarHistoricoMensagens(r, [
      linha(),
      linha({ event_id: "e2", event_type: "agent.cancelled", status: "cancelled", seq: 2, created_at: "2026-12-30T12:00:04.000Z" }),
    ], { conversationId: "c1" });
    expect(r2).toHaveLength(2);
  });

  it("em execução no reload: marcador em aberto p/ polling até o terminal", () => {
    const mensagens = [
      { role: "user", text: "pesquise", created_at: "2026-12-30T12:00:00.000Z" },
    ];
    const r = associarHistoricoMensagens(mensagens, [linha()], { conversationId: "c1" });
    expect(r).toHaveLength(2);
    expect(r[1].incompleto).toBe(true);
    expect(tarefaEmAberto(r)).toBe(true);
  });

  it("cancelada com resposta tardia é marcada, não parece concluída", () => {
    const mensagens = [
      { role: "user", text: "texto longo", created_at: "2026-12-30T12:00:00.000Z" },
      { role: "assistant", text: "resposta completa tardia", created_at: "2026-12-30T12:00:09.000Z" },
    ];
    const r = associarHistoricoMensagens(mensagens, [
      linha(),
      linha({ event_id: "e2", event_type: "agent.cancelled", status: "cancelled", seq: 2, created_at: "2026-12-30T12:00:04.000Z" }),
    ], { conversationId: "c1" });
    expect(r).toHaveLength(2);
    expect(r[1].cancelada).toBe(true);
    expect(r[1].incompleto).toBe(true);
  });
});

describe("auditoria frontend: paginação do replay (>1000 eventos)", () => {
  const muitasLinhas = (total) => Array.from({ length: total }, (_, i) => linha({
    event_id: `e${total - i}`,
    seq: total - i,
    created_at: new Date(Date.UTC(2026, 11, 30, 12, 0, total - i)).toISOString(),
  }));

  it("pagina de 1000 em 1000 e devolve todos os 2500, ordenados", async () => {
    const cliente = clienteFalso({ linhas: muitasLinhas(2500) });
    const eventos = await buscarHistoricoAtividade({ cliente, conversationId: "c1" });
    expect(eventos).toHaveLength(2500);
    expect(eventos[0].event_id).toBe("e1");
    expect(eventos[2499].event_id).toBe("e2500");
    expect(cliente.chamadas.filter((c) => c[0] === "range")).toEqual([
      ["range", 0, 999], ["range", 1000, 1999], ["range", 2000, 2999],
    ]);
    // desempate estável da paginação
    expect(cliente.chamadas).toContainEqual(["order", "event_id", { ascending: false }]);
  });

  it("respeita o teto total e não pagina além dele", async () => {
    const cliente = clienteFalso({ linhas: muitasLinhas(2500) });
    const eventos = await buscarHistoricoAtividade({ cliente, conversationId: "c1", limite: 1500 });
    expect(eventos).toHaveLength(1500);
    expect(cliente.chamadas.filter((c) => c[0] === "range")).toEqual([
      ["range", 0, 999], ["range", 1000, 1499],
    ]);
  });

  it("linha repetida entre páginas (offset deslocado) entra uma vez só", async () => {
    const linhas = muitasLinhas(1001);
    linhas.splice(1000, 0, linhas[999]); // mesma linha no fim da pág. 1 e início da 2
    const cliente = clienteFalso({ linhas });
    const eventos = await buscarHistoricoAtividade({ cliente, conversationId: "c1" });
    expect(eventos).toHaveLength(1001);
    expect(new Set(eventos.map((e) => e.event_id)).size).toBe(1001);
  });

  it("erro numa página seguinte devolve o parcial já lido (fail-soft)", async () => {
    const cliente = clienteFalso({ linhas: muitasLinhas(2500), erroNaPagina: 2 });
    const eventos = await buscarHistoricoAtividade({ cliente, conversationId: "c1" });
    expect(eventos).toHaveLength(1000);
  });
});

describe("patch 2026-12-31 (2): message_id quando presente", () => {
  it("linha com message_id casa direto com a mensagem dona, sem depender de tempo", () => {
    const mensagens = [
      { role: "assistant", id: "m-outra", text: "outra", created_at: "2026-12-30T12:00:05.000Z" },
      { role: "assistant", id: "m-dona", text: "dona", created_at: "2026-12-30T12:00:04.000Z" },
    ];
    const r = associarHistoricoMensagens(mensagens, [
      linha({ message_id: "m-dona" }),
      linha({ event_id: "e2", message_id: "m-dona", event_type: "agent.completed", status: "completed", seq: 2, created_at: "2026-12-30T12:00:03.000Z" }),
    ], { conversationId: "c1" });
    expect(r[1].atividadeEventos.eventos.map((e) => e.event_id)).toEqual(["e1", "e2"]);
    expect(r[0].atividadeEventos).toBeUndefined();
    expect(linhaParaEvento(linha({ message_id: "m-dona" })).message_id).toBe("m-dona");
  });
});

describe("reconciliação Activity UI: marcador órfão acompanha o desfecho", () => {
  it("poll: marcador em execução vira cancelada quando o terminal chega", () => {
    const mensagens = [
      { role: "user", text: "texto longo", created_at: "2026-12-30T12:00:00.000Z" },
    ];
    const r1 = associarHistoricoMensagens(mensagens, [linha()], { conversationId: "c1" });
    expect(r1[1].text).toBe("");
    expect(tarefaEmAberto(r1)).toBe(true);
    const r2 = associarHistoricoMensagens(r1, [
      linha(),
      linha({ event_id: "e2", event_type: "agent.cancelled", status: "cancelled", seq: 2, created_at: "2026-12-30T12:00:04.000Z" }),
    ], { conversationId: "c1" });
    expect(r2).toHaveLength(2);
    expect(r2[1].text).toBe("Tarefa cancelada.");
    expect(r2[1].cancelada).toBe(true);
    expect(tarefaEmAberto(r2)).toBe(false);
  });

  it("âncora: terminal depois da pergunta seguinte não desloca o marcador", () => {
    const mensagens = [
      { role: "user", text: "p1", created_at: "2026-12-30T12:00:00.000Z" },
      { role: "user", text: "p2", created_at: "2026-12-30T12:00:10.000Z" },
      { role: "assistant", text: "r2", created_at: "2026-12-30T12:00:15.000Z" },
    ];
    const r = associarHistoricoMensagens(mensagens, [
      linha({ created_at: "2026-12-30T12:00:01.000Z" }),
      linha({ event_id: "e2", event_type: "agent.cancelled", status: "cancelled", seq: 2, created_at: "2026-12-30T12:00:12.000Z" }),
    ], { conversationId: "c1" });
    expect(r).toHaveLength(4);
    expect(r[1].replayOrfa).toBe(true);
    expect(r[2].text).toBe("p2");
    expect(r[3].text).toBe("r2");
    expect(r[3].atividadeEventos).toBeUndefined();
  });
});
