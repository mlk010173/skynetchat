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

test("rápido: bolt → lightning → qwen 35b, kimi/glm nunca na cabeça", async () => {
  catalogo([
    { id: "acme/kimi-k2", tier: "rapido" },
    { id: "acme/glm-4", tier: "rapido" },
    { id: "acme/qwen3-35b", tier: "rapido" },
    { id: "acme/lightning-1", tier: "rapido" },
    { id: "acme/bolt-1", tier: "rapido" },
  ]);
  const { fila } = await router.pickChain(svcSemSaude, "auto", { rapido: true });
  assert.deepEqual(
    fila.slice(0, 3).map((m: any) => m.id),
    ["acme/bolt-1", "acme/lightning-1", "acme/qwen3-35b"],
  );
});

test("equilibrado: super-vl abre; potente: ultra-550b abre no modo forte", async () => {
  catalogo([
    { id: "acme/neutro-eq", tier: "equilibrado" },
    { id: "acme/super-vl-1", tier: "equilibrado" },
  ]);
  let rota = await router.pickChain(svcSemSaude, "auto");
  assert.equal(rota.fila[0].id, "acme/super-vl-1");

  catalogo([
    { id: "acme/neutro-pot", tier: "potente" },
    { id: "acme/ultra-550b", tier: "potente" },
    { id: "acme/bolt-1", tier: "rapido" },
  ]);
  rota = await router.pickChain(svcSemSaude, "auto", { forte: true });
  assert.equal(rota.fila[0].id, "acme/ultra-550b");
});

test("step-5, laguna e minimax rebaixados atrás de modelo neutro", async () => {
  catalogo([
    { id: "acme/step-5", tier: "rapido" },
    { id: "acme/laguna-1", tier: "rapido" },
    { id: "acme/minimax-m1", tier: "rapido" },
    { id: "acme/neutro-a", tier: "rapido" },
    { id: "acme/neutro-b", tier: "rapido" },
  ]);
  const { fila } = await router.pickChain(svcSemSaude, "auto", { rapido: true });
  assert.deepEqual(fila.slice(0, 2).map((m: any) => m.id), ["acme/neutro-a", "acme/neutro-b"]);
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
