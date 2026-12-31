// Cancelamento ponta a ponta no frontend: o mesmo AbortSignal chega a
// pesquisa, fontes, agente (dossiê) e artefato; cancelar aborta o fetch em
// voo, não tenta provedor de reserva e não entrega resultado tardio.
import { afterEach, describe, expect, it, vi } from "vitest";
import { combinarSinais, dormirCancelavel, fetchComTimeout, lancarSeCancelado } from "./conexao.js";
import { web } from "./pesquisa.js";
import { github } from "./fontes-extra.js";
import { pesquisarProfundo } from "./agente.js";
import { montarArtefato } from "./artefatos.jsx";

/** fetch que só resolve/rejeita quando o sinal aborta (como o fetch real). */
function fetchQuePendura(chamadas) {
  return vi.fn((url, init = {}) => {
    chamadas.push(String(url));
    return new Promise((_, reject) => {
      const sinal = init.signal;
      if (sinal?.aborted) { reject(sinal.reason); return; }
      sinal?.addEventListener("abort", () => reject(sinal.reason), { once: true });
    });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("helpers de cancelamento (conexao)", () => {
  it("combinarSinais aborta quando qualquer sinal aborta", () => {
    const a = new AbortController();
    const b = new AbortController();
    const combinado = combinarSinais(a.signal, b.signal);
    expect(combinado.aborted).toBe(false);
    a.abort();
    expect(combinado.aborted).toBe(true);
  });

  it("dormirCancelavel acorda na hora ao cancelar", async () => {
    const ctl = new AbortController();
    const promessa = dormirCancelavel(60_000, ctl.signal);
    ctl.abort();
    await expect(promessa).rejects.toMatchObject({ name: "AbortError" });
  });

  it("lancarSeCancelado só lança se abortado", () => {
    const ctl = new AbortController();
    expect(() => lancarSeCancelado(ctl.signal)).not.toThrow();
    ctl.abort();
    expect(() => lancarSeCancelado(ctl.signal)).toThrow();
  });

  it("fetchComTimeout: cancelar durante o backoff não dispara outra tentativa", async () => {
    const ctl = new AbortController();
    let chamadas = 0;
    const fetchImpl = vi.fn(async () => {
      chamadas += 1;
      throw new TypeError("fetch failed");
    });
    const promessa = fetchComTimeout("https://exemplo.test/x", { signal: ctl.signal }, {
      fetchImpl,
      dormir: () => new Promise((r) => setTimeout(r, 60_000)),
      aleatorio: () => 0,
    });
    // espera a 1ª falha entrar no backoff e cancela
    await vi.waitFor(() => expect(chamadas).toBe(1));
    ctl.abort();
    await expect(promessa).rejects.toMatchObject({ name: "AbortError" });
    expect(chamadas).toBe(1);
  });
});

describe("pesquisa/fontes/agente/artefato com o mesmo sinal", () => {
  it("web: cancelar aborta a busca e não tenta Bing/Wikipedia de reserva", async () => {
    const chamadas = [];
    vi.stubGlobal("fetch", fetchQuePendura(chamadas));
    const ctl = new AbortController();
    const promessa = web("tema qualquer de teste cancelamento", { signal: ctl.signal });
    await vi.waitFor(() => expect(chamadas.length).toBeGreaterThan(0));
    ctl.abort();
    await expect(promessa).rejects.toMatchObject({ name: "AbortError" });
    expect(chamadas).toHaveLength(1); // só o DuckDuckGo; nenhuma reserva após cancelar
  });

  it("fontes-extra github: cancelar não cai para o leitor de reserva", async () => {
    const chamadas = [];
    vi.stubGlobal("fetch", fetchQuePendura(chamadas));
    const ctl = new AbortController();
    const promessa = github("agents cancelamento", 3, { signal: ctl.signal });
    await vi.waitFor(() => expect(chamadas.length).toBe(1));
    ctl.abort();
    await expect(promessa).rejects.toMatchObject({ name: "AbortError" });
    expect(chamadas).toHaveLength(1);
  });

  it("pesquisarProfundo: cancelar rejeita, sem dossiê tardio nem passo após cancelar", async () => {
    const chamadas = [];
    vi.stubGlobal("fetch", fetchQuePendura(chamadas));
    const ctl = new AbortController();
    const passos = [];
    const promessa = pesquisarProfundo("investigue o tema de teste do cancelamento", {
      signal: ctl.signal,
      aoPasso: (e) => passos.push(e.etapa),
    });
    await vi.waitFor(() => expect(chamadas.length).toBeGreaterThan(0));
    const passosAntes = passos.length;
    ctl.abort();
    await expect(promessa).rejects.toMatchObject({ name: "AbortError" });
    expect(passos.length).toBe(passosAntes);
    expect(passos).not.toContain("fim");
  });

  it("montarArtefato: cancelar rejeita em vez de entregar spec tardia", async () => {
    const chamadas = [];
    vi.stubGlobal("fetch", fetchQuePendura(chamadas));
    const ctl = new AbortController();
    const promessa = montarArtefato("repositórios github de agentes teste cancelamento", {
      signal: ctl.signal,
    });
    await vi.waitFor(() => expect(chamadas.length).toBeGreaterThan(0));
    ctl.abort();
    await expect(promessa).rejects.toMatchObject({ name: "AbortError" });
  });

  it("já cancelado: nem começa (nenhum fetch)", async () => {
    const chamadas = [];
    vi.stubGlobal("fetch", fetchQuePendura(chamadas));
    const ctl = new AbortController();
    ctl.abort();
    await expect(web("tema", { signal: ctl.signal })).rejects.toMatchObject({ name: "AbortError" });
    await expect(github("agents", 3, { signal: ctl.signal })).rejects.toMatchObject({ name: "AbortError" });
    await expect(montarArtefato("github agents", { signal: ctl.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(chamadas).toHaveLength(0);
  });
});
