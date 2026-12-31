// Testes da telemetria backend (status + _shared/telemetria.ts):
// percentis reais, agregações api_log/uso_modelos, cooldown, incidentes/
// diagnóstico derivados, "Não medido" e teto do ping de upload.
// Rodar: node --test tests/telemetria-backend.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const {
  percentil,
  resumoLatencia,
  naoMedido,
  sanitizarRota,
  telemetriaApiLog,
  telemetriaUsoModelos,
  classificarErroProbe,
  derivarIncidentesEDiagnostico,
  contarBytesComTeto,
} = await import("../supabase/functions/_shared/telemetria.ts");

const AGORA = Date.parse("2026-12-31T21:30:00.000Z");
const hora = (h: number) => new Date(AGORA - h * 3600_000).toISOString();

test("percentil nearest-rank e resumo sem amostras = null, não zero", () => {
  assert.equal(percentil([], 95), null);
  assert.equal(percentil([10, 20, 30, 40], 50), 20);
  assert.equal(percentil([10, 20, 30, 40], 95), 40);
  assert.equal(percentil([5], 99), 5);
  assert.deepEqual(resumoLatencia([]), {
    amostras: 0, media_ms: null, p50_ms: null, p95_ms: null, p99_ms: null, max_ms: null,
  });
  const r = resumoLatencia([100, null, 300, -5, undefined]);
  assert.equal(r.amostras, 2);
  assert.equal(r.media_ms, 200);
  assert.equal(r.max_ms, 300);
});

test("sanitizarRota remove query/fragmento e limita tamanho", () => {
  assert.equal(sanitizarRota("/chat?token=segredo#x"), "/chat");
  assert.equal(sanitizarRota(""), "(sem rota)");
  assert.equal(sanitizarRota(null), "(sem rota)");
  assert.equal(sanitizarRota("/" + "a".repeat(200)), "(outra)");
  assert.equal(sanitizarRota("/usuario/123/token"), "(outra)");
});

test("api_log: sucesso %, erros agrupados, percentis, por rota, histórico 24h", () => {
  const linhas = [
    { rota: "/chat?x=1", status: 200, ms: 100, created_at: hora(0) },
    { rota: "/chat", status: 200, ms: 300, created_at: hora(0) },
    { rota: "/chat", status: 500, ms: 900, created_at: hora(1) },
    { rota: "/models", status: 404, ms: 50, created_at: hora(1) },
    { rota: "/models", status: 500, ms: null, created_at: hora(23) },
    { rota: null, status: null, ms: 10, created_at: "lixo" },
  ];
  const t = telemetriaApiLog(linhas, AGORA);
  assert.equal(t.medido, true);
  assert.equal(t.chamadas, 6);
  assert.equal(t.sucessos, 2);
  assert.equal(t.erros, 3);
  assert.equal(t.status_desconhecido, 1);
  assert.equal(t.sucesso_pct, 40);
  assert.equal(t.taxa_erro, 0.6);
  assert.deepEqual(t.erros_http, [
    { status: 500, quantidade: 2, pct_dos_erros: 66.67 },
    { status: 404, quantidade: 1, pct_dos_erros: 33.33 },
  ]);
  assert.equal(t.latencia.amostras, 5);
  assert.equal(t.latencia.max_ms, 900);
  assert.equal(t.por_rota[0].rota, "/chat");
  assert.equal(t.por_rota[0].chamadas, 3);
  assert.equal(t.por_rota[0].sucesso_pct, 66.67);
  assert.equal(t.historico_horario.length, 24);
  assert.equal(t.historico_horario[23].chamadas, 2); // hora atual
  assert.equal(t.historico_horario[22].erros, 2);
  assert.equal(t.historico_horario.reduce((a, b) => a + b.chamadas, 0), 5); // data inválida fora
});

test("api_log vazia: medido com sucesso_pct null (sem inventar 100%)", () => {
  const t = telemetriaApiLog([], AGORA);
  assert.equal(t.chamadas, 0);
  assert.equal(t.sucesso_pct, null);
  assert.equal(t.taxa_erro, null);
  assert.deepEqual(t.erros_http, []);
});

test("uso_modelos: percentis, tentativas/retry, por modelo e cooldown real", () => {
  const linhas = [
    { modelo: "m1", duracao_ms: 1000, criado_em: hora(0), tentativas: 1 },
    { modelo: "m1", duracao_ms: 3000, criado_em: hora(0), tentativas: 3 },
    { modelo: "m2", duracao_ms: 500, criado_em: hora(2), tentativas: 1 },
  ];
  const saude = [
    { model_id: "m1", fail: 4, cooldown_until: new Date(AGORA + 120_000).toISOString() },
    { model_id: "m2", fail: 0, cooldown_until: new Date(AGORA - 1000).toISOString() },
    { model_id: "m3", fail: 9, cooldown_until: new Date(AGORA + 60_000).toISOString() },
  ];
  const t = telemetriaUsoModelos(linhas, saude, AGORA);
  assert.equal(t.execucoes, 3);
  assert.equal(t.latencia.p50_ms, 1000);
  assert.equal(t.latencia.max_ms, 3000);
  assert.equal(t.tentativas.media, 1.67);
  assert.equal(t.tentativas.max, 3);
  assert.equal(t.tentativas.com_retry, 1);
  assert.equal(t.por_modelo[0].modelo, "m1");
  assert.equal(t.por_modelo[0].em_cooldown, true);
  assert.equal(t.por_modelo[0].falhas_saude, 4);
  assert.equal(t.cooldown.em_cooldown, 2); // m1 e m3; m2 já saiu
  assert.equal(t.cooldown.modelos[0].modelo, "m3"); // menor restante primeiro
  assert.equal(t.cooldown.modelos[0].restante_s, 60);
});

test("não medido é estruturado e classificarErroProbe não vaza detalhe", () => {
  assert.deepEqual(naoMedido("consulta_api_log_falhou"), {
    medido: false, rotulo: "Não medido", motivo: "consulta_api_log_falhou",
  });
  const timeout = new Error("fetch https://x/?key=segredo timed out");
  timeout.name = "TimeoutError";
  assert.equal(classificarErroProbe(timeout), "timeout");
  assert.equal(classificarErroProbe(new Error("dns error")), "dns");
  assert.equal(classificarErroProbe(new Error("qualquer https://segredo")), "rede");
});

test("incidentes/diagnóstico derivam só do medido", () => {
  const servicos = [
    { id: "vercel", nome: "Site (Vercel)", ok: true, ms: 120, status: 200, erro: null, medido_em: hora(0) },
    { id: "render-agente", nome: "Agente (Render)", ok: false, ms: 4000, status: null, erro: "timeout", medido_em: hora(0) },
    { id: "nvidia-modelos", nome: "NVIDIA (modelos)", ok: null, ms: null, status: null, erro: "nao_configurado", medido_em: hora(0) },
  ];
  const api = telemetriaApiLog(
    Array.from({ length: 20 }, (_, i) => ({
      rota: "/chat", status: i < 5 ? 500 : 200, ms: 100, created_at: hora(0),
    })),
    AGORA,
  );
  const modelos = telemetriaUsoModelos(
    [{ modelo: "m1", duracao_ms: 100, criado_em: hora(0), tentativas: 1 }],
    [{ model_id: "m1", fail: 2, cooldown_until: new Date(AGORA + 60_000).toISOString() }],
    AGORA,
  );
  const { incidentes, diagnostico } = derivarIncidentesEDiagnostico({
    servicos, api, modelos, medidoEm: hora(0),
  });
  const ids = incidentes.map((i) => i.id);
  assert.ok(ids.includes("servico-fora:render-agente"));
  assert.ok(ids.includes("api-taxa-erro-alta")); // 25% >= 10%
  assert.ok(ids.includes("modelos-em-cooldown"));
  assert.ok(!ids.some((i) => i.includes("vercel")));
  const codigos = diagnostico.map((d) => d.codigo);
  assert.ok(codigos.includes("probe:render-agente"));
  assert.ok(codigos.includes("nao-medido:nvidia-modelos"));
  for (const d of diagnostico) {
    assert.ok(d.causa && d.sugestao && d.titulo, `diagnóstico completo: ${d.codigo}`);
  }
});

test("sem evidência: nenhum incidente; tabela falha vira diagnóstico não-medido", () => {
  const { incidentes, diagnostico } = derivarIncidentesEDiagnostico({
    servicos: [{ id: "vercel", nome: "Site (Vercel)", ok: true, ms: 90, status: 200, erro: null, medido_em: hora(0) }],
    api: naoMedido("consulta_api_log_falhou"),
    modelos: telemetriaUsoModelos([], [], AGORA),
    medidoEm: hora(0),
  });
  assert.deepEqual(incidentes, []);
  assert.deepEqual(diagnostico.map((d) => d.codigo), ["nao-medido:api_log"]);
});

test("contarBytesComTeto conta, descarta e para no teto", async () => {
  const fluxo = (partes: number[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const n of partes) c.enqueue(new Uint8Array(n));
        c.close();
      },
    });
  assert.deepEqual(await contarBytesComTeto(fluxo([10, 20, 30]), 1024), { bytes: 60, excedeu: false });
  const acima = await contarBytesComTeto(fluxo([100, 100, 100]), 150);
  assert.equal(acima.excedeu, true);
  assert.equal(acima.bytes, 151); // teto+1, chunk grande não é contado inteiro
  assert.deepEqual(await contarBytesComTeto(null, 10), { bytes: 0, excedeu: false });
});

test("status mantém campos históricos e expõe telemetria/serviços/ping", () => {
  const src = readFileSync(new URL("../supabase/functions/status/index.ts", import.meta.url), "utf8");
  for (const campo of ["verificado_em", "resposta_ms", "banco", "modelos", "integracoes", "uso_24h", "cache", "ms_painel"]) {
    assert.ok(src.includes(campo), `campo histórico mantido: ${campo}`);
  }
  for (const trecho of ["servicos", "telemetria", "incidentes", "diagnostico", '"ping"', "contarBytesComTeto", "AbortSignal.timeout"]) {
    assert.ok(src.includes(trecho), `status expõe: ${trecho}`);
  }
  // probes reais pedidos, sem segredo no corpo da resposta
  for (const id of ["vercel", "github-pages", "supabase-rest", "supabase-auth", "render-agente", "nvidia-modelos"]) {
    assert.ok(src.includes(`"${id}"`), `probe presente: ${id}`);
  }
  assert.ok(!src.includes("SERVICE_ROLE_KEY\") }") && !/json\([^)]*chaveModelos/.test(src));
});
