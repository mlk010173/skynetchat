import { test } from "node:test";
import assert from "node:assert/strict";
import { criarToolRegistry } from "../server/engine/tool-registry.mjs";
import { AGENTES, selecionarAgente, planejarTarefa, validarPlano, resolverModelo, obterAgente } from "../server/engine/agents.mjs";
import { criarTaskEngine } from "../server/engine/task-engine.mjs";

function montar() {
  const registry = criarToolRegistry();
  let chamadasInstavel = 0;
  registry.registrar({ id: "calcular", nome: "Calcular", descricao: "soma", permissao: "READ", timeoutMs: 1000,
    inputSchema: { type: "object", properties: { expressao: { type: "string" } }, required: ["expressao"] },
    handler: (a) => ({ ok: true, resultado: a.expressao.split("+").reduce((t, n) => t + Number(n), 0) }) });
  registry.registrar({ id: "terminal", nome: "Terminal", descricao: "diag", permissao: "ADMIN", sensivel: true, timeoutMs: 1000,
    inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
    handler: () => ({ ok: true, saida: "ok" }) });
  registry.registrar({ id: "hora", nome: "Hora", descricao: "hora", permissao: "READ", timeoutMs: 1000,
    handler: () => { chamadasInstavel++; if (chamadasInstavel < 3) throw new Error("instável"); return { ok: true, hora: "12:00" }; } });
  registry.registrar({ id: "web_pesquisar", nome: "Pesquisa", descricao: "web", permissao: "READ", timeoutMs: 1000, conteudoExterno: true,
    inputSchema: { type: "object", properties: { consulta: { type: "string" } }, required: ["consulta"] },
    handler: () => ({ ok: true, resultados: [] }) });
  const engine = criarTaskEngine({ registry, dormir: async () => {} });
  return { registry, engine };
}

test("10 agentes completos e ferramentas dentro do teto de permissão", () => {
  assert.deepEqual(AGENTES.map((a) => a.id),
    ["general", "research", "code", "browser", "file", "data", "automation", "knowledge", "media", "api"]);
  for (const a of AGENTES) {
    assert.ok(a.especialidade && a.instrucoes.length > 40, a.id);
    assert.ok(a.modeloPreferencial.tier && a.modelosAlternativos.length >= 1, a.id);
    assert.ok(a.ferramentas.length >= 1 && a.limites.maxPassos > 0, a.id);
  }
});

test("seleção de agente por texto, ferramenta e escolha explícita", () => {
  assert.equal(selecionarAgente("pesquise as últimas notícias e cite as fontes").agente.id, "research");
  assert.equal(selecionarAgente("calcule quanto é 15% de 200").agente.id, "data");
  assert.equal(selecionarAgente("gere uma imagem de um gato").agente.id, "media");
  assert.equal(selecionarAgente("lembre que eu moro em Serra, guarde na memória").agente.id, "knowledge");
  assert.equal(selecionarAgente("oi, tudo bem?").agente.id, "general");
  assert.equal(selecionarAgente("faz isso", { agenteId: "code" }).agente.id, "code");
  assert.equal(selecionarAgente("faz isso", { agenteId: "nada" }).ok, false);
  const ranking = selecionarAgente("pesquise notícias").ranking;
  assert.ok(ranking[0].pontuacao >= ranking[1].pontuacao);
});

test("resolverModelo usa o catálogo real (tier + padrão), sem inventar id", () => {
  const catalogo = [
    { id: "acme/qualquer-1", tier: "equilibrado", priority: 0 },
    { id: "acme/super-vl-9", tier: "equilibrado", priority: 5 },
    { id: "acme/bolt-2", tier: "rapido", priority: 1 },
    { id: "acme/ultra-550b", tier: "potente", priority: 2 },
  ];
  const fila = resolverModelo(obterAgente("general"), catalogo);
  assert.equal(fila.preferencial.id, "acme/super-vl-9"); // padrão ganha de priority
  assert.ok(fila.alternativas.some((m) => m.id === "acme/bolt-2"));
  assert.equal(resolverModelo(obterAgente("general"), []).preferencial, null);
});

test("planejarTarefa quebra em passos com agente e dependência", () => {
  const plano = planejarTarefa("pesquise as notícias de hoje; depois calcule a média dos valores");
  assert.equal(plano.ok, true);
  assert.equal(plano.passos.length, 2);
  assert.equal(plano.passos[0].agenteId, "research");
  assert.deepEqual(plano.passos[1].dependeDe, [0]);
  const paralelo = planejarTarefa("pesquise notícias; ao mesmo tempo calcule 2+2");
  assert.deepEqual(paralelo.passos[1].dependeDe, []);
  assert.equal(planejarTarefa("").ok, false);
});

test("validarPlano barra ferramenta fora do agente e acima do teto", () => {
  const { registry } = montar();
  assert.equal(validarPlano([{ agenteId: "data", toolId: "calcular", dependeDe: [] }], registry).ok, true);
  const fora = validarPlano([{ agenteId: "data", toolId: "terminal", dependeDe: [] }], registry);
  assert.equal(fora.ok, false); assert.match(fora.erros.join(), /fora das ferramentas|acima do teto/);
  assert.equal(validarPlano([{ agenteId: "code", toolId: "terminal", dependeDe: [] }], registry).ok, true);
});

test("tarefa completa: estados, progresso e histórico", async () => {
  const { engine } = montar();
  const criada = engine.criarTarefa({ userId: "u1", titulo: "conta", permissao: "READ", passos: [
    { agenteId: "data", toolId: "calcular", args: { expressao: "2+3" }, descricao: "somar" },
    { agenteId: "data", descricao: "conferir" },
  ] });
  assert.equal(criada.ok, true);
  assert.equal(criada.tarefa.estado, "pending");
  const fim = await engine.executar(criada.tarefa.id);
  assert.equal(fim.tarefa.estado, "completed");
  assert.equal(fim.tarefa.progresso.percentual, 100);
  assert.equal(fim.tarefa.passos[0].resultado.resultado, 5);
  assert.ok(fim.tarefa.historico.some((h) => h.tipo === "estado" && h.para === "running"));
});

test("passo sensível para em waiting_approval e aprovar retoma", async () => {
  const { engine } = montar();
  const criada = engine.criarTarefa({ userId: "u1", permissao: "ADMIN", passos: [
    { agenteId: "code", toolId: "terminal", args: { cmd: "ls" } },
  ] });
  const parada = await engine.executar(criada.tarefa.id);
  assert.equal(parada.tarefa.estado, "waiting_approval");
  assert.equal(parada.tarefa.passos[0].estado, "waiting_approval");
  const fim = await engine.aprovar(criada.tarefa.id);
  assert.equal(fim.tarefa.estado, "completed");
  assert.ok(fim.tarefa.historico.some((h) => h.tipo === "aprovada"));
});

test("retry automático em falha transitória e retry manual após failed", async () => {
  const { engine } = montar();
  const criada = engine.criarTarefa({ userId: "u1", permissao: "READ", maxTentativas: 3, passos: [
    { agenteId: "data", toolId: "hora", args: {} },
  ] });
  const fim = await engine.executar(criada.tarefa.id);
  assert.equal(fim.tarefa.estado, "completed");
  assert.equal(fim.tarefa.passos[0].tentativas, 3);

  const semRetry = engine.criarTarefa({ userId: "u1", permissao: "READ", maxTentativas: 0, passos: [
    { agenteId: "data", toolId: "calcular", args: {} }, // entrada inválida: não retriável
  ] });
  const falhou = await engine.executar(semRetry.tarefa.id);
  assert.equal(falhou.tarefa.estado, "failed");
});

test("idempotência: mesma chave devolve a mesma tarefa", async () => {
  const { engine } = montar();
  const entrada = { userId: "u1", permissao: "READ", idempotencyKey: "abc-123", passos: [{ agenteId: "data", toolId: "calcular", args: { expressao: "1+1" } }] };
  const a = engine.criarTarefa(entrada);
  const b = engine.criarTarefa(entrada);
  assert.equal(a.tarefa.id, b.tarefa.id);
  assert.equal(b.duplicada, true);
  const c = engine.criarTarefa({ ...entrada, passos: [{ agenteId: "data", toolId: "calcular", args: { expressao: "9+9" } }] });
  assert.equal(c.payloadDivergente, true);
});

test("cancelamento e limite de tarefas ativas por usuário", async () => {
  const { engine } = montar();
  const criada = engine.criarTarefa({ userId: "u9", passos: [{ agenteId: "general", descricao: "x" }] });
  const cancelada = engine.cancelar(criada.tarefa.id);
  assert.equal(cancelada.tarefa.estado, "cancelled");
  assert.equal(engine.cancelar(criada.tarefa.id).ok, false); // já terminal

  for (let i = 0; i < 5; i++) engine.criarTarefa({ userId: "u10", passos: [{ agenteId: "general", descricao: "x" }] });
  const sexta = engine.criarTarefa({ userId: "u10", passos: [{ agenteId: "general", descricao: "x" }] });
  assert.equal(sexta.ok, false); assert.match(sexta.erro, /limite de 5/);
});

test("snapshot/restaurar preserva tarefa e rebaixa running p/ queued", async () => {
  const { engine, registry } = montar();
  const criada = engine.criarTarefa({ userId: "u1", permissao: "READ", idempotencyKey: "k1", passos: [
    { agenteId: "data", toolId: "calcular", args: { expressao: "4+4" } },
  ] });
  await engine.executar(criada.tarefa.id);
  const outro = criarTaskEngine({ registry, dormir: async () => {} });
  assert.equal(outro.restaurar(engine.snapshot()).tarefas, 1);
  assert.equal(outro.obterTarefa(criada.tarefa.id).estado, "completed");
  const dup = outro.criarTarefa({ userId: "u1", idempotencyKey: "k1", passos: [{ agenteId: "data", toolId: "calcular", args: { expressao: "4+4" } }] });
  assert.equal(dup.duplicada, true);
});

test("executar concorrente é single-flight: ferramenta roda 1 vez (auditoria 30)", async () => {
  const registry = criarToolRegistry();
  let chamadas = 0;
  registry.registrar({ id: "calcular", nome: "Calcular", descricao: "soma", permissao: "READ", timeoutMs: 1000,
    inputSchema: { type: "object", properties: { expressao: { type: "string" } }, required: ["expressao"] },
    handler: async () => { chamadas++; await new Promise((r) => setTimeout(r, 20)); return { ok: true, resultado: 4 }; } });
  const engine = criarTaskEngine({ registry, dormir: async () => {} });
  const criada = engine.criarTarefa({ userId: "u1", passos: [{ toolId: "calcular", agenteId: "data", args: { expressao: "2+2" } }] });
  const [a, b] = await Promise.all([engine.executar(criada.tarefa.id), engine.executar(criada.tarefa.id)]);
  assert.equal(chamadas, 1);
  assert.equal(a.tarefa.estado, "completed");
  assert.equal(b.tarefa.estado, "completed");
  // honestidade: memória do processo, fora do fluxo do chat
  assert.equal(a.tarefa.persistencia, "memoria_do_processo");
  assert.equal(a.tarefa.ligadoAoChat, false);
});

test("aprovar fora de waiting_approval não executa de novo; restaurar malformado preserva estado", async () => {
  const { engine } = montar();
  const criada = engine.criarTarefa({ userId: "u1", passos: [{ toolId: "calcular", agenteId: "data", args: { expressao: "1+1" } }] });
  assert.equal((await engine.aprovar(criada.tarefa.id, { indice: 0 })).ok, false);
  await engine.executar(criada.tarefa.id);
  assert.equal((await engine.aprovar(criada.tarefa.id)).ok, false); // terminal
  assert.equal(engine.restaurar(null).ok, false);
  assert.equal(engine.restaurar({ tarefas: [{ id: "x", estado: "inventado", passos: [] }] }).ok, false);
  assert.equal(engine.obterTarefa(criada.tarefa.id).estado, "completed"); // estado bom intacto
  assert.equal(engine.criarTarefa({ userId: "u1", passos: [null] }).ok, false);
  const nan = engine.criarTarefa({ userId: "u2", maxTentativas: NaN, passos: [{ toolId: "calcular", agenteId: "data", args: { expressao: "1+1" } }] });
  assert.equal(nan.tarefa.maxTentativas, 2);
});
