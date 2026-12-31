// Frente Render/agent: terminal somente-leitura de verdade, teto de bytes
// de rede, MCP completo, abort no registry, trilha sem payload gigante,
// teto de tarefas e reserva de vaga do computer (corrida de sessões).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.SKYNET_AGENT_NO_LISTEN = "1";
process.env.AGENT_TOKEN = "token-teste-render";
const A = await import("../server/agent.mjs");
const { criarToolRegistry } = await import("../server/engine/tool-registry.mjs");
const { criarTaskEngine } = await import("../server/engine/task-engine.mjs");
const C = await import("../server/computer.mjs");

afterEach(async () => {
  C._definirAbridorParaTeste(null);
  for (const id of [...C.sessoes.keys()]) {
    const s = C.sessoes.get(id);
    C.sessoes.delete(id);
    await s?.navegador?.close?.().catch?.(() => null);
  }
});

test("terminal: recursão, follow, mutação, stdin e segredos fora da whitelist", () => {
  const bloqueados = [
    "grep -R . .", "grep -rn segredo .", "grep --recursive x .",
    "grep -f padroes.txt arquivo.txt", "ls -R /", "ls --recursive",
    "tail -f app.log", "tail -F app.log", "date -s 2030-01-01",
    "date --set=2030-01-01", "hostname nome-novo", "hostname -F arquivo",
    "tree -o saida.txt .", "cat -", "head -",
    "cat .npmrc", "cat .netrc", "cat servidor.key", "cat service-account.json",
    "cat backup.p12", "ls .aws", "cat auth.json",
    "ls a b c d e f g h i", // 9 argumentos
  ];
  for (const cmd of bloqueados) assert.equal(A.validarComando(cmd).ok, false, cmd);
  const permitidos = ["ls -la", "grep padrao arquivo.txt", "grep -n padrao arquivo.txt",
    "tail -n 50 app.log", "hostname -f", "date -u", "df -h", "cat README.md"];
  for (const cmd of permitidos) assert.equal(A.validarComando(cmd).ok, true, cmd);
  // tree ganha teto de profundidade sempre
  assert.deepEqual(A.validarComando("tree .").args, ["-L", "3", "."]);
  assert.deepEqual(A.validarComando("tree -L 1 .").args, ["-L", "1", "."]);
});

test("edge agent-exec anuncia a mesma whitelist do servidor", () => {
  const edge = readFileSync(new URL("../supabase/functions/agent-exec/index.ts", import.meta.url), "utf8");
  const bloco = edge.match(/const WHITELIST = new Set\(\[([\s\S]*?)\]\)/)[1];
  const daEdge = [...bloco.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(daEdge, ["cat", "date", "df", "free", "grep", "head", "hostname", "id",
    "ls", "lsb_release", "nproc", "pwd", "tail", "tree", "uname", "uptime", "wc", "whoami"]);
  assert.ok(!edge.includes(".slice(0, 2000)"), "comando não pode ser truncado em silêncio");
});

test("lerTextoLimitado corta corpo gigante e sinaliza truncado", async () => {
  const res = new Response("x".repeat(100000));
  const { texto, truncado } = await A.lerTextoLimitado(res, 1000);
  assert.equal(texto.length, 1000);
  assert.equal(truncado, true);
  const pequeno = await A.lerTextoLimitado(new Response("oi"), 1000);
  assert.deepEqual(pequeno, { texto: "oi", truncado: false });
});

async function chamarMcp(corpo) {
  const res = { code: 0, body: "", writeHead(c) { this.code = c; }, end(b) { this.body = b; } };
  const req = {
    method: "POST", url: "/mcp",
    headers: { authorization: "Bearer token-teste-render" },
    async *[Symbol.asyncIterator]() { yield JSON.stringify(corpo); },
  };
  await A.handler(req, res);
  return { code: res.code, dados: JSON.parse(res.body || "{}") };
}

test("MCP do Render: initialize, notifications e computer fora do catálogo", async () => {
  const ini = await chamarMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(ini.dados.result.serverInfo.name, "skynet-agent");
  assert.equal(ini.dados.result.protocolVersion, "2025-03-26");
  const notif = await chamarMcp({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif.code, 202);
  const comp = await chamarMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "computer", arguments: { acao: "estado" } } });
  assert.equal(comp.dados.error.code, -32602);
  const calc = await chamarMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "calcular", arguments: { expressao: "2+3" } } });
  assert.match(calc.dados.result.content[0].text, /"resultado":5/);
});

test("registry: timeout aborta o handler e trilha não guarda payload gigante", async () => {
  const registry = criarToolRegistry();
  let abortou = false;
  registry.registrar({
    id: "lenta", nome: "Lenta", descricao: "espera abort", permissao: "READ", timeoutMs: 30,
    handler: (a, ctx) => new Promise((resolve) => {
      ctx.signal.addEventListener("abort", () => { abortou = true; resolve({ ok: true }); }, { once: true });
    }),
  });
  const r = await registry.executar("lenta", {}, { userId: "u1", permissao: "READ" });
  assert.equal(r.status, "timeout");
  assert.equal(abortou, true);

  registry.registrar({
    id: "grande", nome: "Grande", descricao: "data_url", permissao: "READ", timeoutMs: 1000,
    handler: async () => ({ ok: true, data_url: "data:image/jpeg;base64," + "A".repeat(100000) }),
  });
  const g = await registry.executar("grande", {}, { userId: "u1", permissao: "READ" });
  assert.equal(g.resultado.data_url.length, 100023); // chamador recebe inteiro
  const trilha = registry.listarExecucoes({ toolId: "grande" });
  assert.ok(trilha[0].resultado.data_url.length < 2100, "trilha truncada");
  assert.match(trilha[0].resultado.data_url, /truncado/);
});

test("task engine despeja terminais antigas no teto de tarefas", async () => {
  const registry = criarToolRegistry();
  const engine = criarTaskEngine({ registry, maxTarefas: 3 });
  for (let i = 0; i < 5; i++) {
    const criada = engine.criarTarefa({ userId: "u", titulo: "t" + i, passos: [{ descricao: "pensar" }] });
    assert.equal(criada.ok, true);
    await engine.executar(criada.tarefa.id);
  }
  assert.ok(engine.listarTarefas({}).length <= 3);
});

function paginaFalsa() {
  return {
    _url: "about:blank", on() {},
    async goto(url) { this._url = url; },
    async title() { return "falsa"; }, url() { return this._url; },
    isClosed() { return false; },
    viewportSize() { return { width: 1280, height: 800 }; },
    async waitForLoadState() {},
    async screenshot() { return Buffer.from("jpeg-falso"); },
  };
}
function navegadorFalso() {
  return {
    fechado: false,
    isConnected() { return !this.fechado; },
    version() { return "falso/1"; },
    async newContext() {
      return { on() {}, async route() {}, async newPage() { return paginaFalsa(); }, async close() {} };
    },
    async close() { this.fechado = true; },
  };
}

test("computer: iniciar simultâneo não fura o limite nem vaza browser", async () => {
  let aberturas = 0;
  C._definirAbridorParaTeste(async () => {
    aberturas++;
    await new Promise((r) => setTimeout(r, 60)); // launch lento = janela da corrida
    return { ok: true, motor: "playwright", conexao: "local", navegador: navegadorFalso(), versao: "falso/1", executavel: "(teste)", tentativas: [], ms: 60 };
  });
  const resultados = await Promise.all([
    C.executarAcao("iniciar", { sessao: "a" }),
    C.executarAcao("iniciar", { sessao: "b" }),
    C.executarAcao("iniciar", { sessao: "c" }),
    C.executarAcao("iniciar", { sessao: "a" }),
  ]);
  assert.equal(resultados.filter((r) => r.ok).length, 2, JSON.stringify(resultados.map((r) => r.erro)));
  assert.equal(aberturas, 2);
  assert.equal(C.sessoes.size, 2);
});

test("computer: diagnostico simultâneo é single-flight", async () => {
  let aberturas = 0;
  C._definirAbridorParaTeste(async () => {
    aberturas++;
    await new Promise((r) => setTimeout(r, 40));
    return { ok: true, motor: "playwright", conexao: "local", navegador: navegadorFalso(), versao: "falso/1", executavel: "(teste)", tentativas: [], ms: 40 };
  });
  const [d1, d2] = await Promise.all([C.acaoDiagnostico(), C.acaoDiagnostico()]);
  assert.equal(aberturas, 1);
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
});
