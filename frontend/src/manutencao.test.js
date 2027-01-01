import { describe, expect, it } from "vitest";
import { buscarStatus, esperaPoll, normalizarStatus, telaDoEstado, tempoRestanteTexto } from "./manutencao.js";

const AGORA = new Date("2026-12-31T18:30:00-03:00").getTime();

describe("normalizarStatus (contrato único /manutencao)", () => {
  it("medido:false / payload sem modo = null (fail-open, sem tela inventada)", () => {
    expect(normalizarStatus({ ok: true, medido: false, modo: null }, AGORA)).toBeNull();
    expect(normalizarStatus({ ok: true, banco: "ok", modelos: { medidos: 19 } }, AGORA)).toBeNull();
    expect(normalizarStatus(null, AGORA)).toBeNull();
    expect(normalizarStatus({ modo: "voando" }, AGORA)).toBeNull();
  });
  it("manutenção com início futuro = programada; passado/ausente = em andamento", () => {
    const prog = normalizarStatus({ modo: "manutencao", inicio: "2026-12-31T20:00:00-03:00" }, AGORA);
    expect(prog.programada).toBe(true);
    expect(normalizarStatus({ modo: "manutencao", inicio: "2026-12-31T18:00:00-03:00" }, AGORA).programada).toBe(false);
    expect(normalizarStatus({ modo: "manutencao" }, AGORA).programada).toBe(false);
  });
  it("contrato único: previsao_retorno, slugs, bypass do servidor; sem ETA inventado", () => {
    const s = normalizarStatus({
      modo: "somente_leitura", mensagem: "só leitura", previsao_retorno: "logo logo",
      bypass_permitido: true, componentes: ["chat", "banco"],
    }, AGORA);
    expect(s.modo).toBe("somente_leitura");
    expect(s.mensagem).toBe("só leitura");
    expect(s.previsaoFim).toBeNull(); // inválida não vira ETA
    expect(s.bypassPermitido).toBe(true);
    expect(s.componentes).toEqual([
      { nome: "chat", estado: "afetado", ms: null },
      { nome: "banco", estado: "afetado", ms: null },
    ]);
    const ok = normalizarStatus(
      { modo: "manutencao", previsao_retorno: "2026-12-31T21:00:00-03:00", expira_em: "2026-12-31T22:00:00-03:00" }, AGORA);
    expect(ok.previsaoFim.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(ok.expiraEm.toISOString()).toBe("2027-01-01T01:00:00.000Z");
    expect(normalizarStatus({ modo: "degradado" }, AGORA).componentes).toBeNull();
    expect(normalizarStatus({ modo: "normal" }, AGORA).bypassPermitido).toBe(false);
    // mensagem com marcação sai sem < > (anti-XSS também no cliente)
    expect(normalizarStatus({ modo: "manutencao", mensagem: "<script>x</script>oi" }, AGORA).mensagem)
      .not.toContain("<");
  });
});

describe("telaDoEstado", () => {
  const st = (modo, extra = {}) => ({ modo, programada: false, ...extra });
  it("item a item", () => {
    expect(telaDoEstado({ status: st("normal") })).toBeNull();
    expect(telaDoEstado({ status: null })).toBeNull();
    expect(telaDoEstado({ status: st("manutencao") })).toBe("manutencao");
    expect(telaDoEstado({ status: st("manutencao", { programada: true }) })).toBe("programada");
    expect(telaDoEstado({ status: st("somente_leitura") })).toBe("somente_leitura");
    expect(telaDoEstado({ status: st("degradado") })).toBe("degradado");
    expect(telaDoEstado({ status: st("normal"), offline: true })).toBe("offline");
    expect(telaDoEstado({ status: null, falhasSeguidas: 1 })).toBeNull();
    expect(telaDoEstado({ status: null, falhasSeguidas: 2 })).toBe("sem_resposta");
    expect(telaDoEstado({ status: st("manutencao"), bypassAtivo: true })).toBe("bypass");
  });
});

describe("esperaPoll", () => {
  it("normal 60s, fora do normal 15s, falha com backoff e teto", () => {
    expect(esperaPoll({ status: { modo: "normal" } })).toBe(60000);
    expect(esperaPoll({ status: { modo: "manutencao" } })).toBe(15000);
    expect(esperaPoll({ falhasSeguidas: 1 })).toBe(5000);
    expect(esperaPoll({ falhasSeguidas: 2 })).toBe(10000);
    expect(esperaPoll({ falhasSeguidas: 99 })).toBe(60000);
  });
});

describe("buscarStatus (fetch real injetado só no teste)", () => {
  const relogio = () => { let t = 1000; return () => (t += 137); };
  it("200 com modo: ms medido e status normalizado", async () => {
    const r = await buscarStatus({
      url: "x/manutencao", agora: relogio(),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ modo: "degradado" }) }),
    });
    expect(r).toMatchObject({ ok: true, httpStatus: 200, ms: 137 });
    expect(r.status.modo).toBe("degradado");
  });
  it("503 com payload de manutenção é lido, não tratado como erro cego", async () => {
    const r = await buscarStatus({
      url: "x/manutencao", agora: relogio(),
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({ modo: "manutencao", bypass_permitido: true }) }),
    });
    expect(r.ok).toBe(true);
    expect(r.status.bypassPermitido).toBe(true);
  });
  it("200 sem contrato = ok sem status; erro de rede e HTTP sem corpo = falha honesta", async () => {
    const semContrato = await buscarStatus({
      url: "x", agora: relogio(),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, banco: "ok" }) }),
    });
    expect(semContrato).toMatchObject({ ok: true, status: null });
    const rede = await buscarStatus({
      url: "x", agora: relogio(),
      fetchImpl: async () => { throw new TypeError("failed to fetch"); },
    });
    expect(rede.ok).toBe(false);
    expect(rede.erro).toContain("alcançar");
    const http = await buscarStatus({
      url: "x", agora: relogio(),
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => { throw new Error("html"); } }),
    });
    expect(http).toMatchObject({ ok: false, httpStatus: 500 });
  });
});

describe("tempoRestanteTexto (contagem dinâmica honesta)", () => {
  it("só com instante futuro válido; vencido/ausente = null", () => {
    expect(tempoRestanteTexto(new Date(AGORA + 45000), AGORA)).toBe("45 s");
    expect(tempoRestanteTexto(new Date(AGORA + 30 * 60000), AGORA)).toBe("30 min");
    expect(tempoRestanteTexto(new Date(AGORA + 90 * 60000), AGORA)).toBe("1 h 30 min");
    expect(tempoRestanteTexto(new Date(AGORA - 1000), AGORA)).toBeNull();
    expect(tempoRestanteTexto(null, AGORA)).toBeNull();
    expect(tempoRestanteTexto("lixo", AGORA)).toBeNull();
  });
});
