// Cancelamento ponta a ponta (AbortSignal real): portão de terminal único,
// combinação de sinais e fallback de texto que para ao cancelar sem
// registrar o modelo interrompido como falha.
// Rodar: node --test tests/cancelamento.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const {
  combinarSinais,
  criarPortaoTerminal,
  ehCancelamento,
  lancarSeCancelado,
  ligarSinal,
  sinalComTimeout,
} = await import("../supabase/functions/_shared/cancelamento.ts");
(globalThis as any).Deno = { env: { get: (k: string) => process.env[k] } };
const { executarFallbackTexto } = await import("../supabase/functions/_shared/router.ts");

/* ------------------------------------------------------- portão terminal */

test("terminal único: cancelled vence e nada sai depois (nem failed/completed)", () => {
  const p = criarPortaoTerminal();
  assert.equal(p.podeEmitir("agent.started"), true);
  assert.equal(p.podeEmitir("search.started"), true);
  assert.equal(p.podeEmitir("agent.cancelled"), true);
  assert.equal(p.terminal(), "agent.cancelled");
  // etapa tardia de ferramenta/fonte e terminais contraditórios: descartados
  assert.equal(p.podeEmitir("search.completed"), false);
  assert.equal(p.podeEmitir("agent.failed"), false);
  assert.equal(p.podeEmitir("agent.completed"), false);
  assert.equal(p.podeEmitir("agent.cancelled"), false);
  assert.equal(p.finalizado(), true);
});

test("terminal único: completed primeiro também fecha (cancelar depois não cria cancelled)", () => {
  const p = criarPortaoTerminal();
  assert.equal(p.podeEmitir("agent.completed"), true);
  assert.equal(p.podeEmitir("agent.cancelled"), false);
  assert.equal(p.terminal(), "agent.completed");
});

test("terminal único: waiting é terminal e failed depois é descartado", () => {
  const p = criarPortaoTerminal();
  assert.equal(p.podeEmitir("agent.waiting"), true);
  assert.equal(p.podeEmitir("agent.failed"), false);
});

/* ------------------------------------------------------------ sinais */

test("combinarSinais: abortar qualquer um aborta o combinado", () => {
  const a = new AbortController();
  const b = new AbortController();
  const combinado = combinarSinais(a.signal, b.signal);
  assert.equal(combinado.aborted, false);
  b.abort();
  assert.equal(combinado.aborted, true);
});

test("sinalComTimeout: cancelamento do cliente vence o timeout longo", () => {
  const ctl = new AbortController();
  const sinal = sinalComTimeout(ctl.signal, 60_000);
  ctl.abort();
  assert.equal(sinal.aborted, true);
  assert.equal(ehCancelamento(sinal.reason, ctl.signal), true);
});

test("ligarSinal: req.signal aborta o controlador da execução", () => {
  const req = new AbortController();
  const execucao = new AbortController();
  ligarSinal(execucao, req.signal);
  req.abort();
  assert.equal(execucao.signal.aborted, true);
  assert.throws(() => lancarSeCancelado(execucao.signal), /cancel|abort/i);
});

test("ehCancelamento: timeout da operação não é cancelamento do cliente", () => {
  const e = new Error("tempo esgotado");
  e.name = "TimeoutError";
  assert.equal(ehCancelamento(e, null), false);
});

/* ------------------------------------------------- fallback de texto */

test("fallback: cancelar no meio não tenta o próximo nem registra falha", async () => {
  const ctl = new AbortController();
  const tentados: string[] = [];
  const resultado = await executarFallbackTexto(
    [{ id: "modelo-a" }, { id: "modelo-b" }],
    async (cand: { id: string }) => {
      tentados.push(cand.id);
      ctl.abort(); // cliente cancelou durante o 1º candidato
      const e = new Error("abortado");
      e.name = "AbortError";
      throw e;
    },
    { sinal: ctl.signal },
  );
  assert.deepEqual(tentados, ["modelo-a"]);
  assert.equal(resultado.motivoFinal, "cancelado");
  assert.equal(resultado.texto, null);
  assert.deepEqual(resultado.tentativas, []); // interrompido não é falha de saúde
});

test("fallback: texto tardio após cancelar é descartado", async () => {
  const ctl = new AbortController();
  const resultado = await executarFallbackTexto(
    [{ id: "modelo-a" }],
    async () => {
      ctl.abort();
      return { texto: "resposta tardia completa e válida", finishReason: "stop" };
    },
    { sinal: ctl.signal },
  );
  assert.equal(resultado.motivoFinal, "cancelado");
  assert.equal(resultado.texto, null);
});

test("fallback: já cancelado nem começa", async () => {
  const ctl = new AbortController();
  ctl.abort();
  let chamou = false;
  const resultado = await executarFallbackTexto(
    [{ id: "modelo-a" }],
    async () => { chamou = true; return { texto: "oi", finishReason: "stop" }; },
    { sinal: ctl.signal },
  );
  assert.equal(chamou, false);
  assert.equal(resultado.motivoFinal, "cancelado");
});

/* ------------------------------------------- contrato no código do chat */

test("chat: req.signal ligado, ferramentas com sinal e entregas diretas guardadas", () => {
  const chat = readFileSync(new URL("../supabase/functions/chat/index.ts", import.meta.url), "utf8");
  assert.match(chat, /ligarSinal\(ctrlExecucao, req\.signal\)/);
  assert.match(chat, /criarPortaoTerminal\(\)/);
  // toda chamada de ferramenta passa o sinal da execução
  const chamadas = chat.match(/callTool\([^)]*\)/g) ?? [];
  assert.ok(chamadas.length >= 5);
  for (const c of chamadas) {
    if (c.startsWith("callTool(tool: DetectedTool")) continue; // assinatura
    assert.match(c, /sinal/, `callTool sem sinal: ${c}`);
  }
  // nenhum fetch de ferramenta só com timeout (sem o sinal da execução)
  assert.doesNotMatch(chat, /AbortSignal\.timeout\(/);
  // entrega direta tardia é barrada antes do quadro
  assert.match(chat, /Ferramenta\/resposta direta terminou tarde/);
});

test("agent/agent-exec: sinal do cliente combinado com timeout e 499 cancelado", () => {
  for (const nome of ["agent", "agent-exec"]) {
    const src = readFileSync(new URL(`../supabase/functions/${nome}/index.ts`, import.meta.url), "utf8");
    assert.match(src, /sinalComTimeout\(req\.signal/);
    assert.match(src, /499/);
    assert.match(src, /codigo: "cancelado"/);
  }
});
