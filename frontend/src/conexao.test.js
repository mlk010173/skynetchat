import { beforeEach, describe, expect, it, vi } from "vitest";
import { cacheSWR, erroDeChamadaApi, esperaBackoff, fetchComTimeout, funcaoAceitaExecucaoId, imagemDeResposta, lerChunkComOciosidade, limparCacheSWR } from "./conexao.js";

const semEspera = async () => {};
const resposta = (status, corpo = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: () => null },
  body: { cancel: async () => {} },
  json: async () => corpo,
});

describe("fetchComTimeout", () => {
  it("repete GET em erro de rede com backoff e devolve a resposta boa", async () => {
    let chamadas = 0;
    const fetchImpl = vi.fn(async () => {
      chamadas += 1;
      if (chamadas < 3) throw new TypeError("fetch failed");
      return resposta(200, { ok: true });
    });
    const res = await fetchComTimeout("https://exemplo.test/tools", {}, { fetchImpl, dormir: semEspera, aleatorio: () => 0 });
    expect(res.status).toBe(200);
    expect(chamadas).toBe(3);
  });

  it("repete GET em 503, mas não em 404", async () => {
    let chamadas = 0;
    const fetchImpl = vi.fn(async () => (++chamadas === 1 ? resposta(503) : resposta(200)));
    const res = await fetchComTimeout("https://exemplo.test/a", {}, { fetchImpl, dormir: semEspera, aleatorio: () => 0 });
    expect(res.status).toBe(200);
    expect(chamadas).toBe(2);

    const fetch404 = vi.fn(async () => resposta(404));
    const res404 = await fetchComTimeout("https://exemplo.test/b", {}, { fetchImpl: fetch404, dormir: semEspera });
    expect(res404.status).toBe(404);
    expect(fetch404).toHaveBeenCalledTimes(1);
  });

  it("POST sem retry explícito não repete (não duplica escrita)", async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError("fetch failed"); });
    await expect(
      fetchComTimeout("https://exemplo.test/auth", { method: "POST" }, { fetchImpl, dormir: semEspera }),
    ).rejects.toThrow("fetch failed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("POST com retry explícito repete (busca sem efeito colateral)", async () => {
    let chamadas = 0;
    const fetchImpl = vi.fn(async () => (++chamadas === 1 ? resposta(502) : resposta(200)));
    const res = await fetchComTimeout("https://exemplo.test/midia", { method: "POST" }, { fetchImpl, dormir: semEspera, retry: true, aleatorio: () => 0 });
    expect(res.status).toBe(200);
    expect(chamadas).toBe(2);
  });

  it("timeout vira TimeoutError e abort externo não repete", async () => {
    const pendurado = vi.fn((url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }));
    await expect(
      fetchComTimeout("https://exemplo.test/lento", {}, { fetchImpl: pendurado, timeoutMs: 10, retries: 0 }),
    ).rejects.toMatchObject({ name: "TimeoutError" });

    const ctl = new AbortController();
    ctl.abort();
    const fetchImpl = vi.fn(async () => resposta(200));
    await expect(
      fetchComTimeout("https://exemplo.test/x", { signal: ctl.signal }, { fetchImpl, dormir: semEspera }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("lerChunkComOciosidade", () => {
  it("devolve o chunk quando chega a tempo", async () => {
    const reader = { read: async () => ({ done: false, value: new Uint8Array([1]) }), cancel: vi.fn() };
    const quadro = await lerChunkComOciosidade(reader, 1000, null);
    expect(quadro.done).toBe(false);
  });

  it("expira, cancela e avisa quando o stream fica mudo", async () => {
    const aoExpirar = vi.fn();
    const reader = { read: () => new Promise(() => {}), cancel: vi.fn() };
    await expect(lerChunkComOciosidade(reader, 10, aoExpirar)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(aoExpirar).toHaveBeenCalledTimes(1);
    expect(reader.cancel).toHaveBeenCalledTimes(1);
  });
});

describe("cacheSWR", () => {
  beforeEach(() => {
    limparCacheSWR();
    const dados = new Map();
    globalThis.localStorage = {
      getItem: (k) => dados.get(k) ?? null,
      setItem: (k, v) => dados.set(k, v),
      removeItem: (k) => dados.delete(k),
    };
  });

  it("sem cache espera a rede e guarda; com cache fresco não vai à rede", async () => {
    const buscar = vi.fn(async () => ({ ok: true, ferramentas: [{ nome: "clima" }] }));
    const primeiro = await cacheSWR("tools", buscar, { ttlMs: 60000 });
    expect(primeiro.ferramentas).toHaveLength(1);
    const segundo = await cacheSWR("tools", buscar, { ttlMs: 60000 });
    expect(segundo).toEqual(primeiro);
    expect(buscar).toHaveBeenCalledTimes(1);
  });

  it("cache vencido volta na hora e revalida em segundo plano", async () => {
    await cacheSWR("models", async () => ({ ok: true, models: ["velho"] }), { ttlMs: 0 });
    const aoAtualizar = vi.fn();
    const buscarNovo = vi.fn(async () => ({ ok: true, models: ["novo"] }));
    const imediato = await cacheSWR("models", buscarNovo, { ttlMs: 0, aoAtualizar });
    expect(imediato.models).toEqual(["velho"]); // não bloqueou na rede
    await vi.waitFor(() => expect(aoAtualizar).toHaveBeenCalledWith({ ok: true, models: ["novo"] }));
  });

  it("resposta inválida não sobrescreve cache bom", async () => {
    await cacheSWR("tools2", async () => ({ ok: true, ferramentas: [1] }), { ttlMs: 0 });
    const aoAtualizar = vi.fn();
    const imediato = await cacheSWR("tools2", async () => ({ ok: false, erro: "dormindo" }), { ttlMs: 0, aoAtualizar });
    expect(imediato.ferramentas).toEqual([1]);
    await new Promise((r) => setTimeout(r, 20));
    expect(aoAtualizar).not.toHaveBeenCalled();
  });
});

describe("imagemDeResposta", () => {
  it("aceita data_url no topo (função imagem) e dentro de resultado (ponte/Render)", () => {
    expect(imagemDeResposta({ ok: true, data_url: "data:image/png;base64,AAA" })).toBe("data:image/png;base64,AAA");
    expect(imagemDeResposta({ ok: true, resultado: { data_url: "data:image/png;base64,BBB" } })).toBe("data:image/png;base64,BBB");
    expect(imagemDeResposta({ ok: true, resultado: { url: "https://exemplo.test/i.png" } })).toBe("https://exemplo.test/i.png");
    expect(imagemDeResposta({ ok: true, url: "https://exemplo.test/j.png" })).toBe("https://exemplo.test/j.png");
    expect(imagemDeResposta({ ok: false, erro: "falhou" })).toBe("");
    expect(imagemDeResposta(null)).toBe("");
  });
});

describe("esperaBackoff (reconexão do stream)", () => {
  it("dobra a cada tentativa, com teto e jitter", () => {
    const semJitter = { baseMs: 1200, aleatorio: () => 0 };
    expect(esperaBackoff(0, semJitter)).toBe(1200);
    expect(esperaBackoff(1, semJitter)).toBe(2400);
    expect(esperaBackoff(2, semJitter)).toBe(4800);
    expect(esperaBackoff(10, semJitter)).toBe(8000); // teto
    expect(esperaBackoff(0, { baseMs: 1200, aleatorio: () => 1 })).toBe(1450);
  });
});

describe("x-execucao-id x CORS (bug do cartão Autorizar)", () => {
  it("só manda correlação onde o preflight libera o header", () => {
    // liberam (conferido ao vivo): chat/conversations/memorias
    expect(funcaoAceitaExecucaoId("conversations")).toBe(true);
    expect(funcaoAceitaExecucaoId("memorias")).toBe(true);
    // NÃO liberavam no deploy: mandar barrava a chamada no navegador
    expect(funcaoAceitaExecucaoId("permissoes?action=decidir")).toBe(false);
    expect(funcaoAceitaExecucaoId("imagem")).toBe(false);
    expect(funcaoAceitaExecucaoId("models")).toBe(false);
    expect(funcaoAceitaExecucaoId("agent")).toBe(false);
    expect(funcaoAceitaExecucaoId("")).toBe(false);
    expect(funcaoAceitaExecucaoId(null)).toBe(false);
  });

  it("erro honesto: rede, timeout e HTTP são mensagens/códigos distintos", () => {
    const rede = erroDeChamadaApi("permissoes?action=decidir");
    expect(rede.codigo).toBe("sem_conexao");
    expect(rede.error).toContain("permissoes");
    expect(rede.error).not.toBe("Sem conexão com o servidor. Tente de novo.");
    const timeout = erroDeChamadaApi("imagem", { timeout: true });
    expect(timeout.codigo).toBe("timeout");
    expect(timeout.error).toContain("demorou demais");
    const http = erroDeChamadaApi("permissoes?action=decidir", { status: 401, detalhe: "Entre na sua conta" });
    expect(http).toMatchObject({ codigo: "http", status: 401 });
    expect(http.error).toContain("HTTP 401");
    expect(erroDeChamadaApi("imagem", { status: 503 }).error).toContain("HTTP 503");
  });
});
