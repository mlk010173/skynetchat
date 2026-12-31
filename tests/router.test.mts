// Testes do roteador de modelos (supabase/functions/_shared/router.ts).
// Rodar: node --test tests/router.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";

// O router lê Deno.env; no Node, um stub mínimo resolve.
(globalThis as any).Deno = { env: { get: (k: string) => process.env[k] } };
process.env.OPENAI_API_KEY = "chave-de-teste";
delete process.env.SKYNET_HEDGE_MS;
delete process.env.SKYNET_MODEL_TIMEOUT_MS;

const router = await import("../supabase/functions/_shared/router.ts");

const svcSemSaude = {
  from: () => ({ select: () => ({ limit: async () => ({ data: [] }) }) }),
};

function catalogo(modelos: { id: string; tier: string; priority?: number }[]) {
  process.env.SKYNET_CATALOG = JSON.stringify(
    modelos.map((m, i) => ({ provider: "primary", priority: i, ...m })),
  );
}

test("hedge/timeout/orçamento/ócio nos valores combinados", () => {
  assert.equal(router.hedgeMs("rapido"), 2500);
  assert.equal(router.hedgeMs("equilibrado"), 2500);
  assert.equal(router.hedgeMs("potente"), 4000);
  assert.equal(router.hedgeMs("raciocinio"), 4000);
  assert.equal(router.timeoutMs(), 8000); // deadline até o 1º token
  assert.equal(router.orcamentoMs(), 25000);
  assert.equal(router.ocioStreamMs(), 15000);
});

test("rápido: saudáveis abrem; reserva (bolt/lightning/qwen/kimi/glm) nunca na cabeça", async () => {
  catalogo([
    { id: "acme/kimi-k2", tier: "rapido" },
    { id: "acme/glm-4", tier: "rapido" },
    { id: "acme/qwen4-35b", tier: "rapido" },
    { id: "acme/lightning-1", tier: "rapido" },
    { id: "acme/bolt-1", tier: "rapido" },
    { id: "acme/laguna-xs-2.1", tier: "equilibrado" },
    { id: "acme/neutro-rapido", tier: "rapido" },
  ]);
  const { fila } = await router.pickChain(svcSemSaude, "auto", { rapido: true });
  assert.deepEqual(
    fila.slice(0, 2).map((m: any) => m.id),
    ["acme/laguna-xs-2.1", "acme/neutro-rapido"],
  );
  assert.ok(fila.slice(2).every((m: any) => router.ehReserva(m.id)));
});

test("equilibrado: super-vl/laguna abrem; forte: ultra-550b e nano-omni na frente", async () => {
  catalogo([
    { id: "acme/neutro-eq", tier: "equilibrado" },
    { id: "acme/super-vl-1", tier: "equilibrado" },
    { id: "acme/laguna-1", tier: "equilibrado" },
  ]);
  let rota = await router.pickChain(svcSemSaude, "auto");
  assert.deepEqual(rota.fila.slice(0, 2).map((m: any) => m.id), ["acme/super-vl-1", "acme/laguna-1"]);

  catalogo([
    { id: "acme/neutro-pot", tier: "potente" },
    { id: "acme/nano-omni-1", tier: "raciocinio" },
    { id: "acme/ultra-550b", tier: "potente" },
    { id: "acme/bolt-1", tier: "rapido" },
  ]);
  rota = await router.pickChain(svcSemSaude, "auto", { forte: true });
  assert.deepEqual(rota.fila.slice(0, 2).map((m: any) => m.id), ["acme/ultra-550b", "acme/nano-omni-1"]);
  assert.equal(rota.fila[rota.fila.length - 1].id, "acme/bolt-1");
});

test("falhos de 2026-12-30 (step/minimax/bolt/lightning/qwen) atrás de modelo neutro", async () => {
  catalogo([
    { id: "acme/step-5", tier: "rapido" },
    { id: "acme/minimax-m1", tier: "rapido" },
    { id: "acme/bolt-1", tier: "rapido" },
    { id: "acme/lightning-1", tier: "rapido" },
    { id: "acme/qwen4-35b", tier: "rapido" },
    { id: "acme/neutro-a", tier: "rapido" },
    { id: "acme/neutro-b", tier: "rapido" },
  ]);
  const { fila } = await router.pickChain(svcSemSaude, "auto", { rapido: true });
  assert.deepEqual(fila.slice(0, 2).map((m: any) => m.id), ["acme/neutro-a", "acme/neutro-b"]);
});

// svc com model_health em memória (+ limpar o cache de saúde de 3s do router)
function svcComSaude(rows: any[]) {
  const mapa = new Map(rows.map((r) => [r.model_id, r]));
  return {
    from: () => ({
      select: () => ({
        eq: (_c: string, id: string) => ({ maybeSingle: async () => ({ data: mapa.get(id) ?? null }) }),
        limit: async () => ({ data: [...mapa.values()] }),
      }),
      upsert: async (v: any) => { mapa.set(v.model_id, { ...mapa.get(v.model_id), ...v }); return {}; },
    }),
  };
}
async function limparCacheSaude(svc: any) {
  await router.registrar(svc, "acme/limpa-cache", true, 1);
}

test("saúde medida reabilita reserva e derruba saudável do prior (sem hardcode cego)", async () => {
  catalogo([
    { id: "acme/bolt-1", tier: "rapido" },
    { id: "acme/neutro-a", tier: "rapido" },
  ]);
  const svc = svcComSaude([
    { model_id: "acme/bolt-1", ok: 90, fail: 10, avg_ms: 1000, cooldown_until: null, last_error: null },
  ]);
  await limparCacheSaude(svc);
  const { fila } = await router.pickChain(svc, "auto", { rapido: true });
  assert.equal(fila[0].id, "acme/bolt-1"); // 90% medido vence o prior -40

  catalogo([
    { id: "acme/ultra-550b", tier: "potente" },
    { id: "acme/neutro-pot", tier: "potente" },
  ]);
  const svc2 = svcComSaude([
    { model_id: "acme/ultra-550b", ok: 10, fail: 90, avg_ms: 9000, cooldown_until: null, last_error: "x" },
  ]);
  await limparCacheSaude(svc2);
  const rota2 = await router.pickChain(svc2, "auto", { forte: true });
  assert.equal(rota2.fila[0].id, "acme/neutro-pot"); // 10% medido derruba o prior +40
  await limparCacheSaude(svcSemSaudeCompat());
});

function svcSemSaudeCompat() {
  return svcComSaude([]);
}

test("ordenarPorSaude: catálogo com ordem velha do secret sai com saudáveis na frente", () => {
  // ordem atual de /models em 2026-12-30 (secret antigo)
  const velha = [
    "moonshotai/kimi-k3.1-pro", "nvidia/nemotron-3-ultra-550b-a55b", "stepfun-ai/step-5-preview",
    "z-ai/glm-5.3-flash", "nvidia/nemotron-3.5-super-vl-120b-a12b", "minimaxai/minimax-m3.1-flash",
    "poolside/laguna-xs-2.1", "qwen/qwen4-35b-a3b", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    "nvidia/nemotron-3.5-lightning-30b-a3b", "nvidia/nemotron-3.5-bolt-e4b",
  ].map((id, i) => ({ id, provider: "primary", label: id, tier: "equilibrado" as const, priority: i }));
  const ordenado = router.ordenarPorSaude(velha, new Map()).map((m: any) => m.id);
  assert.deepEqual(ordenado.slice(0, 4), [
    "nvidia/nemotron-3-ultra-550b-a55b",
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "poolside/laguna-xs-2.1",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  ]);
  assert.ok(ordenado.slice(4).every((id: string) => router.ehReserva(id)));
});

test("chat auto com secret antigo: fila abre com saudável no curto e no longo", async () => {
  // ordem/tiers do catálogo em produção em 2026-12-30 (secret não atualizado)
  catalogo([
    { id: "moonshotai/kimi-k3.1-pro", tier: "potente" },
    { id: "nvidia/nemotron-3-ultra-550b-a55b", tier: "potente" },
    { id: "stepfun-ai/step-5-preview", tier: "potente" },
    { id: "z-ai/glm-5.3-flash", tier: "equilibrado" },
    { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", tier: "equilibrado" },
    { id: "minimaxai/minimax-m3.1-flash", tier: "equilibrado" },
    { id: "poolside/laguna-xs-2.1", tier: "equilibrado" },
    { id: "qwen/qwen4-35b-a3b", tier: "equilibrado" },
    { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", tier: "raciocinio" },
    { id: "nvidia/nemotron-3.5-lightning-30b-a3b", tier: "rapido" },
    { id: "nvidia/nemotron-3.5-bolt-e4b", tier: "rapido" },
  ]);
  const svc = svcComSaude([]);
  await limparCacheSaude(svc);
  const curto = await router.pickChain(svc, "auto", { rapido: true });
  assert.deepEqual(curto.fila.slice(0, 4).map((m: any) => m.id), [
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "poolside/laguna-xs-2.1",
    "nvidia/nemotron-3-ultra-550b-a55b",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  ]);
  const longo = await router.pickChain(svc, "auto", { forte: true });
  assert.deepEqual(longo.fila.slice(0, 4).map((m: any) => m.id), [
    "nvidia/nemotron-3-ultra-550b-a55b",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "poolside/laguna-xs-2.1",
  ]);
});

test("candidatosFallbackTexto: exclui quem falhou e acha saudável fora da fila", async () => {
  catalogo([
    { id: "acme/kimi-k2", tier: "potente" },
    { id: "acme/bolt-1", tier: "rapido" },
    { id: "acme/lightning-1", tier: "rapido" },
    { id: "acme/laguna-1", tier: "equilibrado" },
    { id: "acme/ultra-550b", tier: "potente" },
  ]);
  const svc = svcComSaude([]);
  await limparCacheSaude(svc);
  const cands = await router.candidatosFallbackTexto(svc, ["acme/bolt-1", "acme/lightning-1"]);
  assert.deepEqual(cands.map((m: any) => m.id), ["acme/ultra-550b", "acme/laguna-1", "acme/kimi-k2"]);
});

test("avaliarTextoFinal: vazio, só-raciocínio, truncado e respostas boas", () => {
  assert.equal(router.avaliarTextoFinal({ texto: "" }).motivo, "vazio");
  assert.equal(router.avaliarTextoFinal({ texto: "  ", raciocinio: true }).motivo, "so-raciocinio");
  // lightning 2026-12-30: truncou em "pr"
  assert.equal(router.avaliarTextoFinal({ texto: "pr", finishReason: "length" }).motivo, "truncado");
  assert.equal(router.avaliarTextoFinal({ texto: "pr", cortado: true }).motivo, "truncado");
  assert.equal(router.avaliarTextoFinal({ texto: "Sim", cortado: true }).motivo, "truncado");
  // boas: curta com stop, curta pontuada cortada, longa cortada no teto
  assert.ok(router.avaliarTextoFinal({ texto: "Sim.", finishReason: "stop" }).ok);
  assert.ok(router.avaliarTextoFinal({ texto: "42", finishReason: "stop" }).ok);
  assert.ok(router.avaliarTextoFinal({ texto: "Sim.", cortado: true }).ok);
  assert.ok(router.avaliarTextoFinal({
    texto: "Resposta substantiva que bateu no teto de saída mas já entrega o conteúdo principal ao usuário.",
    finishReason: "length",
  }).ok);
});

test("avaliarTextoFinal: eco da chamada em JSON não é resposta (produção 2026-12-31)", () => {
  // as duas variantes persistidas como resposta no reteste logado
  for (const eco of [
    '{\n  "name": "calcular",\n  "arguments: {\n    "expressao": "10/0"\n  }\n}',
    '{"name":"calcular","arguments":{"expressao":"10/0"}}',
    '{\n  "expressao": "10/0"\n}',
    '```json\n{"tool":"calcular","args":{"expressao":"10/0"}}\n```',
    // pesquisa reproduzida 2026-12-31
    '{"acao": "buscar", "consulta": "último jogo do Flamengo resultado placar 2026"}',
    '{"consulta": "notícias de hoje"}',
  ]) {
    const a = router.avaliarTextoFinal({ texto: eco, finishReason: "stop" });
    assert.equal(a.ok, false, eco);
    assert.equal(a.motivo, "json-ferramenta", eco);
  }
  // JSON legítimo e texto que cita JSON seguem válidos
  assert.ok(router.avaliarTextoFinal({ texto: '{"cidade":"Vitória","temp":30}', finishReason: "stop" }).ok);
  assert.ok(router.avaliarTextoFinal({ texto: 'O resultado é {"expressao":"10/0"} não definido.', finishReason: "stop" }).ok);
  assert.ok(router.avaliarTextoFinal({ texto: "Divisão por zero não é definida.", finishReason: "stop" }).ok);
});

const cand = (id: string) => ({ id });
const rapido = { timeoutPorCandidatoMs: 40, orcamentoTotalMs: 500 };

test("fallback de texto: eco em JSON cai para o saudável e nunca vira parcial", async () => {
  const eco = async () => ({ texto: '{"name":"calcular","arguments":{"expressao":"10/0"}}', finishReason: "stop" });
  const r = await router.executarFallbackTexto(
    [cand("acme/bolt-1"), cand("acme/ultra-550b")],
    async (c: any) => (c.id.includes("bolt") ? eco() : { texto: "Divisão por zero não é definida.", finishReason: "stop" }),
    rapido,
  );
  assert.equal(r.motivoFinal, "ok");
  assert.equal(r.texto, "Divisão por zero não é definida.");
  const soEco = await router.executarFallbackTexto([cand("acme/bolt-1")], eco, rapido);
  assert.equal(soEco.texto, null);
  assert.equal(soEco.motivoFinal, "sem-texto");
});

test("fallback de texto: só-raciocínio, vazio e truncado caem para o saudável", async () => {
  const saudavel = async () => ({ texto: "Resposta final completa.", finishReason: "stop" });
  for (const falha of [
    async () => ({ texto: "", raciocinio: true }),
    async () => ({ texto: "" }),
    async () => ({ texto: "pr", finishReason: "length" }),
  ]) {
    const r = await router.executarFallbackTexto(
      [cand("acme/bolt-1"), cand("acme/ultra-550b")],
      async (c: any, ms: number) => (c.id.includes("bolt") ? falha() : saudavel()),
      rapido,
    );
    assert.equal(r.motivoFinal, "ok");
    assert.equal(r.modelo, "acme/ultra-550b");
    assert.equal(r.texto, "Resposta final completa.");
    assert.equal(r.tentativas.length, 2);
    assert.equal(r.tentativas[0].ok, false);
  }
});

test("fallback de texto: timeout da conferência não mata o próximo nem o parcial bom", async () => {
  const t0 = Date.now();
  const r = await router.executarFallbackTexto(
    [cand("acme/lento"), cand("acme/ultra-550b")],
    async (c: any) => {
      if (c.id.includes("lento")) await new Promise((res) => setTimeout(res, 300));
      return { texto: "Resposta do saudável.", finishReason: "stop" };
    },
    rapido,
  );
  assert.equal(r.modelo, "acme/ultra-550b");
  assert.deepEqual(r.tentativas.map((t: any) => t.motivo), ["timeout", "ok"]);
  assert.ok(Date.now() - t0 < 250, "timeout de um candidato não espera a fila inteira");

  // erro HTTP de um candidato também só passa para o próximo
  const r2 = await router.executarFallbackTexto(
    [cand("acme/quebrado"), cand("acme/laguna-1")],
    async (c: any) => {
      if (c.id.includes("quebrado")) throw new Error("HTTP 500");
      return { texto: "Texto final.", finishReason: "stop" };
    },
    rapido,
  );
  assert.equal(r2.modelo, "acme/laguna-1");
  assert.deepEqual(r2.tentativas.map((t: any) => t.motivo), ["erro", "ok"]);

  // parcial bom já obtido sobrevive a timeout/vazio dos candidatos
  const parcial = "Parcial substantivo já obtido do stream antes do corte.";
  const r3 = await router.executarFallbackTexto(
    [cand("acme/lento"), cand("acme/vazio")],
    async (c: any) => {
      if (c.id.includes("lento")) await new Promise((res) => setTimeout(res, 300));
      return { texto: "" };
    },
    { ...rapido, parcialInicial: parcial },
  );
  assert.equal(r3.motivoFinal, "parcial");
  assert.equal(r3.texto, parcial);
});

test("fallback de texto: todos falham mantém o maior parcial; nada de texto = sem-texto", async () => {
  const r = await router.executarFallbackTexto(
    [cand("acme/lightning-1"), cand("acme/bolt-1")],
    async (c: any) => c.id.includes("lightning")
      ? { texto: "resposta cortada no meio", finishReason: "length" }
      : { texto: "", raciocinio: true },
    { ...rapido, parcialInicial: "pr" },
  );
  assert.equal(r.motivoFinal, "parcial");
  assert.equal(r.texto, "resposta cortada no meio");
  assert.equal(r.modelo, "acme/lightning-1");

  const r2 = await router.executarFallbackTexto(
    [cand("acme/bolt-1")],
    async () => ({ texto: "", raciocinio: true }),
    rapido,
  );
  assert.equal(r2.motivoFinal, "sem-texto");
  assert.equal(r2.texto, null);
});

test("cooldown por falhas consecutivas: 30s/120s/600s e reset no sucesso", async () => {
  let row: any = null;
  const svc = {
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: row }) }),
        limit: async () => ({ data: row ? [row] : [] }),
      }),
      upsert: async (v: any) => { row = { ...row, ...v }; return {}; },
    }),
  };
  const esperaCooldown = async (segundos: number) => {
    const antes = Date.now();
    await router.registrar(svc, "acme/bolt-1", false, 100, "HTTP 500");
    const delta = new Date(row.cooldown_until).getTime() - antes;
    assert.ok(Math.abs(delta - segundos * 1000) < 2000, `esperava ~${segundos}s, veio ${delta}ms`);
  };

  await esperaCooldown(30); // 1ª falha seguida
  await esperaCooldown(120); // 2ª
  await esperaCooldown(600); // 3ª
  await esperaCooldown(600); // 4ª continua no teto

  await router.registrar(svc, "acme/bolt-1", true, 900);
  assert.equal(row.cooldown_until, null);
  assert.equal(row.last_error, null);
  assert.equal(row.avg_ms, 900);

  await esperaCooldown(30); // contador zerou no sucesso: volta ao degrau inicial
  assert.equal(row.ok, 1);
  assert.equal(row.fail, 5); // fail cumulativo continua alimentando a taxa
});
