import { describe, expect, it, vi } from "vitest";
import {
  criarCacheSWR,
  criarOrcamentoProbes,
  criarOtimizadorTelemetria,
  criarPollingAdaptativo,
  decidirOtimizacao,
  ErroOrcamentoProbes,
} from "./telemetria-otimizacao.js";

// Relógio + timers manuais: nada de fake timers globais, tudo injetado.
function relogioManual(inicio = 0) {
  let agoraMs = inicio;
  let proximoId = 1;
  const timers = new Map(); // id -> { fn, ms }
  return {
    agora: () => agoraMs,
    avancar(ms) { agoraMs += ms; },
    agendar(fn, ms) { const id = proximoId++; timers.set(id, { fn, ms }); return id; },
    cancelar(id) { timers.delete(id); },
    /** Dispara o timer pendente mais antigo (se houver) e devolve o delay dele. */
    dispararProximo() {
      const primeiro = timers.entries().next().value;
      if (!primeiro) return null;
      const [id, t] = primeiro;
      timers.delete(id);
      agoraMs += t.ms;
      t.fn();
      return t.ms;
    },
    get delaysPendentes() { return [...timers.values()].map((t) => t.ms); },
    get timersAtivos() { return timers.size; },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

describe("cache SWR (TTL + stale-while-revalidate + single-flight)", () => {
  it("fresco não busca; stale devolve já e revalida em segundo plano; expirado aguarda", async () => {
    const relogio = relogioManual();
    const cache = criarCacheSWR({ ttlMs: 1000, swrMs: 2000, agora: relogio.agora });
    let buscas = 0;
    const buscador = async () => `v${++buscas}`;

    expect(await cache.obter("k", buscador)).toMatchObject({ valor: "v1", origem: "rede" });
    relogio.avancar(500);
    expect(await cache.obter("k", buscador)).toMatchObject({ valor: "v1", origem: "cache-fresco", idadeMs: 500 });
    expect(buscas).toBe(1);

    relogio.avancar(600); // idade 1100: stale dentro da janela SWR
    const stale = await cache.obter("k", buscador);
    expect(stale).toMatchObject({ valor: "v1", origem: "cache-stale" });
    await stale.revalidando;
    expect(buscas).toBe(2);
    expect(cache.espiar("k")).toMatchObject({ valor: "v2", fresco: true });

    relogio.avancar(3001); // além de ttl+swr: aguarda a rede
    expect(await cache.obter("k", buscador)).toMatchObject({ valor: "v3", origem: "rede" });
    expect(cache.estatisticas()).toMatchObject({ acertosFrescos: 1, acertosStale: 1, buscas: 3, erros: 0 });
  });

  it("single-flight: chamadas concorrentes da mesma chave = 1 busca (dedup)", async () => {
    const cache = criarCacheSWR({ ttlMs: 1000 });
    let liberar;
    const buscador = vi.fn(() => new Promise((r) => { liberar = () => r("ok"); }));
    const p1 = cache.obter("k", buscador);
    const p2 = cache.obter("k", buscador);
    const p3 = cache.obter("outra", async () => "outra");
    liberar();
    expect((await p1).valor).toBe("ok");
    expect((await p2).valor).toBe("ok");
    expect((await p3).valor).toBe("outra");
    expect(buscador).toHaveBeenCalledTimes(1);
    expect(cache.estatisticas()).toMatchObject({ buscas: 2, dedups: 1, emVoo: 0 });
  });

  it("erro na revalidação mantém stale; erro sem entrada lança; stale-em-erro configurável", async () => {
    const relogio = relogioManual();
    const cache = criarCacheSWR({ ttlMs: 100, swrMs: 100, agora: relogio.agora });
    await cache.obter("k", async () => "bom");
    relogio.avancar(150); // stale
    const stale = await cache.obter("k", async () => { throw new Error("rede caiu"); });
    expect(stale.valor).toBe("bom");
    expect(await stale.revalidando).toMatchObject({ ok: false });
    expect(cache.espiar("k").valor).toBe("bom"); // não perdeu o valor
    expect(cache.estatisticas()).toMatchObject({ erros: 1, ultimoErro: "rede caiu" });

    relogio.avancar(1000); // expirado de vez, busca falha -> serve stale com erro
    const comErro = await cache.obter("k", async () => { throw new Error("ainda fora"); });
    expect(comErro).toMatchObject({ valor: "bom", origem: "cache-stale-erro" });
    expect(comErro.erro.message).toBe("ainda fora");

    await expect(cache.obter("sem-entrada", async () => { throw new Error("x"); })).rejects.toThrow("x");

    const rigido = criarCacheSWR({ ttlMs: 0, swrMs: 0, servirStaleEmErro: false, agora: relogio.agora });
    rigido.definir("k", "velho");
    relogio.avancar(10);
    await expect(rigido.obter("k", async () => { throw new Error("y"); })).rejects.toThrow("y");
  });

  it("LRU despeja a menos recente; invalidar prefixo e descartar impedem ressurreição", async () => {
    const cache = criarCacheSWR({ ttlMs: 60_000, maxEntradas: 2 });
    cache.definir("a", 1); cache.definir("b", 2);
    await cache.obter("a", async () => 99); // toca "a": "b" vira a menos recente
    cache.definir("c", 3);
    expect(cache.espiar("b")).toBeNull();
    expect(cache.espiar("a").valor).toBe(1);
    expect(cache.estatisticas().despejos).toBe(1);

    cache.definir("probe:ping", 1); cache.definir("probe:dl", 2);
    expect(cache.invalidarPrefixo("probe:")).toBe(2);

    // busca em voo + descartar: resultado chega a quem esperava, mas não grava
    let liberar;
    const pendente = cache.obter("voo", () => new Promise((r) => { liberar = () => r("tarde"); }));
    cache.descartar();
    liberar();
    expect((await pendente).valor).toBe("tarde");
    expect(cache.espiar("voo")).toBeNull();
    await expect(cache.obter("voo", async () => 1)).rejects.toThrow("descartado");
  });
});

describe("polling adaptativo (backoff/jitter/visibilidade)", () => {
  function montar(opcoes = {}) {
    const relogio = relogioManual();
    const polling = criarPollingAdaptativo({
      intervaloBaseMs: 1000, intervaloMinMs: 100, intervaloMaxMs: 10_000,
      jitterFracao: 0, agendar: relogio.agendar, cancelar: relogio.cancelar,
      agora: relogio.agora, documento: null, ...opcoes,
    });
    return { relogio, polling };
  }

  it("sucesso agenda no intervalo base, sem sobreposição; parar limpa o timer", async () => {
    let chamadas = 0;
    const { relogio, polling } = montar({ tarefa: async () => { chamadas += 1; } });
    polling.iniciar();
    await tick();
    expect(chamadas).toBe(1);
    expect(relogio.delaysPendentes).toEqual([1000]);
    relogio.dispararProximo();
    await tick();
    expect(chamadas).toBe(2);
    expect(polling.estado()).toMatchObject({ execucoes: 2, sucessos: 2, falhasConsecutivas: 0 });
    polling.parar();
    expect(relogio.timersAtivos).toBe(0);
    expect(polling.estado().rodando).toBe(false);
  });

  it("erro aplica backoff exponencial com teto e jitter determinístico; sucesso reseta", async () => {
    let falhar = true;
    const { relogio, polling } = montar({
      aleatorio: () => 1, jitterFracao: 0.5, // jitter máximo: x1.5
      tarefa: async () => { if (falhar) throw new Error("fora"); },
    });
    polling.iniciar(); await tick();
    expect(relogio.delaysPendentes).toEqual([3000]); // 1000*2^1 * 1.5
    relogio.dispararProximo(); await tick();
    expect(relogio.delaysPendentes).toEqual([6000]); // 1000*2^2 * 1.5
    relogio.dispararProximo(); await tick();
    expect(relogio.delaysPendentes).toEqual([10_000]); // teto intervaloMaxMs
    expect(polling.estado()).toMatchObject({ falhas: 3, falhasConsecutivas: 3, ultimoErro: "fora" });

    falhar = false;
    relogio.dispararProximo(); await tick();
    expect(relogio.delaysPendentes).toEqual([1000]); // voltou à base
    expect(polling.estado().falhasConsecutivas).toBe(0);
    polling.descartar();
  });

  it("intervalo sugerido pela tarefa e latência espaçam o próximo ciclo (com clamp)", async () => {
    const { relogio, polling } = montar({ tarefa: async () => ({ intervaloSugeridoMs: 999_999 }) });
    polling.iniciar(); await tick();
    expect(relogio.delaysPendentes).toEqual([10_000]); // clamp no máximo
    polling.parar();

    const lento = montar({
      tarefa: async () => { lento.relogio.avancar(2500); }, // tarefa demorou 2,5s
    });
    lento.polling.iniciar(); await tick();
    expect(lento.relogio.delaysPendentes).toEqual([2500]); // max(base, duração)
    lento.polling.parar();
  });

  it("aba oculta pausa; ao voltar após >= intervalo executa já; listener removido no parar", async () => {
    const ouvintes = new Set();
    const documento = {
      visibilityState: "visible",
      addEventListener: (ev, fn) => ouvintes.add(fn),
      removeEventListener: (ev, fn) => ouvintes.delete(fn),
    };
    let chamadas = 0;
    const { relogio, polling } = montar({ documento, tarefa: async () => { chamadas += 1; } });
    polling.iniciar(); await tick();
    expect(chamadas).toBe(1);
    expect(ouvintes.size).toBe(1);

    documento.visibilityState = "hidden";
    ouvintes.forEach((fn) => fn());
    expect(relogio.timersAtivos).toBe(0); // não roda oculta
    relogio.avancar(5000); // ficou oculta bem mais que o intervalo
    documento.visibilityState = "visible";
    ouvintes.forEach((fn) => fn());
    await tick();
    expect(chamadas).toBe(2); // executou ao voltar

    polling.parar();
    expect(ouvintes.size).toBe(0);
  });

  it("executarAgora deduplica com a rodada em curso e parar aborta o signal", async () => {
    let liberar; let signalVisto;
    const { polling } = montar({
      tarefa: ({ signal }) => { signalVisto = signal; return new Promise((r) => { liberar = r; }); },
    });
    polling.iniciar();
    const p1 = polling.executarAgora();
    const p2 = polling.executarAgora();
    expect(p1).toBe(p2);
    polling.parar();
    expect(signalVisto.aborted).toBe(true);
    liberar();
    await p1;
    expect(polling.estado().execucoes).toBe(1);
  });
});

describe("orçamento de probes (janela/concorrência/bytes)", () => {
  it("teto por janela deslizante libera quando a janela anda", () => {
    const relogio = relogioManual();
    const orc = criarOrcamentoProbes({ maxPorJanela: 3, janelaMs: 10_000, maxConcorrentes: 10, agora: relogio.agora });
    for (let i = 0; i < 3; i++) orc.tentarReservar().liberar();
    const negada = orc.tentarReservar();
    expect(negada).toMatchObject({ permitido: false, motivo: "janela" });
    expect(orc.podeExecutar()).toBe(false);
    expect(orc.estado()).toMatchObject({ usadosNaJanela: 3, restantesNaJanela: 0, proximaLiberacaoEmMs: 10_000 });

    relogio.avancar(10_001);
    expect(orc.podeExecutar()).toBe(true);
    expect(orc.tentarReservar().permitido).toBe(true);
  });

  it("concorrência máxima e liberar idempotente; custo e bytes contam na janela", async () => {
    const orc = criarOrcamentoProbes({ maxPorJanela: 10, maxConcorrentes: 1, maxBytesPorJanela: 100 });
    const r1 = orc.tentarReservar({ custo: 2, bytes: 60 });
    expect(r1.permitido).toBe(true);
    expect(orc.tentarReservar()).toMatchObject({ permitido: false, motivo: "concorrencia" });
    r1.liberar(); r1.liberar(); // segunda vez não devolve slot fantasma
    expect(orc.estado().emExecucao).toBe(0);
    expect(orc.tentarReservar({ bytes: 50 })).toMatchObject({ permitido: false, motivo: "bytes" }); // 60+50>100
    expect(orc.estado()).toMatchObject({ usadosNaJanela: 2, bytesNaJanela: 60 });

    await expect(orc.executar(async () => "ok", { bytes: 40 })).resolves.toBe("ok");
    await expect(orc.executar(async () => "nunca", { bytes: 1 })).rejects.toBeInstanceOf(ErroOrcamentoProbes);
    orc.descartar();
    expect(orc.tentarReservar()).toMatchObject({ permitido: false, motivo: "descartado" });
  });
});

describe("decidirOtimizacao (só métricas reais)", () => {
  it("sem nenhuma métrica: sem-dados, sem inventar, ações conservadoras rotuladas", () => {
    const d = decidirOtimizacao({});
    expect(d).toMatchObject({ nivel: "sem-dados", baseadoEmDados: false, confianca: "nenhuma", pontuacao: 0 });
    expect(d.naoMedidos).toContain("pingP95Ms");
    expect(d.motivos[0]).toMatch(/nenhuma métrica medida/);
    expect(decidirOtimizacao({ pingP95Ms: null, fps: NaN }).nivel).toBe("sem-dados");
  });

  it("métricas boas = normal; ruins = mínimo com motivos citando valores medidos", () => {
    const bom = decidirOtimizacao({ pingP95Ms: 80, jitterMs: 5, perdaPct: 0, downloadMbps: 50, fps: 60, online: true });
    expect(bom).toMatchObject({ nivel: "normal", confianca: "alta", pontuacao: 0 });
    expect(bom.acoes).toMatchObject({ pollingIntervaloMs: 15_000, probesAtivos: true, qualidadeMidia: "alta" });

    const ruim = decidirOtimizacao({ pingP95Ms: 1200, perdaPct: 15, downloadMbps: 0.2, fps: 10, online: true });
    expect(ruim.nivel).toBe("minimo");
    expect(ruim.criticos).toBeGreaterThanOrEqual(2);
    expect(ruim.motivos.join(" ")).toMatch(/ping p95 1200ms \(crítico\)/);
    expect(ruim.acoes).toMatchObject({ probesAtivos: false, qualidadeMidia: "baixa", animacoesReduzidas: true });
  });

  it("saveData/3g/offline pesam; FPS crítico reduz animação mesmo em nível reduzido", () => {
    expect(decidirOtimizacao({ saveData: true, online: true }).nivel).toBe("reduzido");
    expect(decidirOtimizacao({ tipoConexao: "2g", online: true }).nivel).toBe("reduzido"); // 1 crítico = 3 pts
    expect(decidirOtimizacao({ online: false, pingP95Ms: 50 }).nivel).toBe("minimo");
    const fpsRuim = decidirOtimizacao({ fps: 10, pingP95Ms: 50, online: true });
    expect(fpsRuim.nivel).toBe("reduzido");
    expect(fpsRuim.acoes.animacoesReduzidas).toBe(true);
    // campo não medido não pontua nem vira motivo
    expect(fpsRuim.naoMedidos).toContain("downloadMbps");
    expect(fpsRuim.motivos.join(" ")).not.toMatch(/download/);
  });
});

describe("fachada criarOtimizadorTelemetria", () => {
  it("cache passa pelo orçamento; descartar fecha tudo", async () => {
    const ot = criarOtimizadorTelemetria({
      cache: { ttlMs: 60_000 },
      orcamento: { maxPorJanela: 1, janelaMs: 60_000 },
    });
    let buscas = 0;
    const buscador = async () => `v${++buscas}`;
    expect((await ot.obterComCache("k", buscador)).valor).toBe("v1");
    expect((await ot.obterComCache("k", buscador)).origem).toBe("cache-fresco"); // sem gastar orçamento
    // outra chave estouraria o orçamento (1/janela) e não há stale para servir
    await expect(ot.obterComCache("outra", buscador)).rejects.toBeInstanceOf(ErroOrcamentoProbes);
    expect(buscas).toBe(1);
    expect(ot.decidir({ online: true, pingP95Ms: 50 }).nivel).toBe("normal");

    ot.descartar();
    expect(ot.estado()).toMatchObject({ descartado: true, polling: null });
    expect(ot.estado().orcamento.descartado).toBe(true);
    await expect(ot.executarProbe(async () => 1)).rejects.toBeInstanceOf(ErroOrcamentoProbes);
  });
});
