import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TelaEstado } from "./TelaEstado.jsx";

const base = { onVerificar: () => {}, onBypass: () => {}, onSairBypass: () => {} };
const render = (props) => renderToStaticMarkup(<TelaEstado {...base} {...props} />);

describe("TelaEstado — telas item a item, nada simulado", () => {
  it("manutenção em andamento bloqueia, sem previsão inventada e componente não medido", () => {
    const html = render({ tela: "manutencao", status: { modo: "manutencao", programada: false, mensagem: null, inicio: new Date("2026-12-31T18:00:00-03:00"), previsaoFim: null, componentes: null, bypassPermitido: false } });
    expect(html).toContain("Manutenção em andamento");
    expect(html).toContain("não informada pelo servidor");
    expect(html).toContain("Não medido");
    expect(html).toContain("Verificar novamente");
    expect(html).not.toContain("%");
    expect(html).not.toContain("Entrar mesmo assim");
    expect(html).toContain('aria-live="polite"');
  });
  it("bypass só aparece quando o payload permite E é admin/dev (podeBypass)", () => {
    const status = { modo: "manutencao", programada: false, componentes: [{ nome: "chat", estado: "fora", ms: null }], bypassPermitido: true };
    expect(render({ tela: "manutencao", status, podeBypass: true })).toContain("Entrar mesmo assim (admin/dev)");
    expect(render({ tela: "manutencao", status, podeBypass: false })).not.toContain("Entrar mesmo assim");
    expect(render({ tela: "manutencao", status })).toContain("ms não medido");
  });
  it("programada, somente-leitura e degradado são avisos com mensagem do servidor", () => {
    const prog = render({ tela: "programada", status: { modo: "manutencao", programada: true, mensagem: "Janela às 20h.", inicio: new Date("2026-12-31T20:00:00-03:00"), previsaoFim: new Date("2026-12-31T21:00:00-03:00"), componentes: [] } });
    expect(prog).toContain("Manutenção programada");
    expect(prog).toContain("Janela às 20h.");
    expect(prog).toContain("Previsão de término informada pelo servidor");
    expect(render({ tela: "somente_leitura", status: { modo: "somente_leitura", componentes: null } })).toContain("Modo somente leitura");
    expect(render({ tela: "degradado", status: { modo: "degradado", componentes: [{ nome: "modelos", estado: "degradado", ms: 900 }] } })).toContain("900 ms");
  });
  it("offline/sem resposta: retry real, reconectando ao verificar, resultado com ms real", () => {
    const ultimo = { ok: false, ms: 812, erro: "Não foi possível alcançar o servidor.", em: new Date("2026-12-31T18:31:05-03:00") };
    const html = render({ tela: "offline", ultimo, segundosProxima: 10 });
    expect(html).toContain("Sem conexão");
    expect(html).toContain("falhou após 812 ms");
    expect(html).toContain("Nova verificação automática em 10s");
    expect(render({ tela: "sem_resposta", verificando: true })).toContain("Reconectando…");
    expect(render({ tela: "offline", verificando: true })).toContain("Verificando…");
    const ok = render({ tela: "degradado", status: { modo: "degradado", componentes: null }, ultimo: { ok: true, ms: 123, status: { modo: "degradado" }, em: new Date() } });
    expect(ok).toContain("resposta em 123 ms · modo degradado");
  });
});
