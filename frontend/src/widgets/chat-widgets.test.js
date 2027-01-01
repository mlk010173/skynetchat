import { describe, expect, it, vi } from "vitest";
import {
  agoraDoServidor, buscarClimaCidade, buscarTaxa, converterValor,
  formatarMoeda, formatarRelogio, normalizarConversor, normalizarRelogio, resumoClimaTexto,
} from "./chat-widgets.js";

describe("conversor no chat", () => {
  it("normaliza o quadro do backend e recalcula o resultado da taxa", () => {
    const c = normalizarConversor({ de: "usd", para: "BRL", valor: 100, taxa: 5.4321, resultado: 999 });
    expect(c).toMatchObject({ de: "USD", para: "BRL", valor: 100, taxa: 5.4321, resultado: 543.21 });
    expect(converterValor(50, 6)).toBe(300);
    expect(formatarMoeda(543.21, "BRL")).toBe("543,21 BRL");
  });

  it("quadro inválido não vira cartão com número inventado", () => {
    expect(normalizarConversor({ de: "USD", para: "BRL", taxa: 0 })).toBeNull();
    expect(normalizarConversor({ de: "USD", para: "USD", taxa: 1 })).toBeNull();
    expect(normalizarConversor(null)).toBeNull();
  });

  it("buscarTaxa usa a fonte real sem chave e devolve a taxa dela", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ rates: { BRL: 5.5 }, time_last_update_utc: "Thu, 31 Dec 2026 00:00:01 +0000" }),
    }));
    const r = await buscarTaxa("USD", "BRL", fetchImpl);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://open.er-api.com/v6/latest/USD");
    expect(r).toMatchObject({ de: "USD", para: "BRL", taxa: 5.5, fonte: "open.er-api.com" });
  });

  it("buscarTaxa falha com erro honesto (rede e taxa ausente)", async () => {
    await expect(buscarTaxa("USD", "BRL", async () => { throw new Error("offline"); }))
      .rejects.toThrow(/não consegui consultar a cotação/);
    await expect(buscarTaxa("USD", "XXX", async () => ({ ok: true, json: async () => ({ rates: {} }) })))
      .rejects.toThrow(/não devolveu a taxa USD\/XXX/);
  });
});

describe("relógio no chat", () => {
  it("anda a partir do instante do servidor, não do relógio local", () => {
    const relogio = normalizarRelogio({ timestamp: 1798750445000, fuso: "America/Sao_Paulo" });
    expect(relogio.timestamp).toBe(1798750445000);
    // aparelho 10 min adiantado: o widget segue o servidor + tempo decorrido
    expect(agoraDoServidor(relogio, 1_000_000, 1_005_000)).toBe(1798750445000 + 5000);
    expect(formatarRelogio(1798750445000).hora).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it("quadro sem instante válido é recusado", () => {
    expect(normalizarRelogio({ isoUtc: "não é data" })).toBeNull();
    expect(normalizarRelogio(null)).toBeNull();
    expect(normalizarRelogio({ isoUtc: "2026-12-31T20:54:05.000Z" }).timestamp)
      .toBe(Date.parse("2026-12-31T20:54:05.000Z"));
  });
});

describe("clima no chat (atualizar)", () => {
  const geo = { results: [{ name: "São Paulo", country_code: "BR", latitude: -23.55, longitude: -46.63 }] };
  const previsao = {
    current: {
      time: "2026-12-31T17:00", temperature_2m: 29.4, apparent_temperature: 31.2,
      relative_humidity_2m: 55, weather_code: 1, wind_speed_10m: 12.3,
    },
    hourly: {
      time: ["2026-12-31T17:00", "2026-12-31T18:00"],
      temperature_2m: [29.4, 28.1], precipitation_probability: [10, 20], wind_speed_10m: [12, 10],
    },
    daily: {
      time: ["2026-12-31"], temperature_2m_min: [21.2], temperature_2m_max: [32.4],
      precipitation_probability_max: [40], sunrise: ["2026-12-31T05:20"], sunset: ["2026-12-31T18:55"],
    },
  };

  it("monta o formato do ClimaCard a partir do Open-Meteo", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => geo })
      .mockResolvedValueOnce({ ok: true, json: async () => previsao });
    const dados = await buscarClimaCidade("São Paulo", fetchImpl);
    expect(dados.cidade).toBe("São Paulo");
    expect(dados.agora).toMatchObject({ temp: 29, sensacao: 31, umidade: 55, vento: 12, descricao: "quase limpo" });
    expect(dados.hoje).toMatchObject({ min: 21, max: 32, nascer: "05:20", por: "18:55" });
    expect(dados.horas).toHaveLength(2);
    expect(dados.fonte).toBe("Open-Meteo");
  });

  it("cidade não encontrada e rede fora viram erro honesto", async () => {
    await expect(buscarClimaCidade("Xyzabc", async () => ({ ok: true, json: async () => ({ results: [] }) })))
      .rejects.toThrow(/não encontrei a cidade/);
    await expect(buscarClimaCidade("São Paulo", async () => { throw new Error("offline"); }))
      .rejects.toThrow(/não consegui consultar o clima/);
  });
});

describe("resumo copiável do clima", () => {
  it("só campos reais presentes; sem cidade/temp = null", () => {
    const r = resumoClimaTexto({
      cidade: "São Paulo", fonte: "Open-Meteo",
      agora: { temp: 29.4, descricao: "céu limpo", sensacao: 31, umidade: 55, vento: 12 },
      hoje: { min: 21, max: 33 },
    });
    expect(r).toContain("Clima em São Paulo: 29°C (céu limpo)");
    expect(r).toContain("umidade 55%");
    expect(r).toContain("hoje mín 21° / máx 33°");
    expect(resumoClimaTexto({ cidade: "São Paulo", agora: {} })).toBeNull();
    expect(resumoClimaTexto(null)).toBeNull();
    expect(resumoClimaTexto({ cidade: "X", agora: { temp: 20 } })).toBe("Clima em X: 20°C · fonte Open-Meteo");
  });
});
