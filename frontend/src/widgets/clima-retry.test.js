import { afterEach, describe, expect, it, vi } from "vitest";
import { carregarClima, limparCache } from "./clima-api.js";
import fx from "./__fixtures__/open-meteo-forecast.json";

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const erroHttp = (status) => ({ ok: false, status, json: async () => ({}) });

afterEach(() => { vi.unstubAllGlobals(); limparCache(); });

describe("clima: retry com erro honesto", () => {
  it("falha transitoria na previsao repete uma vez e entrega dado real", async () => {
    let previsoes = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("air-quality")) return okJson({ current: {} });
      previsoes += 1;
      return previsoes === 1 ? erroHttp(503) : okJson(fx);
    }));
    const r = await carregarClima({ lat: -23.55, lon: -46.63, forcar: true, pais: "US" });
    expect(previsoes).toBe(2);
    expect(r.ok).toBe(true);
  });

  it("falhando as duas tentativas, erro diz tentativas e causa (sem dado inventado)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) =>
      String(url).includes("air-quality") ? okJson({ current: {} }) : erroHttp(503)));
    const r = await carregarClima({ lat: -23.55, lon: -46.63, forcar: true, pais: "US" });
    expect(r.ok).toBe(false);
    expect(r.tentativas).toBe(2);
    expect(r.erro).toContain("2 tentativas");
    expect(r.erro).toContain("HTTP 503");
  });

  it("4xx nao repete", async () => {
    let previsoes = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("air-quality")) return okJson({ current: {} });
      previsoes += 1;
      return erroHttp(400);
    }));
    const r = await carregarClima({ lat: -23.55, lon: -46.63, forcar: true, pais: "US" });
    expect(previsoes).toBe(1);
    expect(r.ok).toBe(false);
    expect(r.erro).toContain("HTTP 400");
  });
});
