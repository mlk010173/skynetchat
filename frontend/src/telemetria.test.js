import { describe, expect, it, vi } from "vitest";
import {
  calcularJitter,
  criarColetorTelemetria,
  diagnosticarLocal,
  estimarPerda,
  medirDownload,
  medirPing,
  medirUpload,
  percentil,
  resumirAmostras,
} from "./telemetria.js";

const semEspera = async () => {};

describe("percentil / resumirAmostras / jitter / perda", () => {
  it("percentil interpola e trata vazio como null (não medido)", () => {
    expect(percentil([], 50)).toBeNull();
    expect(percentil(null, 95)).toBeNull();
    expect(percentil([10], 99)).toBe(10);
    expect(percentil([0, 100], 50)).toBe(50);
    expect(percentil([1, 2, 3, 4], 75)).toBeCloseTo(3.25);
    expect(percentil([5, Number.NaN, "x", 15], 50)).toBe(10);
  });

  it("resumo vazio é honesto; resumo cheio calcula tudo", () => {
    const vazio = resumirAmostras([]);
    expect(vazio.medido).toBe(false);
    expect(vazio.p95).toBeNull();
    expect(vazio.mensagem).toContain("Não medido");

    const r = resumirAmostras([100, 120, 110, 300]);
    expect(r.medido).toBe(true);
    expect(r.n).toBe(4);
    expect(r.min).toBe(100);
    expect(r.max).toBe(300);
    expect(r.media).toBeCloseTo(157.5);
    expect(r.p50).toBeCloseTo(115);
    expect(r.jitterMs).toBeCloseTo((20 + 10 + 190) / 3);
  });

  it("jitter e perda estimada", () => {
    expect(calcularJitter([100])).toBeNull();
    expect(calcularJitter([100, 130, 110])).toBe(25);
    expect(estimarPerda({ tentativas: 0 })).toBeNull();
    expect(estimarPerda({ tentativas: 10, falhas: 1, timeouts: 1 })).toBe(20);
    expect(estimarPerda({ tentativas: 2, falhas: 5 })).toBe(100);
  });
});

describe("medirPing", () => {
  it("mede latências reais (relógio injetado), com cache-bust", async () => {
    let t = 0;
    const urls = [];
    const fetchImpl = vi.fn(async (url) => {
      urls.push(url);
      t += 50;
      return { status: 200, body: { cancel: async () => {} } };
    });
    const r = await medirPing("https://exemplo.test/status", {
      tentativas: 3, intervaloMs: 0, fetchImpl, agora: () => t, dormir: semEspera,
    });
    expect(r.medido).toBe(true);
    expect(r.alvos[0].sucessos).toBe(3);
    expect(r.resumo.p50).toBe(50);
    expect(r.perdaPercentual).toBe(0);
    expect(urls[0]).toContain("_telemetria=");
  });

  it("falha de rede e timeout viram perda; HTTP 500 conta como resposta", async () => {
    let chamada = 0;
    const fetchImpl = vi.fn(async (url, init) => {
      chamada += 1;
      if (chamada === 1) throw new TypeError("fetch failed");
      if (chamada === 2) {
        return new Promise((_, reject) =>
          init.signal.addEventListener("abort", () => reject(new Error("abort"))));
      }
      return { status: 500, body: { cancel: async () => {} } };
    });
    const r = await medirPing([{ nome: "status", url: "https://exemplo.test/status" }], {
      tentativas: 3, intervaloMs: 0, timeoutMs: 10, fetchImpl, dormir: semEspera,
    });
    expect(r.alvos[0].falhas).toBe(1);
    expect(r.alvos[0].timeouts).toBe(1);
    expect(r.alvos[0].sucessos).toBe(1);
    expect(r.alvos[0].errosHttp).toBe(1);
    expect(r.statusHttp).toBe(500);
    expect(r.perdaPercentual).toBeCloseTo(200 / 3);
  });

  it("sem alvo é Não medido, não zero", async () => {
    const r = await medirPing([]);
    expect(r.medido).toBe(false);
    expect(r.mensagem).toContain("Não medido");
  });
});

describe("medirDownload / medirUpload", () => {
  it("download conta bytes do stream e calcula Mbps", async () => {
    let t = 0;
    const pedacos = [new Uint8Array(50_000), new Uint8Array(50_000)];
    const fetchImpl = vi.fn(async () => {
      t += 100; // até os headers
      let i = 0;
      return {
        status: 200,
        body: {
          getReader: () => ({
            read: async () => {
              t += 200;
              return i < pedacos.length
                ? { done: false, value: pedacos[i++] }
                : { done: true, value: undefined };
            },
            cancel: async () => {},
          }),
        },
      };
    });
    const r = await medirDownload("https://exemplo.test/fonte.woff2", {
      fetchImpl, agora: () => t,
    });
    expect(r.medido).toBe(true);
    expect(r.bytes).toBe(100_000);
    expect(r.duracaoMs).toBe(700);
    expect(r.mbps).toBeCloseTo((100_000 * 8) / 0.7 / 1e6);
    expect(fetchImpl.mock.calls[0][0]).toContain("_telemetria=");
  });

  it("download respeita o teto e HTTP de erro é Não medido", async () => {
    const fetchImpl = vi.fn(async () => ({
      status: 200,
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: new Uint8Array(60_000) }),
          cancel: async () => {},
        }),
      },
    }));
    let t = 0;
    const r = await medirDownload("https://exemplo.test/x", {
      fetchImpl, maxBytes: 100_000, agora: () => (t += 10),
    });
    expect(r.truncado).toBe(true);
    expect(r.bytes).toBeGreaterThanOrEqual(100_000);

    const erro = await medirDownload("https://exemplo.test/x", {
      fetchImpl: async () => ({ status: 404, body: { cancel: async () => {} } }),
    });
    expect(erro.medido).toBe(false);
    expect(erro.mensagem).toContain("Não medido");
    expect((await medirDownload("")).mensagem).toContain("Não medido");
  });

  it("upload faz POST status?acao=ping com payload e teto de 1 MB", async () => {
    let t = 0;
    const fetchImpl = vi.fn(async (url, init) => {
      t += 400;
      expect(url).toBe("https://exemplo.test/functions/v1/status?acao=ping");
      expect(init.method).toBe("POST");
      expect(init.body.byteLength).toBe(1024 * 1024); // pedido maior -> teto
      return { status: 200, body: { cancel: async () => {} } };
    });
    const r = await medirUpload("https://exemplo.test/functions/v1/status", {
      bytes: 10 * 1024 * 1024, fetchImpl, agora: () => t,
    });
    expect(r.medido).toBe(true);
    expect(r.mbps).toBeCloseTo((1024 * 1024 * 8) / 0.4 / 1e6);
    expect(r.mensagem).toContain("piso");

    const falha = await medirUpload("https://exemplo.test/status?acao=ping", {
      fetchImpl: async () => ({ status: 503, body: { cancel: async () => {} } }),
    });
    expect(falha.medido).toBe(false);
    expect(falha.statusHttp).toBe(503);
  });
});

describe("diagnosticarLocal", () => {
  it("offline vence qualquer outra evidência", () => {
    const d = diagnosticarLocal({ online: false, ping: { statusHttp: 500 } });
    expect(d.estado).toBe("offline");
    expect(d.confianca).toBe("alta");
  });

  it("HTTP 5xx é servidor; sem resposta nenhuma é inconclusivo", () => {
    expect(diagnosticarLocal({ online: true, ping: { statusHttp: 502 } }).estado).toBe("servidor");
    const semResposta = diagnosticarLocal({
      online: true,
      ping: { tentativas: 5, sucessos: 0, perdaPercentual: 100, alvos: [{ tentativas: 5, sucessos: 0 }] },
    });
    expect(semResposta.estado).toBe("inconclusivo");
  });

  it("rede lenta, cliente pesado, ok e sem medição", () => {
    expect(diagnosticarLocal({
      online: true,
      ping: { resumo: resumirAmostras([400, 500, 450]), perdaPercentual: 0 },
    }).estado).toBe("rede-lenta");

    expect(diagnosticarLocal({
      online: true,
      fps: { media: 12 },
      ping: { resumo: resumirAmostras([40, 50]), perdaPercentual: 0 },
    }).estado).toBe("cliente");

    expect(diagnosticarLocal({
      online: true,
      ping: { resumo: resumirAmostras([40, 50, 45]), perdaPercentual: 0 },
    }).estado).toBe("ok");

    const nada = diagnosticarLocal({});
    expect(nada.estado).toBe("inconclusivo");
    expect(nada.mensagem).toContain("Não medido");
  });
});

// ------------------------------------------------------------- coletor (mocks)

function ambienteFalso() {
  const listeners = new Map();
  const janela = {
    addEventListener: vi.fn((tipo, fn) => listeners.set(tipo, fn)),
    removeEventListener: vi.fn((tipo) => listeners.delete(tipo)),
    disparar: (tipo) => listeners.get(tipo)?.(),
    temListener: (tipo) => listeners.has(tipo),
  };
  const conexaoListeners = new Map();
  const navegador = {
    onLine: true,
    connection: {
      effectiveType: "4g", downlink: 10, rtt: 50, saveData: false, type: "wifi",
      addEventListener: vi.fn((t, fn) => conexaoListeners.set(t, fn)),
      removeEventListener: vi.fn((t) => conexaoListeners.delete(t)),
    },
  };
  const performanceImpl = {
    memory: { usedJSHeapSize: 50, totalJSHeapSize: 80, jsHeapSizeLimit: 100 },
    getEntriesByType: (tipo) => {
      if (tipo === "navigation") return [{ responseStart: 123 }];
      if (tipo === "paint") return [{ name: "first-contentful-paint", startTime: 456 }];
      return [];
    },
  };
  const observers = [];
  class ObserverFalso {
    static supportedEntryTypes = [
      "largest-contentful-paint", "layout-shift", "event", "paint", "longtask", "resource",
    ];
    constructor(cb) { this.cb = cb; this.desconectado = false; observers.push(this); }
    observe({ type }) { this.tipo = type; }
    disconnect() { this.desconectado = true; }
    emitir(entradas) { this.cb({ getEntries: () => entradas }); }
  }
  const dados = new Map();
  const storage = {
    getItem: (k) => dados.get(k) ?? null,
    setItem: (k, v) => dados.set(k, v),
    removeItem: (k) => dados.delete(k),
  };
  let rafCb = null;
  const raf = vi.fn((cb) => { rafCb = cb; return 42; });
  const cancelRaf = vi.fn(() => { rafCb = null; });
  const quadro = (t) => { const cb = rafCb; rafCb = null; cb?.(t); };
  return {
    janela, navegador, performanceImpl, ObserverFalso, observers,
    storage, dados, raf, cancelRaf, quadro,
  };
}

function coletorDe(amb, extras = {}) {
  return criarColetorTelemetria({
    janela: amb.janela,
    navegador: amb.navegador,
    performanceImpl: amb.performanceImpl,
    PerformanceObserverImpl: amb.ObserverFalso,
    storage: amb.storage,
    raf: amb.raf,
    cancelRaf: amb.cancelRaf,
    intervaloMs: 0,
    fpsJanelaMs: 1000,
    ...extras,
  });
}

describe("criarColetorTelemetria", () => {
  it("coleta vitals, long tasks, recursos lentos (sem query) e rede", () => {
    const amb = ambienteFalso();
    const updates = [];
    const coletor = coletorDe(amb, { onUpdate: (s) => updates.push(s) });
    coletor.iniciar();
    const porTipo = Object.fromEntries(amb.observers.map((o) => [o.tipo, o]));
    porTipo["largest-contentful-paint"].emitir([{ startTime: 1800 }]);
    porTipo["layout-shift"].emitir([
      { value: 0.05, startTime: 100, hadRecentInput: false },
      { value: 0.5, startTime: 200, hadRecentInput: true }, // ignorado
      { value: 0.03, startTime: 300, hadRecentInput: false },
    ]);
    porTipo.event.emitir([
      { interactionId: 7, duration: 240 },
      { interactionId: 0, duration: 900 }, // sem interação: ignorado
    ]);
    porTipo.longtask.emitir([{ duration: 120, startTime: 10 }, { duration: 80, startTime: 200 }]);
    porTipo.resource.emitir([
      { name: "https://cdn.exemplo.test/app.js?token=segredo", duration: 2500, initiatorType: "script", transferSize: 999 },
      { name: "https://cdn.exemplo.test/rapido.css", duration: 50, initiatorType: "link" },
    ]);

    const s = coletor.snapshot();
    expect(s.vitals).toMatchObject({ lcpMs: 1800, inpMs: 240, fcpMs: 456, ttfbMs: 123 });
    expect(s.vitals.cls).toBeCloseTo(0.08);
    expect(s.longTasks).toMatchObject({ quantidade: 2, totalMs: 200, maiorMs: 120 });
    expect(s.recursos.quantidade).toBe(2);
    expect(s.recursos.lentos).toHaveLength(1);
    expect(s.recursos.lentos[0].caminho).toBe("/app.js");
    expect(JSON.stringify(s)).not.toContain("segredo");
    expect(s.memoria.percentualDoLimite).toBe(50);
    expect(s.rede).toMatchObject({ online: true, effectiveType: "4g", downlinkMbps: 10 });
    expect(updates.length).toBeGreaterThan(0);
    coletor.parar();
  });

  it("FPS amostrado para sozinho ao fim da janela", () => {
    const amb = ambienteFalso();
    const coletor = coletorDe(amb);
    coletor.iniciar();
    // ~60 fps por 1 s
    for (let i = 0; i <= 60; i++) amb.quadro(i * (1000 / 60));
    const s = coletor.snapshot();
    expect(s.fps.medido).toBe(true);
    expect(s.fps.media).toBeGreaterThan(55);
    expect(s.fps.media).toBeLessThan(65);
    expect(s.fps.amostrando).toBe(false);
    coletor.parar();
  });

  it("online/offline conta quedas, reconexões e tempo offline", () => {
    const amb = ambienteFalso();
    const coletor = coletorDe(amb);
    coletor.iniciar();
    amb.navegador.onLine = false;
    amb.janela.disparar("offline");
    expect(coletor.snapshot().rede.quedas).toBe(1);
    expect(coletor.snapshot().diagnostico.estado).toBe("offline");
    amb.navegador.onLine = true;
    amb.janela.disparar("online");
    const s = coletor.snapshot();
    expect(s.rede.reconexoes).toBe(1);
    expect(s.rede.tempoOfflineMs).toBeGreaterThanOrEqual(0);
    coletor.parar();
  });

  it("registrarLatencia alimenta resumo, jitter e perda estimada", () => {
    const amb = ambienteFalso();
    const coletor = coletorDe(amb);
    coletor.registrarLatencia(100);
    coletor.registrarLatencia(140, "status");
    coletor.registrarLatencia(null); // falha
    const s = coletor.registrarLatencia({ ms: 120, ok: true });
    expect(s.latencia.tentativas).toBe(4);
    expect(s.latencia.sucessos).toBe(3);
    expect(s.latencia.perdaPercentual).toBe(25);
    expect(s.latencia.jitterMs).toBe(30);
    expect(s.latencia.resumo.p50).toBe(120);
  });

  it("parar() limpa observers/listeners/rAF e grava histórico com teto e expiração", () => {
    // enforcement de consentimento (frente A): histórico só grava com
    // aceite "analíticos" válido (v2) no localStorage global
    const aceite = JSON.stringify({ versao: 2, categorias: { essenciais: true, preferencias: true, analiticos: true, marketing: false }, decididoEm: new Date().toISOString(), expiraEm: new Date(Date.now() + 864e5).toISOString(), registro: [] });
    globalThis.localStorage = { getItem: (k) => (k === "skynet.consentimento.v1" ? aceite : null), setItem() {}, removeItem() {} };
    const amb = ambienteFalso();
    // histórico prévio: 1 expirado + 2 válidos
    const agora = Date.now();
    amb.dados.set("skynet-telemetria-v1", JSON.stringify([
      { t: agora - 30 * 24 * 3600 * 1000, lcpMs: 1 },
      { t: agora - 1000, lcpMs: 2000 },
      { t: agora - 500, lcpMs: 2200 },
    ]));
    const coletor = coletorDe(amb, { historico: { habilitado: true, maxRegistros: 3 } });
    expect(coletor.snapshot().historico.total).toBe(2); // expirado podado na carga
    coletor.iniciar();
    coletor.registrarLatencia(90);
    const s = coletor.parar();
    expect(amb.observers.every((o) => o.desconectado)).toBe(true);
    expect(amb.janela.temListener("offline")).toBe(false);
    expect(amb.janela.temListener("online")).toBe(false);
    expect(amb.cancelRaf).toHaveBeenCalled();
    expect(s.historico.total).toBe(3);
    const gravado = JSON.parse(amb.dados.get("skynet-telemetria-v1"));
    expect(gravado).toHaveLength(3);
    expect(gravado[2].pingP50Ms).toBe(90);
    expect(s.historico.resumo.lcpMs.medido).toBe(true);
    // parar de novo é idempotente
    expect(coletor.parar().iniciado).toBe(false);
  });

  it("sem APIs do navegador: tudo Não medido, nada inventado", () => {
    const coletor = criarColetorTelemetria({
      janela: {},
      navegador: {},
      performanceImpl: {},
      PerformanceObserverImpl: null,
      storage: null,
      raf: null,
      intervaloMs: 0,
    });
    const s = coletor.iniciar();
    expect(s.vitals.lcpMs).toBeNull();
    expect(s.memoria).toBeNull();
    expect(s.memoriaMensagem).toContain("Não medido");
    expect(s.rede.effectiveType).toBeNull();
    expect(s.fps.medido).toBe(false);
    expect(s.naoMedidos.length).toBeGreaterThan(3);
    expect(s.diagnostico.estado).toBe("inconclusivo");
    coletor.parar();
  });
});
