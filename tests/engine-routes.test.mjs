import { test } from "node:test";
import assert from "node:assert/strict";
process.env.SKYNET_AGENT_NO_LISTEN = "1";
process.env.AGENT_TOKEN = "token-teste-engine";
const A = await import("../server/agent.mjs");

async function chamar(metodo, url, corpo, token = "token-teste-engine") {
  const res = { code: 0, body: "", writeHead(c) { this.code = c; }, end(b) { this.body = b; } };
  const req = {
    method: metodo, url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    async *[Symbol.asyncIterator]() { if (corpo !== undefined) yield JSON.stringify(corpo); },
  };
  await A.handler(req, res);
  return { code: res.code, dados: JSON.parse(res.body || "{}") };
}

test("registry real: 11 da vitrine + computer, vitrine segue com 11", async () => {
  assert.equal(A.toolRegistry.listar().length, 12);
  assert.ok(A.toolRegistry.obter("computer"));
  assert.equal(A.FERRAMENTAS.length, 11);
  const calcular = A.FERRAMENTAS.find((f) => f.nome === "calcular");
  assert.equal(calcular.permissao, "READ");
  assert.ok(calcular.inputSchema.properties.expressao);
  assert.equal(A.AGENTES.length, 10);
});

test("/engine/* exige token e lista ferramentas/agentes", async () => {
  assert.equal((await chamar("GET", "/engine/tools", undefined, null)).code, 401);
  const tools = await chamar("GET", "/engine/tools");
  assert.equal(tools.dados.total, 12);
  const agents = await chamar("GET", "/engine/agents");
  assert.equal(agents.dados.total, 10);
  const selecao = await chamar("POST", "/engine/agents/select", { texto: "pesquise as notícias e cite fontes" });
  assert.equal(selecao.dados.agente.id, "research");
});

test("execução estruturada e sensível sem aprovação para em waiting_approval", async () => {
  const ok = await chamar("POST", "/engine/tools/calcular", { args: { expressao: "2+3*4" }, agenteId: "data", permissao: "READ" });
  assert.equal(ok.dados.status, "completed");
  assert.equal(ok.dados.resultado.resultado, 14);
  const sensivel = await chamar("POST", "/engine/tools/terminal", { args: { cmd: "ls" }, agenteId: "code", permissao: "ADMIN" });
  assert.equal(sensivel.dados.status, "waiting_approval");
  const foraDoAgente = await chamar("POST", "/engine/tools/terminal", { args: { cmd: "ls" }, agenteId: "data", permissao: "ADMIN", aprovado: true });
  assert.equal(foraDoAgente.dados.status, "denied");
});

test("tarefa via rota: cria, executa, consulta e idempotência", async () => {
  const corpo = {
    titulo: "conta", userId: "u-rota", idempotencyKey: "rota-1", executar: false,
    passos: [{ agenteId: "data", toolId: "calcular", args: { expressao: "10/2" } }],
  };
  const criada = await chamar("POST", "/engine/tasks", corpo);
  assert.equal(criada.code, 201);
  const repetida = await chamar("POST", "/engine/tasks", corpo);
  assert.equal(repetida.dados.duplicada, true);
  assert.equal(repetida.dados.tarefa.id, criada.dados.tarefa.id);
  const fim = await A.taskEngine.executar(criada.dados.tarefa.id);
  assert.equal(fim.tarefa.estado, "completed");
  const consulta = await chamar("GET", `/engine/tasks/${criada.dados.tarefa.id}`);
  assert.equal(consulta.dados.tarefa.progresso.percentual, 100);
});

test("rota legada continua no formato antigo", async () => {
  const r = await chamar("POST", "/tools/calcular", { expressao: "6*7" });
  assert.equal(r.dados.ok, true);
  assert.equal(r.dados.resultado, 42);
  // edge injeta email em todo payload: não pode quebrar o schema
  const comEmail = await chamar("POST", "/tools/calcular", { expressao: "1+1", email: "dono@exemplo.com" });
  assert.equal(comEmail.dados.resultado, 2);
  const vazia = await chamar("POST", "/tools/web_pesquisar", { consulta: "" });
  assert.equal(vazia.dados.ok, false);
  assert.match(vazia.dados.erro, /consulta vazia/);
});
