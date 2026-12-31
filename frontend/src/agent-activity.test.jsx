import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  estadoInicialAtividade, aplicarEvento, adicionarToast,
} from "./agent-activity/atividade.js";
import {
  AgentActivityManager, ActivityFeed, DynamicStatusText, ProgressIndicator,
  SkeletonLoader, StatusBadge, ThinkingIndicator, Toasts,
} from "./components/agent-activity/AgentActivity.jsx";

let n = 0;
const ev = (type, extra = {}) => ({
  event_id: `r${++n}`,
  task_id: "t1",
  conversation_id: "c1",
  agent_id: "research",
  type,
  timestamp: 1_700_000_000_000 + n * 2000,
  seq: n,
  ...extra,
});
const estadoCom = (eventos) =>
  eventos.reduce(aplicarEvento, estadoInicialAtividade({ conversationId: "c1", taskId: "t1" }));

describe("AgentActivityManager", () => {
  it("executando: status dinâmico, progresso indeterminado sem %, feed recolhido", () => {
    const estado = estadoCom([
      ev("agent.started"),
      ev("search.started", { title: "Pesquisando fontes", metadata: { tool: "web" } }),
    ]);
    const html = renderToStaticMarkup(<AgentActivityManager estado={estado} />);
    expect(html).toContain("Pesquisando fontes");
    expect(html).toContain("Agente de pesquisa");
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("aa-indeterminado");
    expect(html).not.toContain("%");
    expect(html).not.toContain("aria-valuenow");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("aa-item-titulo"); // recolhido
  });

  it("concluído com total conhecido: 100% e badge verde", () => {
    const estado = estadoCom([
      ev("agent.planning", { metadata: { total_steps: 1 } }),
      ev("tool.started", { metadata: { tool: "web" } }),
      ev("tool.completed", { metadata: { tool: "web" } }),
      ev("agent.completed", { title: "Tarefa concluída" }),
    ]);
    const html = renderToStaticMarkup(<AgentActivityManager estado={estado} />);
    expect(html).toContain("Tarefa concluída");
    expect(html).toContain("100%");
    expect(html).toContain('aria-valuenow="100"');
    expect(html).toContain("aa-badge aa-completed");
    expect(html).not.toContain("aa-thinking");
  });

  it("sem eventos não renderiza nada (nada falso)", () => {
    expect(renderToStaticMarkup(<AgentActivityManager estado={estadoInicialAtividade()} />)).toBe("");
    expect(renderToStaticMarkup(<AgentActivityManager />)).toBe("");
  });

  it("compacto aplica classe e esconde rótulo do agente", () => {
    const estado = estadoCom([ev("agent.thinking")]);
    const html = renderToStaticMarkup(<AgentActivityManager estado={estado} compacto />);
    expect(html).toContain("aa-compacto");
    expect(html).not.toContain("Agente de pesquisa");
  });
});

describe("ActivityFeed", () => {
  it("aberto mostra ícone, título, descrição, horário, duração e erro", () => {
    const estado = estadoCom([
      ev("tool.started", { title: "Buscar preços", metadata: { tool: "precos" } }),
      ev("tool.failed", { message: "timeout na fonte", metadata: { tool: "precos" } }),
      ev("search.started", { title: "Pesquisando", metadata: { tool: "web" } }),
      ev("search.completed", { message: "5 fontes", metadata: { tool: "web" } }),
    ]);
    const html = renderToStaticMarkup(<ActivityFeed estado={estado} abertoInicial />);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Buscar preços");
    expect(html).toContain("aa-item-erro");
    expect(html).toContain("timeout na fonte");
    expect(html).toContain("5 fontes");
    expect(html).toContain("aa-item-duracao");
    expect(html).toContain("2,0s");
    expect(html).toContain("aa-item-hora");
    expect(html).toContain("1 com erro");
  });
});

describe("peças individuais", () => {
  it("ThinkingIndicator só aparece quando ativo", () => {
    expect(renderToStaticMarkup(<ThinkingIndicator ativo />)).toContain("aa-thinking");
    expect(renderToStaticMarkup(<ThinkingIndicator ativo={false} />)).toBe("");
  });

  it("StatusBadge colore por status e traduz o rótulo", () => {
    expect(renderToStaticMarkup(<StatusBadge status="running" />)).toContain("aa-running");
    expect(renderToStaticMarkup(<StatusBadge status="running" />)).toContain("processando");
    expect(renderToStaticMarkup(<StatusBadge status="failed" />)).toContain("aa-failed");
    expect(renderToStaticMarkup(<StatusBadge status="waiting" />)).toContain("aa-waiting");
    expect(renderToStaticMarkup(<StatusBadge status="cancelled" />)).toContain("cancelado");
  });

  it("ProgressIndicator determinado mostra %; indeterminado não inventa número", () => {
    const det = renderToStaticMarkup(
      <ProgressIndicator progresso={{ percentual: 50, feitas: 2, total: 4, executando: true, falhou: false, rotulo: "etapa 3 de 4" }} />
    );
    expect(det).toContain("50%");
    expect(det).toContain('aria-valuenow="50"');
    const ind = renderToStaticMarkup(
      <ProgressIndicator progresso={{ percentual: null, feitas: 1, total: 2, executando: true, falhou: false, rotulo: "trabalhando" }} />
    );
    expect(ind).toContain("aa-indeterminado");
    expect(ind).not.toContain("%");
    expect(ind).not.toContain("aria-valuenow");
  });

  it("DynamicStatusText de erro não mostra indicador de pensando", () => {
    const estado = estadoCom([ev("agent.started"), ev("agent.failed", { message: "sem conexão" })]);
    const html = renderToStaticMarkup(<DynamicStatusText estado={estado} />);
    expect(html).toContain("Falhou");
    expect(html).toContain("sem conexão");
    expect(html).not.toContain("aa-thinking");
  });

  it("SkeletonLoader é acessível e não finge conteúdo", () => {
    const html = renderToStaticMarkup(<SkeletonLoader linhas={3} />);
    expect(html).toContain("aa-skeleton");
    expect(html).toContain('aria-busy="true"');
    expect((html.match(/aa-skeleton-linha/g) || []).length).toBe(3);
  });
});

describe("frente c: ícone animado, cor semântica e horário no status", () => {
  it("executando: ícone da operação, classe semântica e horário do evento real", () => {
    const estado = estadoCom([
      ev("agent.started"),
      ev("search.started", { title: "Pesquisando fontes", metadata: { tool: "web" } }),
    ]);
    const html = renderToStaticMarkup(<DynamicStatusText estado={estado} />);
    expect(html).toContain("aa-status aa-running");
    expect(html).toContain("aa-status-icone");
    expect(html).toContain("aa-status-hora");
    expect(html).toMatch(/datetime=/i);
    expect(html).toContain("aa-thinking");
  });

  it("falha: classe semântica de erro e sem indicador de pensando", () => {
    const estado = estadoCom([ev("agent.started"), ev("agent.failed", { message: "sem conexão" })]);
    const html = renderToStaticMarkup(<DynamicStatusText estado={estado} />);
    expect(html).toContain("aa-status aa-failed");
    expect(html).toContain("aa-status-icone");
    expect(html).not.toContain("aa-thinking");
  });

  it("status sem timestamp real não inventa horário", () => {
    const html = renderToStaticMarkup(
      <DynamicStatusText status={{ status: "running", titulo: "Trabalhando", ativo: true, final: false }} />,
    );
    expect(html).not.toContain("aa-status-hora");
  });
});

describe("Toasts", () => {
  it("empilha com tipos, role de alerta no erro e botão de fechar rotulado", () => {
    let toasts = adicionarToast([], { id: "1", tipo: "success", titulo: "Salvo", agora: 0 });
    toasts = adicionarToast(toasts, { id: "2", tipo: "error", titulo: "Falhou", mensagem: "tente de novo", agora: 0 });
    toasts = adicionarToast(toasts, { id: "3", tipo: "loading", titulo: "Processando", agora: 0 });
    const html = renderToStaticMarkup(<Toasts toasts={toasts} aoFechar={() => {}} />);
    expect(html).toContain("aa-toast aa-success");
    expect(html).toContain("aa-toast aa-error");
    expect(html).toContain('role="alert"');
    expect(html).toContain("tente de novo");
    expect(html).toContain('aria-label="Fechar aviso: Salvo"');
    expect((html.match(/aa-toast-fechar/g) || []).length).toBe(3);
  });

  it("sem toasts não renderiza; sem aoFechar não mostra botão", () => {
    expect(renderToStaticMarkup(<Toasts toasts={[]} />)).toBe("");
    const toasts = adicionarToast([], { tipo: "info", titulo: "Oi", agora: 0 });
    expect(renderToStaticMarkup(<Toasts toasts={toasts} />)).not.toContain("aa-toast-fechar");
  });
});

describe("patch 2026-12-31: acessibilidade", () => {
  it("status dinâmico expõe uma única região live (thinking decorativo)", () => {
    const estado = estadoCom([ev("agent.started"), ev("agent.thinking")]);
    const html = renderToStaticMarkup(<DynamicStatusText estado={estado} />);
    expect(html.match(/role="status"/g)).toHaveLength(1);
    expect(html).toContain('aria-hidden="true"');
  });

  it("botão do feed sem aria-label escondendo título/resumo, com aria-controls", () => {
    const estado = estadoCom([
      ev("tool.started", { metadata: { tool: "web" } }),
      ev("tool.completed", { metadata: { tool: "web" } }),
    ]);
    const html = renderToStaticMarkup(<ActivityFeed estado={estado} />);
    expect(html).not.toContain('aria-label="Expandir atividades"');
    expect(html).toContain("aria-controls=");
    expect(html).toContain("Atividades");
    expect(html).toContain("1 etapa");
  });

  it("toast warning é status/polite; só error é alert/assertive", () => {
    const aviso = renderToStaticMarkup(
      <Toasts toasts={adicionarToast([], { tipo: "warning", titulo: "atenção", agora: 0 })} />);
    expect(aviso).toContain('role="status"');
    expect(aviso).not.toContain('role="alert"');
    const erro = renderToStaticMarkup(
      <Toasts toasts={adicionarToast([], { tipo: "error", titulo: "falhou", agora: 0 })} />);
    expect(erro).toContain('role="alert"');
    expect(erro).toContain('aria-live="assertive"');
  });
});

describe("auditoria frontend: toast sem título e progresso acessível", () => {
  it("toast só com mensagem (caminho do say) ganha título e nome de fechar", () => {
    const toasts = adicionarToast([], { tipo: "info", mensagem: "Conexão oscilou.", agora: 0 });
    const html = renderToStaticMarkup(<Toasts toasts={toasts} aoFechar={() => {}} />);
    expect(html).toContain("Conexão oscilou.");
    expect(html).toContain('aria-label="Fechar aviso: Conexão oscilou."');
    expect(html.match(/Conexão oscilou\./g)).toHaveLength(2); // título + aria-label, sem duplicar no corpo
  });

  it("progressbar expõe aria-valuetext com percentual e rótulo", () => {
    const html = renderToStaticMarkup(
      <ProgressIndicator progresso={{ percentual: 50, feitas: 2, total: 4, executando: true, falhou: false, rotulo: "etapa 3 de 4" }} />
    );
    expect(html).toContain('aria-valuetext="50% · etapa 3 de 4"');
  });

  it("feed aberto expõe dateTime ISO no horário do item", () => {
    const estado = estadoCom([ev("tool.started", { metadata: { tool: "web" } })]);
    const html = renderToStaticMarkup(<ActivityFeed estado={estado} abertoInicial />);
    expect(html).toMatch(/dateTime="\d{4}-\d{2}-\d{2}T/);
  });
});

describe("patch 2026-12-31 (2): progresso e toast", () => {
  it("planning completed não mostra concluído nem 100% no meio da execução", () => {
    const estado = estadoCom([
      ev("agent.started", { title: "Agente iniciou" }),
      ev("agent.planning", { status: "completed", title: "Plano do agente" }),
    ]);
    const html = renderToStaticMarkup(<AgentActivityManager estado={estado} />);
    expect(html).toContain("aa-thinking");
    expect(html).not.toContain("100%");
    expect(html).not.toContain("aa-concluido");
  });

  it("tarefa concluída com etapa que falhou e recuperou: barra verde, não vermelha", () => {
    const estado = estadoCom([
      ev("agent.started"),
      ev("tool.started", { metadata: { tool: "a" } }),
      ev("tool.failed", { metadata: { tool: "a" } }),
      ev("tool.started", { metadata: { tool: "b" } }),
      ev("tool.completed", { metadata: { tool: "b" } }),
      ev("agent.completed", { title: "Execução concluída" }),
    ]);
    const html = renderToStaticMarkup(<AgentActivityManager estado={estado} />);
    expect(html).toContain("aa-concluido");
    expect(html).not.toContain("aa-progresso aa-erro");
  });

  it("cancelado pinta o progresso de cinza (aa-cancelado)", () => {
    const estado = estadoCom([
      ev("agent.started"),
      ev("tool.started", { metadata: { tool: "a" } }),
      ev("agent.cancelled", { title: "Execução cancelada" }),
    ]);
    const html = renderToStaticMarkup(<AgentActivityManager estado={estado} />);
    expect(html).toContain("aa-cancelado");
    expect(html).toContain("cancelado");
  });

  it("toast só com mensagem (say do Home) tem título e fechar rotulado", () => {
    const toasts = adicionarToast([], { tipo: "info", mensagem: "Resposta copiada.", agora: 0 });
    const html = renderToStaticMarkup(<Toasts toasts={toasts} aoFechar={() => {}} />);
    expect(html).toContain("Resposta copiada.");
    expect(html).toContain('aria-label="Fechar aviso: Resposta copiada."');
    expect(html).not.toContain("aa-toast-mensagem");
  });
});

describe("frente A: progresso e feed consistentes", () => {
  it("erro sem percentual mensurável: barra indeterminada, nunca cheia/concluída", () => {
    const html = renderToStaticMarkup(
      <ProgressIndicator progresso={{ percentual: null, feitas: 0, total: 1, executando: false, falhou: true, rotulo: "falhou" }} />
    );
    expect(html).toContain("aa-erro");
    expect(html).toContain("aa-indeterminado");
    expect(html).not.toContain("100%");
    expect(html).not.toContain("aa-concluido");
  });

  it("feed aberto é cronológico com terminal no fim e resumo com processando", () => {
    const estado = estadoCom([
      ev("agent.started", { title: "Agente iniciou" }),
      ev("tool.started", { title: "Pesquisando", metadata: { tool: "web" } }),
      ev("agent.completed", { title: "Execução concluída" }),
    ]);
    const html = renderToStaticMarkup(<ActivityFeed estado={estado} abertoInicial />);
    expect(html.indexOf("Agente iniciou")).toBeLessThan(html.indexOf("Pesquisando"));
    expect(html.indexOf("Pesquisando")).toBeLessThan(html.indexOf("Execução concluída"));
    expect(html).toContain("processando");
    // terminal rebaixado: nenhum badge concluído para ele com etapa rodando
    expect(html).toContain("aguardando etapa em execução");
  });
});
