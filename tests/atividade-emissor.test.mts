// Testes do emissor de atividade do chat (P0 backend, 2026-12-31):
// waitUntil na persistência, agent.planning único, model.fallback com
// origem/destino reais e retenção agendada (migration pg_cron).
// Rodar: node --test tests/atividade-emissor.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const emissor = await import("../supabase/functions/_shared/atividade-emissor.ts");
const {
  analisarTentativas,
  criarControlePlanning,
  criarPersistenciaSegundoPlano,
  decidirEventoModelo,
  ehEventoTerminalAtividade,
} = emissor;

/* ------------------------------------------------------- planning único */

test("planning: plano -> pensando -> retomando emite agent.planning uma vez só", () => {
  const c = criarControlePlanning();
  assert.equal(c.deveEmitir("plano"), true);
  assert.equal(c.deveEmitir("pensando"), false);
  assert.equal(c.deveEmitir("retomando"), false);
  assert.equal(c.emitido(), true);
});

test("planning: a primeira etapa de planejamento vence, qualquer que seja", () => {
  const c = criarControlePlanning();
  assert.equal(c.deveEmitir("pensando"), true);
  assert.equal(c.deveEmitir("plano"), false);
});

test("planning: ferramenta comum não consome o planning", () => {
  const c = criarControlePlanning();
  assert.equal(c.deveEmitir("web_pesquisar"), false);
  assert.equal(c.deveEmitir("conferindo"), false);
  assert.equal(c.emitido(), false);
  assert.equal(c.deveEmitir("plano"), true);
});

/* ------------------------------------------------- model.selected/fallback */

test("modelo: tentativa única é model.selected com destino real", () => {
  const ev = decidirEventoModelo("modelo-a", ["modelo-a"]);
  assert.equal(ev?.type, "model.selected");
  assert.equal(ev?.status, "running");
  assert.equal(ev?.message, "modelo-a");
  assert.deepEqual(ev?.metadata, {
    modelo: "modelo-a",
    tentativas: 1,
    modelos_tentados: ["modelo-a"],
  });
});

test("modelo: hedge vencido pelo 1º lançado NÃO é fallback (2º cancelado)", () => {
  const ev = decidirEventoModelo("modelo-a", ["modelo-a", "modelo-b~"]);
  assert.equal(ev?.type, "model.selected");
  assert.equal(ev?.metadata.modelo_origem, undefined);
  assert.equal(ev?.metadata.tentativas, 2);
});

test("modelo: hedge vencido pelo 2º é fallback com origem/destino reais", () => {
  const ev = decidirEventoModelo("modelo-b", ["modelo-a~", "modelo-b"]);
  assert.equal(ev?.type, "model.fallback");
  assert.equal(ev?.status, "retrying");
  assert.equal(ev?.message, "modelo-a → modelo-b");
  assert.equal(ev?.metadata.modelo_origem, "modelo-a");
  assert.equal(ev?.metadata.modelo_destino, "modelo-b");
  assert.deepEqual(ev?.metadata.modelos_tentados, ["modelo-a", "modelo-b"]);
});

test("modelo: quem falhou (!) é a origem do fallback", () => {
  const ev = decidirEventoModelo("modelo-c", ["modelo-a!", "modelo-b!", "modelo-c"]);
  assert.equal(ev?.type, "model.fallback");
  assert.equal(ev?.metadata.modelo_origem, "modelo-a");
  assert.equal(ev?.metadata.modelo_destino, "modelo-c");
  assert.equal(ev?.metadata.tentativas, 3);
});

test("modelo: origem explícita do chamador (fallback de texto) vence", () => {
  // vencedor do hedge só raciocinou; fallback de texto assumiu com outro
  const ev = decidirEventoModelo(
    "modelo-z",
    ["modelo-a", "modelo-y!", "modelo-z"],
    "modelo-a",
  );
  assert.equal(ev?.type, "model.fallback");
  assert.equal(ev?.metadata.modelo_origem, "modelo-a");
  assert.equal(ev?.metadata.modelo_destino, "modelo-z");
});

test("modelo: origem explícita igual ao destino não é fallback", () => {
  const ev = decidirEventoModelo("modelo-a", ["modelo-a"], "modelo-a");
  assert.equal(ev?.type, "model.selected");
  assert.equal(ev?.metadata.modelo_origem, undefined);
});

test("modelo: destino desconhecido (auto/vazio, sem vencedor) não emite", () => {
  assert.equal(decidirEventoModelo("auto", ["modelo-a!", "modelo-b~"]), null);
  assert.equal(decidirEventoModelo("", ["modelo-a!"]), null);
  assert.equal(decidirEventoModelo("  ", []), null);
});

test("modelo: sem origem conhecida não inventa modelo_origem", () => {
  // destino fora das tentativas e ninguém falhou: não dá p/ afirmar troca
  const ev = decidirEventoModelo("modelo-c", ["modelo-a~", "modelo-b~"]);
  assert.equal(ev?.type, "model.selected");
  assert.equal(ev?.metadata.modelo_origem, undefined);
  assert.equal(ev?.metadata.modelo_destino, undefined);
});

test("tentativas: sufixos ! e ~ são estado, não parte do id", () => {
  assert.deepEqual(analisarTentativas(["a!", "b~", "c", ""]), [
    { id: "a", estado: "!" },
    { id: "b", estado: "~" },
    { id: "c", estado: "" },
  ]);
});

/* ---------------------------------------------- persistência / waitUntil */

test("persistência: com waitUntil, aguardar não bloqueia o fechamento", async () => {
  const entregues: Promise<unknown>[] = [];
  const p = criarPersistenciaSegundoPlano((prom) => {
    entregues.push(prom);
    return true;
  });
  let resolveInsert!: () => void;
  const insert = new Promise<void>((r) => { resolveInsert = r; });
  assert.equal(p.registrar(insert), true);
  assert.equal(entregues.length, 1);
  assert.equal(p.pendentesSemWaitUntil(), 0);
  // resolve na hora mesmo com o insert ainda pendente (waitUntil segura)
  await p.aguardar();
  resolveInsert();
  await entregues[0];
});

test("persistência: sem waitUntil, aguardar espera o insert terminal", async () => {
  const p = criarPersistenciaSegundoPlano(() => false);
  let gravou = false;
  p.registrar(new Promise<void>((r) => setTimeout(() => { gravou = true; r(); }, 15)));
  assert.equal(p.pendentesSemWaitUntil(), 1);
  await p.aguardar();
  assert.equal(gravou, true);
  assert.equal(p.pendentesSemWaitUntil(), 0);
});

test("persistência: rejeição é fail-soft e não derruba aguardar", async () => {
  const p = criarPersistenciaSegundoPlano(() => false);
  p.registrar(Promise.reject(new Error("tabela ainda não migrada")));
  await p.aguardar(); // não lança
});

test("persistência: segundoPlano que lança cai p/ rastreio local", async () => {
  const p = criarPersistenciaSegundoPlano(() => { throw new Error("sem EdgeRuntime"); });
  let gravou = false;
  assert.equal(p.registrar(Promise.resolve().then(() => { gravou = true; })), false);
  await p.aguardar();
  assert.equal(gravou, true);
});

test("persistência: aguardar tem teto e nunca trava o stream", async () => {
  const p = criarPersistenciaSegundoPlano(() => false, 20);
  p.registrar(new Promise<void>(() => {})); // nunca resolve
  const t0 = Date.now();
  await p.aguardar();
  assert.ok(Date.now() - t0 < 1000, "aguardar respeitou o teto");
});

test("terminais: completed/failed/waiting/cancelled são terminais", () => {
  for (const t of ["agent.completed", "agent.failed", "agent.waiting", "agent.cancelled"]) {
    assert.equal(ehEventoTerminalAtividade(t), true, t);
  }
  assert.equal(ehEventoTerminalAtividade("agent.planning"), false);
  assert.equal(ehEventoTerminalAtividade("model.fallback"), false);
});

/* ------------------------------------------- ligação no chat + migration */

const chat = readFileSync(
  new URL("../supabase/functions/chat/index.ts", import.meta.url),
  "utf8",
);

test("chat: nenhum insert fire-and-forget (void) restou no emissor", () => {
  assert.ok(!chat.includes("void (async"), "void (async ainda presente");
  assert.ok(chat.includes("persistencia.registrar((async () => {"));
  assert.ok(chat.includes("criarPersistenciaSegundoPlano(segundoPlano)"));
});

test("chat: todo fechamento de stream passa por fecharStream (aguarda)", () => {
  const fechamentos = chat.match(/await fecharStream\(\);/g) ?? [];
  assert.ok(fechamentos.length >= 7, `fechamentos: ${fechamentos.length}`);
  // controller.close() direto só dentro de fecharStream
  assert.equal((chat.match(/controller\.close\(\);/g) ?? []).length, 1);
  assert.ok(chat.includes("return aoCancelarStream?.();"));
});

test("chat: planning único e fallback com origem ligados no emissor", () => {
  assert.ok(chat.includes("controlePlanning.deveEmitir(ferramenta)"));
  assert.ok(chat.includes("decidirEventoModelo(modelo, tentativas, origem)"));
  assert.ok(chat.includes("enviaModelo(usado, tentativasFeitas, modeloAnterior || undefined)"));
  assert.ok(!chat.includes("tentativas.length > 1 ? \"model.fallback\""));
});

const migracao = readFileSync(
  new URL("../supabase/migrations/20261231030100_activity_retencao_cron.sql", import.meta.url),
  "utf8",
);
const rollback = readFileSync(
  new URL("../supabase/rollbacks/20261231030100_activity_retencao_cron_down.sql", import.meta.url),
  "utf8",
);

test("retenção: migration agenda limpar_agent_activity_events(30) no pg_cron", () => {
  assert.ok(migracao.includes("cron.schedule("));
  assert.ok(migracao.includes("'limpar-agent-activity-events'"));
  assert.ok(migracao.includes("'23 3 * * *'"));
  assert.ok(migracao.includes("select public.limpar_agent_activity_events(30)"));
  // idempotente: desagenda job anterior antes de agendar
  assert.ok(migracao.includes("cron.unschedule(existing_job)"));
  // honesta sem pg_cron: notice, não falha silenciosa nem promessa falsa
  assert.ok(migracao.includes("pg_extension where extname = 'pg_cron'"));
  assert.ok(migracao.includes("raise notice"));
  // ordem: exige a função da migration anterior
  assert.ok(migracao.includes("to_regprocedure('public.limpar_agent_activity_events(integer)')"));
});

test("retenção: rollback desagenda sem apagar eventos/função", () => {
  assert.ok(rollback.includes("cron.unschedule(existing_job)"));
  assert.ok(!/drop table/i.test(rollback));
  assert.ok(!/drop function/i.test(rollback));
});
