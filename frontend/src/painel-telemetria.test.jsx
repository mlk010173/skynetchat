import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("./lib.js", () => ({
  api: vi.fn(async () => ({ ok: true })),
  API: "https://exemplo.supabase.co/functions/v1",
}));

vi.mock("./telemetria.js", () => ({
  criarColetorTelemetria: vi.fn(() => ({
    iniciar: () => ({}),
    parar: () => {},
    registrarLatencia: () => {},
    snapshot: () => ({}),
  })),
  medirPing: vi.fn(async () => ({ medido: false, mensagem: "Não medido: teste." })),
  medirDownload: vi.fn(async () => ({ medido: false, mensagem: "Não medido: teste." })),
  medirUpload: vi.fn(async () => ({ medido: false, mensagem: "Não medido: teste." })),
  // resumo mínimo fiel ao contrato (p50/p95/p99/min/max/n)
  resumirAmostras: (amostras) => {
    const vs = [...amostras].sort((a, b) => a - b);
    if (!vs.length) return { medido: false, n: 0, p50: null, p95: null, p99: null, min: null, max: null };
    const pct = (p) => vs[Math.min(vs.length - 1, Math.ceil((p / 100) * vs.length) - 1)];
    return { medido: true, n: vs.length, p50: pct(50), p95: pct(95), p99: pct(99), min: vs[0], max: vs[vs.length - 1] };
  },
  diagnosticarLocal: vi.fn(() => ({
    estado: "inconclusivo", rotulo: "Sem medições ainda", confianca: "baixa",
    evidencias: [], recomendacoes: [], mensagem: "Não medido: rode os probes.",
  })),
}));

import PainelTelemetria, {
  dadoDesatualizado,
  estabilidadeLatencia,
  estadoLatenciaCartao,
  idadeTexto,
  jitterLocal,
  mensagemPrincipal,
  mesclarHistorico,
  normalizarApiTelemetria,
  normalizarDiagnostico,
  normalizarIncidentes,
  normalizarLocal,
  normalizarMedicaoRede,
  normalizarModelosUso,
  normalizarResumoAmostras,
  normalizarServicos,
  piorRota,
  pontosSparkline,
  proximoIntervaloMs,
  resumoServicos,
  sugestoesLocais,
  tendenciaLatencia,
  textoDiagnosticoCopiavel,
} from "./components/PainelTelemetria.jsx";

const STATUS_OK = {
  ok: true,
  verificado_em: "2026-12-31T21:00:00.000Z",
  banco: "ok",
  resposta_ms: 90,
  servicos: [
    { id: "vercel", nome: "Site (Vercel)", ok: true, ms: 120, status: 200, erro: null, medido_em: "2026-12-31T21:00:00.000Z" },
    { id: "render-agente", nome: "Agente (Render)", ok: null, ms: null, status: null, erro: "nao_configurado", medido_em: "2026-12-31T21:00:00.000Z" },
  ],
  telemetria: {
    janela_horas: 24,
    api: {
      medido: true, chamadas: 100, sucessos: 98, erros: 2, sucesso_pct: 98, taxa_erro: 0.02,
      latencia: { amostras: 100, media_ms: 320, p50_ms: 200, p95_ms: 900, p99_ms: 1500, max_ms: 2100 },
      por_rota: [{ rota: "chat", chamadas: 50, erros: 1, sucesso_pct: 98, latencia: { p95_ms: 1200 } }],
      historico_horario: [
        { hora: "2026-12-31T19:00:00.000Z", chamadas: 10, erros: 0, sucesso_pct: 100, media_ms: 300, p95_ms: 800 },
        { hora: "2026-12-31T20:00:00.000Z", chamadas: 0, erros: 0, sucesso_pct: null, media_ms: null, p95_ms: null },
        { hora: "2026-12-31T21:00:00.000Z", chamadas: 12, erros: 1, sucesso_pct: 91.67, media_ms: 350, p95_ms: 950 },
      ],
    },
    modelos: {
      medido: true, execucoes: 40,
      latencia: { amostras: 40, p50_ms: 2000, p95_ms: 5000, p99_ms: 8000 },
      por_modelo: [{ modelo: "modelo-x", execucoes: 40, latencia: { p95_ms: 5000 }, em_cooldown: false, falhas_saude: 1 }],
      cooldown: { em_cooldown: 0, modelos: [] },
    },
  },
  incidentes: [],
  diagnostico: [],
};

describe("PainelTelemetria (render)", () => {
  it("sem dados: verificando, Não medido e teste de rede só sob demanda", () => {
    const html = renderToStaticMarkup(<PainelTelemetria automatico={false} />);
    expect(html).toContain("Verificando conexão");
    expect(html).toContain("Não medido");
    expect(html).toContain("Testar conexão");
    expect(html).toContain("nunca é automático");
    expect(html).not.toContain("Servidor operacional");
    expect(html).not.toContain("Nenhum problema encontrado");
  });

  it("com telemetria do backend: operacional, percentis, sparkline, serviços e modelos reais", () => {
    const html = renderToStaticMarkup(<PainelTelemetria automatico={false} dadosIniciais={STATUS_OK} />);
    expect(html).toContain("Servidor operacional");
    expect(html).not.toContain("Nenhum problema encontrado"); // 1 serviço sem dado: não é "sem problema"
    expect(html).toContain("200 ms"); // p50 backend
    expect(html).toContain("900 ms"); // p95 backend
    expect(html).toContain("1500 ms"); // p99 backend (formatarMs não agrupa milhar)
    expect(html).toContain("98 (98%)"); // sucesso + taxa
    expect(html).toContain("Site (Vercel)");
    expect(html).toContain("sem dado"); // serviço ok:null não vira online
    expect(html).toContain("modelo-x");
    expect(html).toContain("<polyline");
    expect(html).toContain("Nenhum incidente reportado pelo backend.");
  });

  it("degradado: incidente e diagnóstico do backend aparecem, sem 'nenhum problema'", () => {
    const dados = {
      ...STATUS_OK,
      servicos: [{ id: "render-agente", nome: "Agente (Render)", ok: false, ms: 4000, status: null, erro: "timeout", medido_em: "2026-12-31T21:00:00.000Z" }],
      incidentes: [{
        id: "servico-fora:render-agente", severidade: "alta",
        titulo: "Agente (Render) não respondeu OK", detalhe: "Probe falhou (timeout).",
        fonte: "probe", medido_em: "2026-12-31T21:00:00.000Z",
      }],
      diagnostico: [{
        codigo: "probe:render-agente", severidade: "alta",
        titulo: "Agente (Render) indisponível ou recusando",
        causa: "A chamada de saúde falhou por timeout.",
        sugestao: "Verificar se o serviço está frio/lento (cold start).",
      }],
    };
    const html = renderToStaticMarkup(<PainelTelemetria automatico={false} dadosIniciais={dados} />);
    expect(html).toContain("Degradação detectada");
    expect(html).toContain("Agente (Render) não respondeu OK");
    expect(html).toContain("cold start");
    expect(html).not.toContain("Nenhum problema encontrado");
  });
});

describe("estados puros", () => {
  it("mensagemPrincipal segue o estado real", () => {
    expect(mensagemPrincipal({ verificando: true })).toBe("Verificando conexão");
    expect(mensagemPrincipal({ temDados: true, latenciaMs: 120 })).toBe("Servidor operacional");
    expect(mensagemPrincipal({ temDados: true, latenciaMs: 3500 })).toBe("Latência elevada");
    expect(mensagemPrincipal({ temDados: true, erro: "rede caiu" })).toBe("Tentando restabelecer conexão");
    expect(mensagemPrincipal({ temDados: true, degradado: true })).toBe("Degradação detectada");
  });

  it("polling adaptativo: espaça no sucesso e faz backoff na falha", () => {
    expect(proximoIntervaloMs({ latenciaMs: 100 })).toBe(30000);
    expect(proximoIntervaloMs({ latenciaMs: 3000 })).toBe(15000);
    expect(proximoIntervaloMs({ falhasConsecutivas: 1 })).toBe(5000);
    expect(proximoIntervaloMs({ falhasConsecutivas: 3 })).toBe(20000);
    expect(proximoIntervaloMs({ falhasConsecutivas: 99 })).toBe(60000);
  });

  it("sparkline e histórico deduplicado", () => {
    expect(pontosSparkline([])).toBe("");
    expect(pontosSparkline([100])).toBe("");
    expect(pontosSparkline([100, 300, 200]).split(" ")).toHaveLength(3);
    const h = mesclarHistorico(
      [{ em: "2026-12-31T20:00:00.000Z", ms: 100 }],
      [{ hora: "2026-12-31T20:00:00.000Z", p95_ms: 100 }, { hora: "2026-12-31T21:00:00.000Z", p95_ms: null }, { em: "2026-12-31T21:00:00.000Z", ms: 250 }],
    );
    expect(h).toEqual([
      { em: "2026-12-31T20:00:00.000Z", ms: 100 },
      { em: "2026-12-31T21:00:00.000Z", ms: 250 },
    ]);
  });

  it("resumo de amostras usa resumirAmostras e não inventa sem amostras", () => {
    const r = normalizarResumoAmostras([100, 200, 300, 400]);
    expect(r.p50).toBe(200);
    expect(r.maximo).toBe(400);
    expect(normalizarResumoAmostras([]).p95).toBeNull();
  });
});

describe("normalização do backend (formato real do status)", () => {
  it("api/modelos/serviços/incidentes/diagnóstico", () => {
    const apiTel = normalizarApiTelemetria(STATUS_OK);
    expect(apiTel).toMatchObject({ total: 100, sucesso: 98, erros: 2, p50: 200, p95: 900, p99: 1500 });
    expect(apiTel.taxaSucesso).toBeCloseTo(0.98);
    expect(apiTel.rotas[0]).toMatchObject({ nome: "chat", chamadas: 50, p95: 1200 });
    expect(apiTel.historico).toHaveLength(2); // balde vazio (p95 null) fora

    const modelos = normalizarModelosUso(STATUS_OK);
    expect(modelos[0]).toMatchObject({ nome: "modelo-x", chamadas: 40, ms: 5000, erros: 1 });

    const servicos = normalizarServicos(STATUS_OK);
    expect(servicos[0]).toMatchObject({ nome: "Site (Vercel)", estado: "ok", ms: 120 });
    expect(servicos[1].estado).toBe("desconhecido");

    expect(normalizarIncidentes(STATUS_OK)).toEqual({ temBloco: true, itens: [] });
    expect(normalizarDiagnostico([])).toMatchObject({ mensagens: [], sugestoes: [] });
    const diag = normalizarDiagnostico([{ severidade: "alta", titulo: "T", causa: "C", sugestao: "S" }]);
    expect(diag).toMatchObject({ nivel: "falha", mensagens: ["T — C"], sugestoes: ["S"] });
  });

  it("api não medida vira motivo honesto, sem número inventado", () => {
    const apiTel = normalizarApiTelemetria({
      ok: true,
      telemetria: { api: { medido: false, rotulo: "Não medido", motivo: "consulta_api_log_falhou" } },
    });
    expect(apiTel.naoMedidoMotivo).toBe("consulta_api_log_falhou");
    expect(apiTel.p95).toBeNull();
    expect(apiTel.total).toBeNull();
  });
});

describe("normalização local e de rede (formato real de telemetria.js)", () => {
  it("snapshot do coletor", () => {
    const local = normalizarLocal({
      vitals: { lcpMs: 1800, inpMs: 120, cls: 0.05, fcpMs: 900, ttfbMs: 300 },
      fps: { media: 58, atual: 60, medido: true },
      memoria: { usadoBytes: 50 * 1024 ** 2, limiteBytes: 200 * 1024 ** 2 },
      longTasks: { quantidade: 3 },
      rede: { online: true, effectiveType: "4g", downlinkMbps: 10, rttMs: 50, saveData: false },
    });
    expect(local).toMatchObject({ lcpMs: 1800, cls: 0.05, fps: 58, memoriaMb: 50, memoriaLimiteMb: 200, redeTipo: "4g" });
    expect(normalizarLocal({ vitals: { lcpMs: null }, fps: { media: null }, memoria: null })).toEqual({});
  });

  it("ping/download/upload medidos e não medidos", () => {
    const ping = normalizarMedicaoRede("ping", {
      medido: true,
      alvos: [{ tentativas: 5, sucessos: 4, falhas: 1, jitterMs: 12, perdaPercentual: 20 }],
      resumo: { medido: true, p50: 80, media: 95 },
      jitterMs: 12, perdaPercentual: 20, statusHttp: 200, mensagem: null,
    });
    expect(ping).toMatchObject({ ok: true, ms: 80, jitterMs: 12, perdaPct: 20, tentativas: 5 });

    const pingFalhou = normalizarMedicaoRede("ping", {
      medido: true,
      alvos: [{ tentativas: 5, sucessos: 0 }],
      resumo: { medido: false, p50: null },
      perdaPercentual: 100,
      mensagem: "Não medido: nenhum alvo respondeu.",
    });
    expect(pingFalhou.ok).toBe(false);
    expect(pingFalhou.perdaPct).toBe(100);

    const download = normalizarMedicaoRede("download", {
      medido: true, mbps: 25.5, bytes: 204800, duracaoMs: 64, confianca: "alta", mensagem: null,
    });
    expect(download).toMatchObject({ ok: true, mbps: 25.5, bytes: 204800 });

    const upload = normalizarMedicaoRede("upload", {
      medido: false, mensagem: "Não medido: o servidor respondeu HTTP 401 ao ping de upload.", bytes: 262144,
    });
    expect(upload.ok).toBe(false);
    expect(upload.erro).toContain("401");
  });

  it("sugestões locais só com valor medido fora do alvo", () => {
    expect(sugestoesLocais({ latenciaMs: 100, local: {}, rede: {} })).toEqual([]);
    const s = sugestoesLocais({ latenciaMs: 4000, local: { lcpMs: 4000, fps: 20 }, rede: { ping: { perdaPct: 20 } } });
    expect(s.length).toBeGreaterThanOrEqual(3);
    expect(s.join(" ")).toContain("20%");
  });
});

describe("amplificação de métricas/cartões", () => {
  it("frescor: idade legível e desatualizado após 2 intervalos", () => {
    const agora = Date.parse("2027-01-01T15:00:00.000Z");
    expect(idadeTexto("2027-01-01T14:59:58.000Z", agora)).toBe("agora mesmo");
    expect(idadeTexto("2027-01-01T14:59:30.000Z", agora)).toBe("há 30 s");
    expect(idadeTexto("2027-01-01T14:55:00.000Z", agora)).toBe("há 5 min");
    expect(idadeTexto(null, agora)).toBeNull();
    expect(dadoDesatualizado("2027-01-01T14:58:00.000Z", agora, 30000)).toBe(true);
    expect(dadoDesatualizado("2027-01-01T14:59:40.000Z", agora, 30000)).toBe(false);
    expect(dadoDesatualizado(null, agora, 30000)).toBeNull();
  });

  it("tendência/jitter/estabilidade só com amostra real suficiente", () => {
    expect(tendenciaLatencia([100, 100, 100])).toBeNull();
    const t = tendenciaLatencia([100, 100, 100, 200, 200, 200]);
    expect(t.direcao).toBe("subindo");
    expect(t.pct).toBeCloseTo(100);
    expect(tendenciaLatencia([100, 102, 98, 101, 99, 100]).direcao).toBe("estavel");
    expect(jitterLocal([100])).toBeNull();
    expect(jitterLocal([100, 150, 100])).toBe(50);
    expect(estabilidadeLatencia([])).toBeNull();
    expect(estabilidadeLatencia([100, 3000, 100, 100]).fracao).toBe(0.75);
  });

  it("resumo de serviços, pior rota e estado do cartão", () => {
    expect(resumoServicos([{ estado: "ok" }, { estado: "falha" }, { estado: "x" }]))
      .toEqual({ total: 3, ok: 1, alerta: 0, falha: 1, desconhecido: 1 });
    expect(piorRota([{ nome: "a", p95: 100 }, { nome: "b", p95: null }]).nome).toBe("a");
    expect(piorRota([{ nome: "b", p95: null }])).toBeNull();
    expect(estadoLatenciaCartao(null)).toBe("desconhecido");
    expect(estadoLatenciaCartao(100)).toBe("ok");
    expect(estadoLatenciaCartao(900)).toBe("alerta");
    expect(estadoLatenciaCartao(2500)).toBe("falha");
  });

  it("histórico ordenado por instante e sem ponto no futuro", () => {
    const agora = Date.parse("2027-01-01T15:00:00.000Z");
    const h = mesclarHistorico(
      [{ em: "2027-01-01T14:00:00.000Z", ms: 300 }],
      [
        { em: "2027-01-01T13:00:00.000Z", ms: 100 },
        { em: "2027-01-01T16:00:00.000Z", ms: 999 },
      ],
      60,
      agora,
    );
    expect(h.map((p) => p.ms)).toEqual([100, 300]);
  });

  it("diagnóstico copiável é allowlist: sem segredo e com Não medido honesto", () => {
    const texto = textoDiagnosticoCopiavel({
      mensagem: "Servidor operacional", latenciaMs: 120, p50: 200, p95: null, p99: null,
      taxaSucesso: null,
      servicos: [{ estado: "ok", detalhe: "token=segredo" }],
      incidentes: [], verificadoEm: "2027-01-01T15:00:00.000Z",
    });
    expect(texto).toContain("Servidor operacional");
    expect(texto).toContain("Não medido");
    expect(texto).not.toContain("segredo");
  });

  it("render amplificado: cartões-resumo, frescor e copiar diagnóstico", () => {
    const html = renderToStaticMarkup(<PainelTelemetria automatico={false} dadosIniciais={STATUS_OK} />);
    expect(html).toContain("Serviços");
    expect(html).toContain("1/2 operacionais");
    expect(html).toContain("Frescor do dado");
    expect(html).toContain("Tendência da latência");
    expect(html).toContain("Estabilidade");
    expect(html).toContain("Copiar diagnóstico");
    expect(html).toContain("Rota mais lenta");
    expect(html).toContain("chat");
  });
});
