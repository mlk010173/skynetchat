// RBAC/cota Computador+Codex: free fechado (cota 0, 403 honesto),
// PRO/dev/admin liberado. Núcleo puro (edge) + espelho do servidor +
// handler do Render + contrato de que cada função aplica o portão.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const plano = await import("../supabase/functions/_shared/plano.ts");
const planoServer = await import("../server/plano.mjs");
process.env.SKYNET_AGENT_NO_LISTEN = "1";
process.env.AGENT_TOKEN = "token-de-teste";
const A = await import("../server/agent.mjs");

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("free/user/anon/desconhecido: fechado, cota 0", () => {
  for (const p of [
    { tier: "free", role: "user" },
    { tier: "free" },
    { role: "user" },
    {},
    { tier: null, role: null },
    { tier: "premium", role: "cliente" },
    { tier: "FREE", role: "USER" },
  ]) {
    assert.equal(plano.podeAvancado(p), false, JSON.stringify(p));
    assert.equal(plano.cotaDiariaAvancado(p), 0, JSON.stringify(p));
    assert.equal(planoServer.podeAvancado(p), false, JSON.stringify(p));
  }
});

test("PRO/dev/admin liberado (tier ou role, caixa/espaço não importa)", () => {
  for (const p of [
    { tier: "pro", role: "user" },
    { tier: "admin", role: "user" },
    { tier: "free", role: "dev" },
    { tier: "free", role: "admin" },
    { tier: "free", role: "owner" },
    { tier: " PRO ", role: "user" },
    { tier: "free", role: " Dev " },
    { admin: true },
  ]) {
    assert.equal(plano.podeAvancado(p), true, JSON.stringify(p));
    assert.equal(plano.cotaDiariaAvancado(p), null, JSON.stringify(p));
  }
});

test("negacao 403 honesta: motivo, plano atual, necessario e cota 0", () => {
  for (const recurso of ["computador", "codex"] as const) {
    const n = plano.negacaoAvancado(recurso, "free");
    assert.equal(n.ok, false);
    assert.equal(n.codigo, "plano_sem_acesso");
    assert.equal(n.plano_atual, "free");
    assert.equal(n.plano_necessario, "pro");
    assert.equal(n.cota_diaria, 0);
    assert.match(n.motivo, /cota do plano free.*0/);
    assert.match(n.motivo, /PRO, dev e admin/);
    assert.equal(n.erro, n.motivo);
    assert.equal(n.error, n.motivo);
  }
  assert.match(plano.negacaoAvancado("computador", "free").motivo, /^Computador/);
  assert.match(plano.negacaoAvancado("codex", null).motivo, /^Codex/);
});

test("ferramentas avancadas mapeiam; devtool/utilitarios nao", () => {
  assert.equal(plano.recursoDaFerramenta("computer"), "computador");
  assert.equal(plano.recursoDaFerramenta("terminal"), "codex");
  assert.equal(plano.recursoDaFerramenta("sandbox"), "codex");
  assert.equal(plano.recursoDaFerramenta("agent-exec"), "codex");
  for (const livre of ["devtool", "web_pesquisar", "abrir", "calcular", "imagem", "clima"]) {
    assert.equal(plano.recursoDaFerramenta(livre), null, livre);
  }
});

test("servidor: headers de plano free recusam, pro/dev passam, ausente = interno", () => {
  assert.deepEqual(
    (({ presente, pode }) => ({ presente, pode }))(planoServer.planoDosHeaders({})),
    { presente: false, pode: true },
  );
  assert.equal(planoServer.planoDosHeaders({ "x-skynet-tier": "free", "x-skynet-role": "user" }).pode, false);
  assert.equal(planoServer.planoDosHeaders({ "x-skynet-tier": "pro" }).pode, true);
  assert.equal(planoServer.planoDosHeaders({ "x-skynet-tier": "free", "x-skynet-role": "dev" }).pode, true);
  // só tier free, sem role: continua fechado (não libera por omissão parcial)
  assert.equal(planoServer.planoDosHeaders({ "x-skynet-tier": "free" }).pode, false);
});

async function chamar(method: string, url: string, headers: Record<string, string>, corpo?: unknown) {
  const res: any = { code: 0, body: "", writeHead(c: number) { this.code = c; }, setHeader() {}, end(b: string) { this.body = b; } };
  const req: any = {
    method, url,
    headers: { authorization: "Bearer token-de-teste", ...headers },
    async *[Symbol.asyncIterator]() { if (corpo !== undefined) yield JSON.stringify(corpo); },
  };
  await A.handler(req, res);
  return { code: res.code, dados: JSON.parse(res.body || "{}") };
}
const FREE = { "x-skynet-tier": "free", "x-skynet-role": "user" };
const PRO = { "x-skynet-tier": "pro", "x-skynet-role": "user" };

test("servidor /compute e /tools/terminal: free 403 plano_sem_acesso, pro nao e recusado pelo plano", async () => {
  const c = await chamar("POST", "/compute/iniciar", FREE, { sessao: "x" });
  assert.equal(c.code, 403);
  assert.equal(c.dados.codigo, "plano_sem_acesso");
  assert.equal(c.dados.recurso, "computador");

  const t = await chamar("POST", "/tools/terminal", FREE, { cmd: "pwd" });
  assert.equal(t.code, 403);
  assert.equal(t.dados.codigo, "plano_sem_acesso");
  assert.equal(t.dados.cota_diaria, 0);

  const ok = await chamar("POST", "/tools/terminal", PRO, { cmd: "pwd" });
  assert.equal(ok.code, 200);
  assert.equal(ok.dados.ok, true);
});

test("servidor engine/mcp: terminal de free nao executa por nenhum caminho", async () => {
  const e = await chamar("POST", "/engine/tools/terminal", FREE, { args: { cmd: "pwd" }, aprovado: true });
  assert.equal(e.code, 403);
  assert.equal(e.dados.codigo, "plano_sem_acesso");

  const tarefa = await chamar("POST", "/engine/tasks", FREE, {
    titulo: "x", passos: [{ toolId: "terminal", args: { cmd: "pwd" }, aprovado: true }],
  });
  assert.equal(tarefa.code, 403);

  const mcp = await chamar("POST", "/mcp", FREE, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "terminal", arguments: { cmd: "pwd" } },
  });
  assert.equal(mcp.dados.result.isError, true);
  assert.match(mcp.dados.result.content[0].text, /plano_sem_acesso/);
});

test("contrato edge: cada caminho aplica o portao antes de executar", () => {
  const computer = ler("supabase/functions/computer/index.ts");
  assert.ok(computer.indexOf("negacaoAvancado") < computer.indexOf('req.method === "GET"'),
    "computer: 403 antes do catalogo/sessao");
  assert.match(computer, /acessoAvancado\(ident\)/);
  assert.match(computer, /x-skynet-tier/);

  const sandbox = ler("supabase/functions/sandbox/index.ts");
  assert.ok(sandbox.indexOf("negacaoAvancado") < sandbox.indexOf('acao === "listar"'),
    "sandbox: 403 antes de listar/executar");
  assert.match(sandbox, /acessoAvancado\(ident\)/);

  for (const fn of ["agent", "agent-exec"]) {
    const src = ler(`supabase/functions/${fn}/index.ts`);
    assert.match(src, /acessoAvancado\(ident\)/, fn);
    assert.match(src, /negacaoAvancado\("codex", ident\.tier\)/, fn);
    assert.match(src, /X-Skynet-Role/, fn);
  }

  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /recursoDaFerramenta\(tool\.name\)/);
  assert.match(chat, /avancadoLiberado/);
  assert.match(chat, /x-skynet-tier/);
  // role dev da conta libera (antes so admin virava papel dev)
  assert.match(chat, /"admin", "dev", "owner", "dono"/);

  const identidade = ler("supabase/functions/_shared/identidade.ts");
  assert.match(identidade, /avancado: podeAvancado/);
  assert.match(identidade, /export function acessoAvancado/);
});

test("devtool: identidade real (sem bypass listUsers), continua utilitario livre", () => {
  const devtool = ler("supabase/functions/devtool/index.ts");
  assert.match(devtool, /resolverIdentidade\(req\)/);
  assert.doesNotMatch(devtool, /\.listUsers\(/);
  assert.doesNotMatch(devtool, /negacaoAvancado/);
});

test("UI nao promete Computador/Codex ao free", () => {
  const sidebar = ler("frontend/src/components/Sidebar.jsx");
  assert.match(sidebar, /label: "Computador", tag: "PRO"/);
  assert.match(sidebar, /label: "Codex", tag: "PRO"/);
  assert.match(ler("frontend/src/pages/Computador.jsx"), /plano_sem_acesso/);
  assert.match(ler("frontend/src/pages/Sandbox.jsx"), /plano free não inclui/);
});
