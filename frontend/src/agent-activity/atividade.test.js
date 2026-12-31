import { describe, expect, it } from "vitest";
import {
  validarEvento, estadoInicialAtividade, aplicarEvento, mesclarHistorico,
  itensFeed, statusAtual, progressoAtividade, rotuloAgente,
  adicionarToast, removerToast, expirarToasts, LIMITE_TOASTS,
} from "./atividade.js";

let n = 0;
const ev = (type, extra = {}) => ({
  event_id: `e${++n}`,
  task_id: "t1",
  conversation_id: "c1",
  agent_id: "general",
  type,
  timestamp: 1_700_000_000_000 + n * 1000,
  seq: n,
  ...extra,
});
const aplicarTodos = (estado, eventos) => eventos.reduce(aplicarEvento, estado);

describe("validarEvento", () => {
  it("aceita e normaliza evento do contrato", () => {
    const r = validarEvento({
      event_id: " a1 ", type: "tool.started", timestamp: "2026-12-30T12:00:00Z",
      seq: 3, title: " Buscar ", metadata: { tool: "web" },
    });
    expect(r.ok).toBe(true);
    expect(r.evento.event_id).toBe("a1");
    expect(r.evento.status).toBe("running"); // presumido do tipo
    expect(r.evento.timestamp).toBe(Date.parse("2026-12-30T12:00:00Z"));
    expect(r.evento.title).toBe("Buscar");
  });

  it("rejeita malformado: sem event_id, sem type, type/status fora do contrato, não-objeto", () => {
    expect(validarEvento({ type: "agent.started" }).ok).toBe(false);
    expect(validarEvento({ event_id: "x" }).ok).toBe(false);
    expect(validarEvento({ event_id: "x", type: "agent.explodiu" }).ok).toBe(false);
    expect(validarEvento({ event_id: "x", type: "agent.started", status: "voando" }).ok).toBe(false);
    expect(validarEvento(null).ok).toBe(false);
    expect(validarEvento("agent.started").ok).toBe(false);
    expect(validarEvento([]).ok).toBe(false);
  });
});

describe("aplicarEvento / fluxo de sucesso", () => {
  it("sucesso completo: status final completed e progresso 100", () => {
    const estado = aplicarTodos(estadoInicialAtividade({ conversationId: "c1", taskId: "t1" }), [
      ev("agent.started"),
      ev("agent.planning", { metadata: { total_steps: 2 } }),
      ev("search.started", { metadata: { tool: "web_search" } }),
      ev("search.completed", { metadata: { tool: "web_search" } }),
      ev("tool.started", { metadata: { tool: "resumir" } }),
      ev("tool.completed", { metadata: { tool: "resumir" } }),
      ev("response.started"),
      ev("response.delta", { message: "Olá" }),
      ev("response.completed"),
      ev("agent.completed"),
    ]);
    const atual = statusAtual(estado);
    expect(atual.status).toBe("completed");
    expect(atual.final).toBe(true);
    expect(atual.ativo).toBe(false);
    const prog = progressoAtividade(estado);
    expect(prog.percentual).toBe(100);
    expect(prog.feitas).toBe(2);
    expect(prog.totalConhecido).toBe(2);
  });

  it("nunca concluído enquanto executa: agent.completed com ferramenta rodando mantém running", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("agent.started"),
      ev("tool.started", { metadata: { tool: "lenta" } }),
      ev("agent.completed"),
    ]);
    expect(statusAtual(estado).status).toBe("running");
    expect(progressoAtividade(estado).percentual).not.toBe(100);
  });

  it("é imutável e evento inválido devolve o mesmo estado", () => {
    const inicial = estadoInicialAtividade({ conversationId: "c1" });
    const depois = aplicarEvento(inicial, ev("agent.started"));
    expect(depois).not.toBe(inicial);
    expect(inicial.eventos).toHaveLength(0);
    expect(aplicarEvento(depois, { type: "agent.started" })).toBe(depois);
    expect(aplicarEvento(depois, null)).toBe(depois);
  });
});

describe("erro e cancelamento", () => {
  it("falha da ferramenta agrupa no item com erro e duração; agente falhou é final", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("agent.started"),
      ev("tool.started", { title: "Buscar preços", metadata: { tool: "precos" } }),
      ev("tool.failed", { message: "timeout na fonte", metadata: { tool: "precos" } }),
      ev("agent.failed", { message: "não consegui concluir" }),
    ]);
    const feed = itensFeed(estado);
    const ferramenta = feed.find((i) => i.categoria === "tool");
    expect(ferramenta.status).toBe("failed");
    expect(ferramenta.erro).toBe("timeout na fonte");
    expect(ferramenta.duracaoMs).toBeGreaterThan(0);
    expect(ferramenta.eventos).toHaveLength(2);
    expect(statusAtual(estado).status).toBe("failed");
    expect(progressoAtividade(estado).falhou).toBe(true);
  });

  it("cancelamento encerra itens abertos como cancelled", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("agent.started"),
      ev("code.started", { metadata: { tool: "script" } }),
      ev("agent.cancelled"),
    ]);
    const feed = itensFeed(estado);
    expect(feed.find((i) => i.categoria === "code").status).toBe("cancelled");
    expect(statusAtual(estado).status).toBe("cancelled");
    expect(statusAtual(estado).final).toBe(true);
  });
});

describe("agrupamento do feed", () => {
  it("started/progress/completed da mesma ferramenta viram um item só", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("tool.started", { metadata: { tool: "web" }, title: "Pesquisando na web" }),
      ev("tool.progress", { metadata: { tool: "web" }, message: "3 fontes abertas" }),
      ev("tool.completed", { metadata: { tool: "web" } }),
    ]);
    const feed = itensFeed(estado);
    expect(feed).toHaveLength(1);
    expect(feed[0].status).toBe("completed");
    expect(feed[0].descricao).toBe("3 fontes abertas");
    expect(feed[0].inicio).toBeLessThan(feed[0].fim);
    expect(feed[0].duracaoMs).toBe(feed[0].fim - feed[0].inicio);
  });

  it("reusar a ferramenta depois de terminar abre item novo", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("tool.started", { metadata: { tool: "web" } }),
      ev("tool.completed", { metadata: { tool: "web" } }),
      ev("tool.started", { metadata: { tool: "web" } }),
    ]);
    const feed = itensFeed(estado);
    expect(feed).toHaveLength(2);
    expect(feed[0].status).toBe("completed");
    expect(feed[1].status).toBe("running");
    expect(feed[0].id).not.toBe(feed[1].id);
  });

  it("response.delta não vaza texto da resposta como descrição", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("response.started"),
      ev("response.delta", { message: "texto secreto da resposta" }),
    ]);
    const item = itensFeed(estado)[0];
    expect(item.descricao).toBeNull();
    expect(item.deltas).toBe(1);
    expect(statusAtual(estado).mensagem).toBeNull();
  });
});

describe("duplicados, fora de ordem e isolamento", () => {
  it("duplicado por event_id é ignorado (mesmo estado)", () => {
    const evento = ev("agent.started");
    const estado = aplicarEvento(estadoInicialAtividade(), evento);
    expect(aplicarEvento(estado, evento)).toBe(estado);
    expect(estado.eventos).toHaveLength(1);
  });

  it("fora de ordem: completed antes do started ordena por seq e agrupa", () => {
    const inicio = ev("tool.started", { metadata: { tool: "web" } });
    const fim = ev("tool.completed", { metadata: { tool: "web" } });
    const estado = aplicarTodos(estadoInicialAtividade(), [fim, inicio]);
    expect(estado.eventos.map((e) => e.type)).toEqual(["tool.started", "tool.completed"]);
    const feed = itensFeed(estado);
    expect(feed).toHaveLength(1);
    expect(feed[0].status).toBe("completed");
    expect(feed[0].duracaoMs).toBeGreaterThan(0);
  });

  it("isolamento: evento de outra conversa ou tarefa é ignorado", () => {
    const estado = estadoInicialAtividade({ conversationId: "c1", taskId: "t1" });
    expect(aplicarEvento(estado, ev("agent.started", { conversation_id: "c2" }))).toBe(estado);
    expect(aplicarEvento(estado, ev("agent.started", { task_id: "t2" }))).toBe(estado);
    const ok = aplicarEvento(estado, ev("agent.started"));
    expect(ok.eventos).toHaveLength(1);
  });

  it("sem dono definido, o primeiro evento define conversa/tarefa", () => {
    const estado = aplicarEvento(estadoInicialAtividade(), ev("agent.started"));
    expect(estado.conversationId).toBe("c1");
    expect(estado.taskId).toBe("t1");
    expect(aplicarEvento(estado, ev("agent.thinking", { conversation_id: "outra" }))).toBe(estado);
  });
});

describe("mesclarHistorico (reconexão/reload)", () => {
  it("mescla persistidos sem duplicar os já vistos ao vivo", () => {
    const e1 = ev("agent.started");
    const e2 = ev("search.started", { metadata: { tool: "web" } });
    const e3 = ev("search.completed", { metadata: { tool: "web" } });
    const aoVivo = aplicarEvento(estadoInicialAtividade({ conversationId: "c1" }), e2);
    const mesclado = mesclarHistorico(aoVivo, [e1, e2, e3]);
    expect(mesclado.eventos.map((e) => e.event_id)).toEqual([e1.event_id, e2.event_id, e3.event_id]);
    expect(itensFeed(mesclado).find((i) => i.categoria === "search").status).toBe("completed");
    // mesclar de novo não muda nada
    expect(mesclarHistorico(mesclado, [e1, e2, e3])).toBe(mesclado);
  });

  it("histórico de outra conversa não entra", () => {
    const estado = estadoInicialAtividade({ conversationId: "c1" });
    const mesclado = mesclarHistorico(estado, [ev("agent.started", { conversation_id: "c9" })]);
    expect(mesclado).toBe(estado);
  });
});

describe("progresso honesto", () => {
  it("sem total conhecido, percentual é null (indeterminado)", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("agent.started"),
      ev("tool.started", { metadata: { tool: "a" } }),
      ev("tool.completed", { metadata: { tool: "a" } }),
      ev("tool.started", { metadata: { tool: "b" } }),
    ]);
    const prog = progressoAtividade(estado);
    expect(prog.percentual).toBeNull();
    expect(prog.determinado).toBe(false);
    expect(prog.feitas).toBe(1);
    expect(prog.executando).toBe(true);
  });

  it("com total conhecido, percentual = etapas finais / total", () => {
    const estado = aplicarTodos(estadoInicialAtividade(), [
      ev("agent.planning", { metadata: { total_steps: 4 } }),
      ev("tool.started", { metadata: { tool: "a" } }),
      ev("tool.completed", { metadata: { tool: "a" } }),
      ev("tool.started", { metadata: { tool: "b" } }),
      ev("tool.completed", { metadata: { tool: "b" } }),
    ]);
    expect(progressoAtividade(estado).percentual).toBe(50);
  });

  it("estado vazio: pending e sem percentual", () => {
    const estado = estadoInicialAtividade();
    expect(statusAtual(estado).status).toBe("pending");
    expect(progressoAtividade(estado).percentual).toBeNull();
    expect(itensFeed(estado)).toEqual([]);
  });

  it("waiting e reconnecting aparecem como status atual ativo", () => {
    const aguardando = aplicarTodos(estadoInicialAtividade(), [
      ev("agent.started"), ev("agent.waiting", { message: "aguardando aprovação" }),
    ]);
    expect(statusAtual(aguardando).status).toBe("waiting");
    const reconectando = aplicarEvento(aguardando, ev("connection.reconnecting"));
    expect(statusAtual(reconectando).status).toBe("retrying");
  });
});

describe("rotuloAgente", () => {
  it("mapeia tipos conhecidos e cai para geral no desconhecido", () => {
    expect(rotuloAgente("research")).toBe("Agente de pesquisa");
    expect(rotuloAgente("code-agent-2")).toBe("Agente de código");
    expect(rotuloAgente("browser")).toBe("Agente navegador");
    expect(rotuloAgente("file")).toBe("Agente de arquivos");
    expect(rotuloAgente("automation")).toBe("Agente de automação");
    expect(rotuloAgente("knowledge")).toBe("Agente de conhecimento");
    expect(rotuloAgente("general")).toBe("Agente geral");
    expect(rotuloAgente("xyz-123")).toBe("Agente geral");
    expect(rotuloAgente(null)).toBe("Agente geral");
  });
});

describe("toasts", () => {
  it("respeita o limite, descartando os mais antigos", () => {
    let toasts = [];
    for (let i = 1; i <= LIMITE_TOASTS + 2; i++) {
      toasts = adicionarToast(toasts, { tipo: "info", titulo: `t${i}`, agora: 1000 + i });
    }
    expect(toasts).toHaveLength(LIMITE_TOASTS);
    expect(toasts.map((t) => t.titulo)).toEqual(["t3", "t4", "t5", "t6"]);
  });

  it("tipos válidos passam, inválido vira info, loading não expira sozinho", () => {
    let toasts = [];
    for (const tipo of ["success", "warning", "error", "info", "loading"]) {
      toasts = adicionarToast(toasts, { tipo, titulo: tipo, agora: 0 });
    }
    expect(toasts.map((t) => t.tipo)).toEqual(["warning", "error", "info", "loading"]);
    expect(toasts.find((t) => t.tipo === "loading").expiraEm).toBeNull();
    const invalido = adicionarToast([], { tipo: "explosao", titulo: "x", agora: 0 });
    expect(invalido[0].tipo).toBe("info");
  });

  it("expiração por timestamp e remoção manual", () => {
    let toasts = adicionarToast([], { id: "a", tipo: "success", titulo: "ok", agora: 1000, duracaoMs: 2000 });
    toasts = adicionarToast(toasts, { id: "b", tipo: "loading", titulo: "indo", agora: 1000 });
    expect(expirarToasts(toasts, 2999)).toBe(toasts);
    const expirados = expirarToasts(toasts, 3000);
    expect(expirados.map((t) => t.id)).toEqual(["b"]);
    expect(removerToast(expirados, "b")).toEqual([]);
    expect(removerToast(expirados, "nada")).toBe(expirados);
  });

  it("mesmo id substitui (loading vira success sem duplicar)", () => {
    let toasts = adicionarToast([], { id: "job", tipo: "loading", titulo: "processando", agora: 0 });
    toasts = adicionarToast(toasts, { id: "job", tipo: "success", titulo: "pronto", agora: 5000 });
    expect(toasts).toHaveLength(1);
    expect(toasts[0].tipo).toBe("success");
  });
});

describe("patch 2026-12-31: itens instantâneos, cancelamento, paralelismo", () => {
  it("model.selected running fecha em agent.completed; progresso 100", () => {
    const estado = aplicarTodos(estadoInicialAtividade({ conversationId: "c1", taskId: "t1" }), [
      ev("agent.started"),
      ev("model.selected", { status: "running" }),
      ev("agent.completed"),
    ]);
    const modelo = itensFeed(estado).find((i) => i.categoria === "model");
    expect(modelo.status).toBe("completed");
    expect(statusAtual(estado).status).toBe("completed");
    expect(progressoAtividade(estado).percentual).toBe(100);
  });

  it("model.retrying fecha como failed em agent.failed", () => {
    const estado = aplicarTodos(estadoInicialAtividade({ conversationId: "c1", taskId: "t1" }), [
      ev("model.retrying", { status: "retrying" }),
      ev("agent.failed"),
    ]);
    expect(itensFeed(estado).find((i) => i.categoria === "model").status).toBe("failed");
  });

  it("ferramenta em execução NÃO fecha em agent.completed", () => {
    const estado = aplicarTodos(estadoInicialAtividade({ conversationId: "c1", taskId: "t1" }), [
      ev("tool.started", { metadata: { tool: "web_pesquisar" } }),
      ev("agent.completed"),
    ]);
    expect(itensFeed(estado).find((i) => i.categoria === "tool").status).toBe("running");
  });

  it("agent.cancelled com status failed normaliza para cancelled", () => {
    const r = validarEvento({ event_id: "x1", type: "agent.cancelled", status: "failed" });
    expect(r.evento.status).toBe("cancelled");
  });

  it("terminal duplicado da mesma tarefa (event_id diferente) é deduplicado", () => {
    let estado = estadoInicialAtividade({ conversationId: "c1", taskId: "t1" });
    estado = aplicarEvento(estado, ev("agent.cancelled", { status: "cancelled" }));
    const depois = aplicarEvento(estado, ev("agent.cancelled", { status: "failed" }));
    expect(depois).toBe(estado);
    estado = aplicarEvento(estado, ev("agent.completed"));
    expect(aplicarEvento(estado, ev("agent.completed"))).toBe(estado);
  });

  it("chamadas paralelas da mesma ferramenta com tool_call_id viram 2 itens", () => {
    const estado = aplicarTodos(estadoInicialAtividade({ conversationId: "c1", taskId: "t1" }), [
      ev("tool.started", { metadata: { tool: "web_pesquisar", tool_call_id: "call-a" } }),
      ev("tool.started", { metadata: { tool: "web_pesquisar", tool_call_id: "call-b" } }),
      ev("tool.completed", { metadata: { tool: "web_pesquisar", tool_call_id: "call-b" } }),
      ev("tool.completed", { metadata: { tool: "web_pesquisar", tool_call_id: "call-a" } }),
    ]);
    const ferramentas = itensFeed(estado).filter((i) => i.categoria === "tool");
    expect(ferramentas).toHaveLength(2);
    expect(ferramentas.every((i) => i.status === "completed")).toBe(true);
    expect(ferramentas[0].duracaoMs).toBeGreaterThan(ferramentas[1].duracaoMs);
  });
});
