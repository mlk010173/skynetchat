import { describe, expect, it } from "vitest";
import { criarFiltroDuplicadosStream } from "./stream-dedup.js";

describe("filtro de duplicados do stream (canônico + AI SDK/legado)", () => {
  it("token entregue nos dois protocolos entra uma vez só", () => {
    const f = criarFiltroDuplicadosStream();
    const entregues = [];
    // sequência real do backend (enviaTexto): canônico, depois 0:"…"
    for (const token of ["Olá", ", ", "mundo", "!"]) {
      if (f.deltaCanonico(token)) entregues.push(token);
      if (f.deltaSimples(token)) entregues.push(token);
    }
    expect(entregues.join("")).toBe("Olá, mundo!");
  });

  it("token repetido de verdade não é descartado", () => {
    const f = criarFiltroDuplicadosStream();
    const entregues = [];
    for (const token of ["a", "a", "a"]) {
      if (f.deltaCanonico(token)) entregues.push(token);
      if (f.deltaSimples(token)) entregues.push(token);
    }
    expect(entregues.join("")).toBe("aaa");
  });

  it("stream só-canônico e só-simples entregam tudo", () => {
    const canonico = criarFiltroDuplicadosStream();
    expect(["x", "x"].filter((t) => canonico.deltaCanonico(t))).toHaveLength(2);
    const simples = criarFiltroDuplicadosStream();
    expect(["x", "x"].filter((t) => simples.deltaSimples(t))).toHaveLength(2);
  });

  it("quadro no meio limpa o pendente: mesmo texto depois não é cópia", () => {
    const f = criarFiltroDuplicadosStream();
    expect(f.deltaCanonico("oi")).toBe(true);
    f.outroQuadro(); // ex.: etapa/atividade entre os dois
    expect(f.deltaSimples("oi")).toBe(true);
  });

  it("fim e erro só entregam uma vez (completed+d:, error+3:)", () => {
    const f = criarFiltroDuplicadosStream();
    expect(f.done()).toBe(true);
    expect(f.done()).toBe(false);
    const g = criarFiltroDuplicadosStream();
    expect(g.erro()).toBe(true);
    expect(g.erro()).toBe(false);
  });
});
