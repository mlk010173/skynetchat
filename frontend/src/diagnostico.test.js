import { describe, expect, it } from "vitest";
import {
  NAO_MEDIDO, adicionarAoHistorico, cartoesPerformance, classificar,
  derivarAlertas, estadoGeral, formatarValor, pontosSparkline, resumirHistorico,
} from "./diagnostico.js";

describe("classificar (limiares Web Vitals)", () => {
  it("fronteiras LCP/INP/CLS/FCP/TTFB", () => {
    expect(classificar("lcpMs", 2500)).toBe("bom");
    expect(classificar("lcpMs", 2501)).toBe("melhorar");
    expect(classificar("lcpMs", 4001)).toBe("ruim");
    expect(classificar("inpMs", 200)).toBe("bom");
    expect(classificar("cls", 0.25)).toBe("melhorar");
    expect(classificar("fcpMs", 3001)).toBe("ruim");
    expect(classificar("ttfbMs", 800)).toBe("bom");
  });
  it("FPS é maior-melhor; ausente/inválido nunca vira bom", () => {
    expect(classificar("fps", 60)).toBe("bom");
    expect(classificar("fps", 10)).toBe("ruim");
    for (const v of [null, undefined, NaN, -1, "120"]) expect(classificar("lcpMs", v)).toBe("nao-medido");
  });
});

describe("honestidade: Não medido", () => {
  it("snapshot vazio: tudo Não medido, geral sem-dados (nunca ok)", () => {
    const cartoes = cartoesPerformance({});
    expect(cartoes.every((c) => c.texto === NAO_MEDIDO)).toBe(true);
    expect(estadoGeral(cartoes)).toBe("sem-dados");
    expect(formatarValor("lcpMs", null)).toBe(NAO_MEDIDO);
  });
  it("aceita snapshot do coletor (vitals/fps.media/memoria) sem inventar o resto", () => {
    const cartoes = cartoesPerformance({ vitals: { lcpMs: 1800, cls: 0.05 }, fps: { media: 58 }, memoria: { usadaMb: 42.26 } });
    const por = Object.fromEntries(cartoes.map((c) => [c.chave, c]));
    expect(por.lcpMs).toMatchObject({ texto: "1800 ms", estado: "bom" });
    expect(por.inpMs.texto).toBe(NAO_MEDIDO);
    expect(por.memoriaMb.texto).toBe("42.3 MB");
    expect(estadoGeral(cartoes)).toBe("bom");
  });
  it("alerta só com evidência: ruim/offline/falha + lista do não medido", () => {
    const alertas = derivarAlertas({ vitals: { lcpMs: 5200 }, online: false },
      [{ id: "render", nome: "Render", estado: "falha", detalhe: "HTTP 503" }]);
    expect(alertas.filter((a) => a.nivel === "critico")).toHaveLength(3);
    expect(alertas.at(-1).texto).toContain("INP");
    expect(derivarAlertas({ vitals: { lcpMs: 1000, inpMs: 100, cls: 0, fcpMs: 900, ttfbMs: 300 }, latenciaMs: 200, fps: 60, memoriaMb: 10, online: true }, [])).toEqual([]);
  });
});

describe("histórico real", () => {
  it("p50/p95 só de amostras finitas; vazio = nulls", () => {
    expect(resumirHistorico([])).toEqual({ n: 0, min: null, p50: null, p95: null, max: null });
    const r = resumirHistorico([{ latenciaMs: 100 }, { latenciaMs: null }, { latenciaMs: 300 }, { latenciaMs: 200 }]);
    expect(r).toMatchObject({ n: 3, min: 100, p50: 200, max: 300 });
  });
  it("ring buffer com teto e rejeição sem timestamp; sparkline exige >=2 reais", () => {
    let h = [];
    for (let i = 0; i < 5; i++) h = adicionarAoHistorico(h, { em: i, latenciaMs: i * 10 }, 3);
    expect(h.map((a) => a.em)).toEqual([2, 3, 4]);
    expect(adicionarAoHistorico(h, { latenciaMs: 1 })).toBe(h);
    expect(pontosSparkline([{ latenciaMs: 10 }])).toBeNull();
    expect(pontosSparkline([{ latenciaMs: 10 }, { latenciaMs: 20 }])).toContain(",");
  });
});

describe("estado geral honesto", () => {
  it("só memória (info) medida não vira bom", () => {
    const cartoes = cartoesPerformance({ memoriaMb: 42 });
    expect(cartoes.find((c) => c.chave === "memoriaMb").estado).toBe("info");
    expect(estadoGeral(cartoes)).toBe("sem-dados");
  });
});
