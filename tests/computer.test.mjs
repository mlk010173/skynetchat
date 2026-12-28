// Testes unitários do worker do computer (sem Chromium de verdade):
// anti-SSRF, ação "estado", sessão morta recriada e reiniciar sem vazar.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACOES_DISPONIVEIS, validarUrlComputador, urlComputadorPermitida,
  requisicaoPermitida, sessaoViva, executarAcao, sessoes,
  _definirAbridorParaTeste,
} from "../server/computer.mjs";

afterEach(async () => {
  _definirAbridorParaTeste(null);
  for (const id of [...sessoes.keys()]) {
    const s = sessoes.get(id);
    sessoes.delete(id);
    await s?.navegador?.close?.().catch?.(() => null);
  }
});

test("anti-SSRF: bloqueia localhost, IP privado, metadata e esquemas estranhos", () => {
  const bloqueadas = [
    "http://localhost/admin", "https://localhost:10000/health",
    "http://127.0.0.1/", "https://127.1/", "https://2130706433/",
    "https://0x7f000001/", "http://10.0.0.5/", "http://172.16.0.1/",
    "http://172.31.255.255/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/", "http://[fe80::1]/", "http://[fd00::1]/",
    "http://[::ffff:127.0.0.1]/", "http://metadata.google.internal/",
    "http://servico.internal/", "http://algo.local/", "file:///etc/passwd",
    "ftp://example.com/", "https://user:pass@example.com/", "javascript:alert(1)",
  ];
  for (const url of bloqueadas) {
    assert.equal(validarUrlComputador(url).ok, false, url);
  }
});

test("anti-SSRF: permite http(s) público e about:blank", async () => {
  assert.equal(validarUrlComputador("https://example.com/a").ok, true);
  assert.equal(validarUrlComputador("http://example.com/").ok, true);
  assert.equal(validarUrlComputador("about:blank").ok, true);
  assert.equal((await urlComputadorPermitida("https://8.8.8.8/")).ok, true);
  assert.equal((await urlComputadorPermitida("https://169.254.169.254/")).ok, false);
});

test("anti-SSRF por requisição: redirect/sub-recurso/ws privado cai, data/blob passa", async () => {
  assert.equal(await requisicaoPermitida("http://169.254.169.254/latest/meta-data/"), false);
  assert.equal(await requisicaoPermitida("http://192.168.0.1/router"), false);
  assert.equal(await requisicaoPermitida("ws://127.0.0.1:9222/"), false);
  assert.equal(await requisicaoPermitida("file:///etc/passwd"), false);
  assert.equal(await requisicaoPermitida("data:image/png;base64,AAAA"), true);
  assert.equal(await requisicaoPermitida("blob:https://example.com/123"), true);
  assert.equal(await requisicaoPermitida("https://8.8.8.8/x.png"), true);
});

test('ação "estado" existe no worker e bate com a superfície da edge function', () => {
  assert.ok(ACOES_DISPONIVEIS.includes("estado"));
  const edge = readFileSync(new URL("../supabase/functions/computer/index.ts", import.meta.url), "utf8");
  const bloco = edge.match(/const ACOES = new Set\(\[([\s\S]*?)\]\)/)[1];
  const daEdge = [...bloco.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual([...ACOES_DISPONIVEIS].sort(), daEdge);
});

// --- navegador falso (playwright) para provar sessão morta/reiniciar ---
function paginaFalsa() {
  return {
    _url: "about:blank",
    on() {},
    async goto(url) { this._url = url; },
    async title() { return "falsa"; },
    url() { return this._url; },
    isClosed() { return false; },
    viewportSize() { return { width: 1280, height: 800 }; },
    async waitForLoadState() {},
    async screenshot() { return Buffer.from("jpeg-falso"); },
  };
}
function navegadorFalso() {
  const nav = {
    fechado: false,
    isConnected() { return !this.fechado; },
    version() { return "falso/1"; },
    async newContext() {
      return {
        on() {},
        async route() {},
        async newPage() { return paginaFalsa(); },
        async close() {},
      };
    },
    async close() { this.fechado = true; },
  };
  return nav;
}
const abridorFalso = async () => ({
  ok: true, motor: "playwright", conexao: "local",
  navegador: navegadorFalso(), versao: "falso/1", executavel: "(teste)", tentativas: [], ms: 1,
});

test("sessaoViva detecta browser desconectado e aba fechada", () => {
  assert.equal(sessaoViva(null), false);
  assert.equal(sessaoViva({ navegador: { isConnected: () => false }, abas: [{ page: paginaFalsa() }], atual: 0 }), false);
  const fechada = paginaFalsa(); fechada.isClosed = () => true;
  assert.equal(sessaoViva({ navegador: { isConnected: () => true }, abas: [{ page: fechada }], atual: 0 }), false);
  assert.equal(sessaoViva({ navegador: { isConnected: () => true }, abas: [{ page: paginaFalsa() }], atual: 0 }), true);
});

test("sessão morta é detectada e recriada na próxima ação", async () => {
  _definirAbridorParaTeste(abridorFalso);
  const morto = navegadorFalso(); morto.fechado = true;
  let fechouAntigo = false;
  sessoes.set("s1", {
    id: "s1", tipo: "playwright", navegador: { ...morto, isConnected: () => false, close: async () => { fechouAntigo = true; } },
    contexto: { close: async () => {} }, abas: [{ page: paginaFalsa() }], atual: 0,
    logs: [], console: [], rede: [], criadoEm: new Date().toISOString(), ultimoUso: Date.now(),
  });
  const r = await executarAcao("estado", { sessao: "s1" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.recriada, true);
  assert.equal(fechouAntigo, true);
  assert.equal(sessoes.size, 1);
  assert.equal(sessaoViva(sessoes.get("s1")), true);
});

test("reiniciar fecha a sessão antiga e não vaza vaga", async () => {
  _definirAbridorParaTeste(abridorFalso);
  const ini = await executarAcao("iniciar", { sessao: "s2" });
  assert.equal(ini.ok, true, JSON.stringify(ini));
  const antigo = sessoes.get("s2").navegador;
  const r = await executarAcao("reiniciar", { sessao: "s2" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(antigo.fechado, true);
  assert.equal(sessoes.size, 1);
  assert.notEqual(sessoes.get("s2").navegador, antigo);
});

test("navegar para host privado é bloqueado antes do goto", async () => {
  _definirAbridorParaTeste(abridorFalso);
  await executarAcao("iniciar", { sessao: "s3" });
  const r = await executarAcao("navegar", { sessao: "s3", url: "http://169.254.169.254/latest/meta-data/" });
  assert.equal(r.ok, false);
  assert.match(r.erro, /anti-SSRF|não público/);
  // IP público literal: não depende do DNS do ambiente de teste
  const r2 = await executarAcao("navegar", { sessao: "s3", url: "https://8.8.8.8/" });
  assert.equal(r2.ok, true, JSON.stringify(r2));
});
