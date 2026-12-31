// Cancelamento no agente do Render: terminal cancelled único, resultado
// tardio descartado e handler que devolve ok:false após abortar não vira failed.
// Rodar: node --test tests/cancelamento-servidor.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { criarToolRegistry } from "../server/engine/tool-registry.mjs";

process.env.SKYNET_AGENT_NO_LISTEN = "1";

function registryCom(handler, timeoutMs = 5000) {
  const r = criarToolRegistry();
  r.registrar({
    id: "ferramenta", nome: "Ferramenta", descricao: "teste",
    permissao: "READ", timeoutMs, handler,
  });
  return r;
}

test("registry: já cancelado nem chama o handler", async () => {
  let chamou = false;
  const r = registryCom(() => { chamou = true; return { ok: true }; });
  const ctl = new AbortController();
  ctl.abort();
  const res = await r.executar("ferramenta", {}, { userId: "u", signal: ctl.signal });
  assert.equal(chamou, false);
  assert.equal(res.status, "cancelled");
});

test("registry: handler lento que ignora o sinal — terminal cancelled, tardio descartado", async () => {
  const r = registryCom(() => new Promise((res) => setTimeout(() => res({ ok: true, tardio: true }), 120)));
  const ctl = new AbortController();
  const promessa = r.executar("ferramenta", {}, { userId: "u", signal: ctl.signal });
  setTimeout(() => ctl.abort(), 20);
  const res = await promessa;
  assert.equal(res.status, "cancelled");
  assert.equal(res.resultado, undefined);
});

test("registry: handler devolve ok:false depois do abort — cancelled, nunca failed", async () => {
  const ctl = new AbortController();
  const r = registryCom(async () => {
    ctl.abort();
    return { ok: false, erro: "indisponível agora" };
  });
  const res = await r.executar("ferramenta", {}, { userId: "u", signal: ctl.signal });
  assert.equal(res.status, "cancelled");
});

test("registry: handler lança AbortError — cancelled", async () => {
  const ctl = new AbortController();
  const r = registryCom(async (a, ctx) => {
    ctl.abort();
    const e = new Error("abortado");
    e.name = "AbortError";
    throw e;
  });
  const res = await r.executar("ferramenta", {}, { userId: "u", signal: ctl.signal });
  assert.equal(res.status, "cancelled");
});

test("registry: sem cancelamento, ok:false continua failed e sucesso completed", async () => {
  const falha = await registryCom(() => ({ ok: false, erro: "divisão por zero" }))
    .executar("ferramenta", {}, { userId: "u" });
  assert.equal(falha.status, "failed");
  const ok = await registryCom(() => ({ ok: true }))
    .executar("ferramenta", {}, { userId: "u" });
  assert.equal(ok.status, "completed");
});

test("agente: executarFerramenta com sinal abortado devolve cancelado sem rodar", async () => {
  const { executarFerramenta } = await import("../server/agent.mjs");
  const ctl = new AbortController();
  ctl.abort();
  const res = await executarFerramenta("web_pesquisar", { consulta: "teste" }, { signal: ctl.signal });
  assert.equal(res.ok, false);
  assert.equal(res.codigo, "cancelado");
});
