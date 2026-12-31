import { describe, expect, it } from "vitest";
import { anexosParaEnvio, classeDoAnexo, ehArquivoDeTexto, resumoAnexos } from "./anexos.js";
import { AGENTES, agentePorId, lerAgenteSelecionado, normalizarAgenteId, payloadAgente, salvarAgenteSelecionado } from "./agentes.js";
// Consentimento: estes testes simulam usuario que ACEITOU preferencias/analiticos
// (sem aceite, gravarLocal barra a gravacao - ver consentimento.test.js).
const ACEITE = JSON.stringify({ versao: 2, categorias: { essenciais: true, preferencias: true, analiticos: true, marketing: false }, decididoEm: new Date().toISOString(), expiraEm: new Date(Date.now() + 864e5).toISOString(), registro: [] });
globalThis.localStorage = { _m: new Map([["skynet.consentimento.v1", ACEITE]]), get length() { return this._m.size; }, key(i) { return [...this._m.keys()][i] ?? null; }, getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } };


const IMG = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

describe("anexosParaEnvio", () => {
  it("imagem com dataURL viaja multimodal (dados), não só exibição", () => {
    const [a] = anexosParaEnvio([{ nome: "print.png", tipo: "image/png", tamanho: 123, url: IMG }]);
    expect(a).toMatchObject({ nome: "print.png", dados: IMG });
  });

  it("texto lido viaja como texto estruturado, truncado no limite", () => {
    const [a] = anexosParaEnvio([{ nome: "notas.md", tipo: "text/markdown", tamanho: 9, texto: "x".repeat(30000) }]);
    expect(a.texto).toHaveLength(20000);
    expect(a.dados).toBeUndefined();
  });

  it("binário sem leitura e imagem blob viram metadado honesto", () => {
    const saida = anexosParaEnvio([
      { nome: "contrato.pdf", tipo: "application/pdf", tamanho: 5000, url: "" },
      { nome: "audio.webm", tipo: "audio/webm", tamanho: 800, url: "blob:http://x/1" },
    ]);
    expect(saida).toEqual([
      { nome: "contrato.pdf", tipo: "application/pdf", tamanho: 5000 },
      { nome: "audio.webm", tipo: "audio/webm", tamanho: 800 },
    ]);
  });

  it("respeita teto de 8 anexos e 4 imagens", () => {
    const muitos = Array.from({ length: 10 }, (_, i) => ({ nome: `f${i}.png`, tipo: "image/png", url: IMG }));
    const saida = anexosParaEnvio(muitos);
    expect(saida).toHaveLength(8);
    expect(saida.filter((a) => a.dados)).toHaveLength(4);
  });

  it("classe e resumo dizem o que realmente vai", () => {
    expect(classeDoAnexo({ nome: "a.py", tipo: "" })).toBe("texto");
    expect(ehArquivoDeTexto({ name: "a.pdf", type: "application/pdf" })).toBe(false);
    expect(resumoAnexos([{ nome: "p.png", tipo: "image/png", url: IMG }, { nome: "c.pdf", tipo: "application/pdf" }]))
      .toContain("não lido");
  });
});

describe("agentes selecionáveis", () => {
  it("catálogo espelha os especialistas do backend + auto", () => {
    expect(AGENTES.map((a) => a.id)).toEqual(
      ["auto", "conversa", "pesquisador", "programador", "analista", "criador", "operador"],
    );
  });

  it("auto vai ausente do payload; especialista vai nomeado", () => {
    expect(payloadAgente("auto")).toEqual({});
    expect(payloadAgente("pesquisador")).toEqual({ agente: "pesquisador" });
    expect(payloadAgente("inventado")).toEqual({});
    expect(normalizarAgenteId(" PROGRAMADOR ")).toBe("programador");
    expect(agentePorId("x").id).toBe("auto");
  });

  it("seleção persiste no armazenamento", () => {
    const store = { v: null, getItem() { return this.v; }, setItem(_k, v) { this.v = v; } };
    expect(lerAgenteSelecionado(store)).toBe("auto");
    salvarAgenteSelecionado("analista", store);
    expect(lerAgenteSelecionado(store)).toBe("analista");
  });
});
