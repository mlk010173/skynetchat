// Testes do Agent Core (supabase/functions/_shared/agent-core/).
// Rodar: node --test tests/agent-core.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";

import { normalizarModo, orcamentoDoModo } from "../supabase/functions/_shared/agent-core/modos.ts";
import { classificarIntencao, planejar } from "../supabase/functions/_shared/agent-core/orquestrador.ts";
import {
  backoffMs,
  CircuitBreaker,
  comRetry,
  comTimeout,
  ErroTimeout,
  executarComFallback,
  LimitadorConcorrencia,
  RegistroModelos,
} from "../supabase/functions/_shared/agent-core/roteador-modelos.ts";
import {
  criarProvedorNvidia,
  criarProvedorPollinations,
  criarProvedorPreparado,
} from "../supabase/functions/_shared/agent-core/provedores.ts";

// ------------------------------------------------------------------ modos
test("modo: aliases normalizam e desconhecido/ausente vira automático", () => {
  assert.equal(normalizarModo("leve"), "leve");
  assert.equal(normalizarModo("RÁPIDO"), "leve");
  assert.equal(normalizarModo("máximo"), "maximo");
  assert.equal(normalizarModo("melhor"), "maximo");
  assert.equal(normalizarModo("auto"), "automatico");
  assert.equal(normalizarModo(undefined), "automatico");
  assert.equal(normalizarModo("qualquer-coisa"), "automatico");
  assert.equal(normalizarModo(42), "automatico");
});

test("modo: orçamento mapeia tiers/etapas/ferramentas/revisão", () => {
  const leve = orcamentoDoModo("leve");
  assert.equal(leve.tiersPreferidos[0], "rapido");
  assert.equal(leve.revisao, "nenhuma");
  assert.ok(leve.maxEtapas < orcamentoDoModo("maximo").maxEtapas);

  const maximo = orcamentoDoModo("maximo");
  assert.equal(maximo.tiersPreferidos[0], "raciocinio");
  assert.equal(maximo.revisao, "completa");
  assert.equal(maximo.comecarForte, true);

  // automático se adapta à complexidade
  assert.equal(orcamentoDoModo("automatico", 0.1).comecarLeve, true);
  assert.equal(orcamentoDoModo("automatico", 0.9).comecarForte, true);
  assert.equal(orcamentoDoModo("automatico", 0.9).revisao, "completa");
});

// ------------------------------------------------------------- orquestrador
test("classificação: código, pesquisa, mídia, cálculo e conversa", () => {
  assert.equal(classificarIntencao("corrige esse bug na função de login").intencao, "codigo");
  assert.equal(classificarIntencao("corrige esse bug na função de login").agente, "programador");
  assert.equal(classificarIntencao("pesquisa as notícias de hoje sobre IA").intencao, "pesquisa_web");
  assert.equal(classificarIntencao("gera uma imagem de um robô na praia").intencao, "midia");
  assert.equal(classificarIntencao("quanto é 15% de 240? calcula aí").intencao, "calculo");
  assert.equal(classificarIntencao("oi, tudo bem?").intencao, "conversa");
  assert.equal(classificarIntencao("oi, tudo bem?").especialidade, "rapido");
});

test("classificação: ferramenta detectada vira sinal e entra nas sugestões", () => {
  const c = classificarIntencao("e aí?", { ferramentasDetectadas: ["clima"] });
  assert.equal(c.intencao, "acao_ferramenta");
  assert.ok(c.ferramentasSugeridas.includes("clima"));
  assert.ok(c.sinais.some((s) => s.includes("clima")));
});

test("plano: leve corta etapas/revisão, máximo inclui revisão completa", () => {
  const pedido = "analisa e compara os planos, passo a passo, detalhado";
  const leve = planejar(pedido, { modo: "leve" });
  assert.equal(leve.modo, "leve");
  assert.ok(leve.etapas.length <= leve.orcamento.maxEtapas);
  assert.ok(!leve.etapas.some((e) => e.tipo === "revisar"));

  const maximo = planejar(pedido, { modo: "maximo" });
  assert.ok(maximo.etapas.some((e) => e.id === "revisar"));
  assert.equal(maximo.classificacao.intencao, "analise");

  // sem modo: automático (compatibilidade com clientes antigos)
  assert.equal(planejar("oi").modo, "automatico");
});

// ---------------------------------------------------------- registro/seleção
function registroBase() {
  const r = new RegistroModelos();
  r.sincronizarCatalogo([
    { id: "acme/bolt-1", provider: "primary", label: "bolt", tier: "rapido", priority: 0 },
    { id: "acme/neutro-eq", provider: "primary", label: "eq", tier: "equilibrado", priority: 1 },
    { id: "acme/ultra-550b", provider: "primary", label: "ultra", tier: "potente", priority: 2 },
    { id: "acme/coder-x", provider: "primary", label: "coder", tier: "equilibrado", priority: 3 },
  ]);
  return r;
}

test("seleção por modo: leve abre com rápido, máximo abre com forte", () => {
  const r = registroBase();
  assert.equal(r.selecionar({ modo: "leve" })[0].id, "acme/bolt-1");
  assert.equal(r.selecionar({ modo: "maximo" })[0].id, "acme/ultra-550b");
});

test("seleção por especialidade e manual abrindo a fila", () => {
  const r = registroBase();
  assert.equal(r.selecionar({ especialidade: "codigo" })[0].id, "acme/coder-x");
  const manual = r.selecionar({ manual: "acme/neutro-eq", modo: "maximo" });
  assert.equal(manual[0].id, "acme/neutro-eq");
  assert.ok(manual.length > 1); // resto continua como rede de segurança
});

test("registro dinâmico: modelo que sai do catálogo sai da seleção", () => {
  const r = registroBase();
  r.sincronizarCatalogo([
    { id: "acme/bolt-1", provider: "primary", label: "bolt", tier: "rapido", priority: 0 },
  ]);
  assert.deepEqual(r.selecionar().map((m) => m.id), ["acme/bolt-1"]);
});

// ------------------------------------------------------------- circuit breaker
test("circuit breaker: abre no limiar, meio-aberto prova uma vez, sucesso fecha", () => {
  let agora = 0;
  const cb = new CircuitBreaker({ limiarFalhas: 3, janelaAbertoMs: 30_000, agora: () => agora });
  assert.equal(cb.estado, "fechado");
  cb.falha(); cb.falha();
  assert.equal(cb.estado, "fechado");
  cb.falha();
  assert.equal(cb.estado, "aberto");
  assert.equal(cb.permite(), false);

  agora += 30_001;
  assert.equal(cb.estado, "meio-aberto");
  assert.equal(cb.permite(), true); // uma prova
  assert.equal(cb.permite(), false); // segunda simultânea não
  cb.sucesso();
  assert.equal(cb.estado, "fechado");
  assert.equal(cb.falhas, 0);
});

test("seleção exclui circuito aberto; se todos abertos, devolve todos", () => {
  const r = registroBase();
  for (let i = 0; i < 3; i++) r.registrarResultado("acme/bolt-1", false, 100, "HTTP 500");
  assert.ok(!r.selecionar({ modo: "leve" }).some((m) => m.id === "acme/bolt-1"));

  for (const m of r.listar()) {
    for (let i = 0; i < 3; i++) r.registrarResultado(m.id, false, 100, "HTTP 500");
  }
  assert.ok(r.selecionar().length > 0); // melhor tentar do que calar
});

// ------------------------------------------------------------------ retry
test("backoff exponencial com teto e jitter determinístico", () => {
  const semJitter = { baseMs: 100, tetoMs: 1_000, aleatorio: () => 0 };
  assert.equal(backoffMs(1, semJitter), 100);
  assert.equal(backoffMs(2, semJitter), 200);
  assert.equal(backoffMs(3, semJitter), 400);
  assert.equal(backoffMs(10, semJitter), 1_000); // teto
});

test("retry: repete erro repetível com backoff e desiste no não repetível", async () => {
  const esperas: number[] = [];
  const dormir = async (ms: number) => { esperas.push(ms); };
  let chamadas = 0;
  const valor = await comRetry(
    async () => {
      chamadas++;
      if (chamadas < 3) throw Object.assign(new Error("HTTP 503"), { status: 503 });
      return "ok";
    },
    { tentativas: 3, baseMs: 100, aleatorio: () => 0, dormir },
  );
  assert.equal(valor, "ok");
  assert.deepEqual(esperas, [100, 200]);

  chamadas = 0;
  await assert.rejects(
    comRetry(
      async () => { chamadas++; throw Object.assign(new Error("HTTP 400"), { status: 400 }); },
      { tentativas: 3, dormir },
    ),
    /400/,
  );
  assert.equal(chamadas, 1); // 400 não repete
});

test("timeout aborta e vira erro repetível", async () => {
  await assert.rejects(
    comTimeout(() => new Promise(() => {}), 20),
    (e: any) => e instanceof ErroTimeout,
  );
});

// ------------------------------------------------------------- fallback
test("fallback simulado: primeiro falha, segundo responde e saúde registra", async () => {
  const r = registroBase();
  const candidatos = r.selecionar({ modo: "leve" });
  const resultado = await executarComFallback(
    r,
    candidatos,
    async (modelo) => {
      if (modelo.id === candidatos[0].id) {
        throw Object.assign(new Error("HTTP 500"), { status: 500 });
      }
      return `resposta de ${modelo.id}`;
    },
    { tentativas: 1, timeoutMs: 1_000 },
  );
  assert.equal(resultado.modelo.id, candidatos[1].id);
  assert.deepEqual(resultado.tentativas, [candidatos[0].id, candidatos[1].id]);
  assert.equal(r.saudeDe(candidatos[0].id).fail, 1);
  assert.equal(r.saudeDe(candidatos[1].id).ok, 1);
  assert.ok(r.saudeDe(candidatos[1].id).latenciaMs >= 0);
});

test("fallback: todos falham → lança o último erro", async () => {
  const r = registroBase();
  await assert.rejects(
    executarComFallback(
      r,
      r.selecionar({ modo: "leve" }),
      async () => { throw Object.assign(new Error("HTTP 502"), { status: 502 }); },
      { tentativas: 1 },
    ),
    /502/,
  );
});

// ------------------------------------------------------------- concorrência
test("limitador de concorrência nunca passa do teto", async () => {
  const lim = new LimitadorConcorrencia(2);
  let ativos = 0;
  let pico = 0;
  const tarefa = () =>
    lim.executar(async () => {
      ativos++;
      pico = Math.max(pico, ativos);
      await new Promise((res) => setTimeout(res, 15));
      ativos--;
    });
  await Promise.all([tarefa(), tarefa(), tarefa(), tarefa(), tarefa()]);
  assert.equal(pico, 2);
});

// ------------------------------------------------------------- provedores
function fetchFake(resposta: unknown, status = 200) {
  const chamadas: { url: string; init: any }[] = [];
  const fn = async (url: string, init: any) => {
    chamadas.push({ url, init });
    return {
      ok: status < 300,
      status,
      json: async () => resposta,
      text: async () => JSON.stringify(resposta),
    };
  };
  return { fn: fn as any, chamadas };
}

test("provedor NVIDIA: chama chat/completions com Bearer e lê o texto", async () => {
  const { fn, chamadas } = fetchFake({
    model: "meta/llama-x",
    choices: [{ message: { content: "olá" } }],
    usage: { prompt_tokens: 3, completion_tokens: 1 },
  });
  const nvidia = criarProvedorNvidia("chave-de-teste", fn);
  assert.equal(nvidia.disponivel(), true);
  const r = await nvidia.completar({ modelo: "meta/llama-x", mensagens: [{ role: "user", content: "oi" }] });
  assert.equal(r.texto, "olá");
  assert.equal(r.uso?.tokensEntrada, 3);
  assert.match(chamadas[0].url, /integrate\.api\.nvidia\.com\/v1\/chat\/completions$/);
  assert.equal(chamadas[0].init.headers.Authorization, "Bearer chave-de-teste");

  assert.equal(criarProvedorNvidia(undefined, fn).disponivel(), false);
});

test("provedor Pollinations: disponível sem chave; erro HTTP vira ErroProvedor com status", async () => {
  const ok = fetchFake({ choices: [{ message: { content: "oi" } }] });
  const pollinations = criarProvedorPollinations(ok.fn);
  assert.equal(pollinations.disponivel(), true);
  assert.equal(
    (await pollinations.completar({ modelo: "openai", mensagens: [{ role: "user", content: "oi" }] })).texto,
    "oi",
  );
  assert.ok(!("Authorization" in ok.chamadas[0].init.headers));

  const ruim = fetchFake({ erro: "limite" }, 429);
  await assert.rejects(
    criarProvedorPollinations(ruim.fn).completar({ modelo: "openai", mensagens: [] }),
    (e: any) => e.status === 429,
  );
});

test("provedores preparados: sem credencial ficam indisponíveis, sem inventar chave", async () => {
  const semEnv = () => undefined;
  assert.equal(criarProvedorPreparado("groq", semEnv).disponivel(), false);
  assert.equal(criarProvedorPreparado("anthropic", semEnv).disponivel(), false);
  await assert.rejects(
    criarProvedorPreparado("anthropic", semEnv).completar({ modelo: "x", mensagens: [] }),
    /preparado mas sem adaptador/,
  );
  const comChave = criarProvedorPreparado("groq", (nome) => (nome === "GROQ_API_KEY" ? "k" : undefined));
  assert.equal(comChave.disponivel(), true);
});

// ------------------------------------------- integração com o router existente
test("pickChain respeita modo leve/máximo e mantém automático sem modo", async () => {
  (globalThis as any).Deno = { env: { get: (k: string) => process.env[k] } };
  process.env.OPENAI_API_KEY = "chave-de-teste";
  process.env.SKYNET_CATALOG = JSON.stringify([
    { id: "acme/bolt-1", provider: "primary", tier: "rapido", priority: 0 },
    { id: "acme/neutro-eq", provider: "primary", tier: "equilibrado", priority: 1 },
    { id: "acme/ultra-550b", provider: "primary", tier: "potente", priority: 2 },
  ]);
  const router = await import("../supabase/functions/_shared/router.ts");
  const svc = { from: () => ({ select: () => ({ order: () => ({ limit: async () => ({ data: [] }) }) }) }) };

  const leve = await router.pickChain(svc, "auto", { modo: "leve" });
  assert.equal(leve.modo, "leve");
  // leve abre com tier leve, mas bolt é reserva (só raciocínio, verificado
  // em 2026-12-30): não abre a fila nem no modo leve
  assert.equal(leve.fila[0].id, "acme/neutro-eq");
  assert.ok(leve.fila.findIndex((m: any) => m.id === "acme/bolt-1") > 0);

  const maximo = await router.pickChain(svc, "auto", { modo: "maximo" });
  assert.equal(maximo.modo, "maximo");
  assert.equal(maximo.fila[0].id, "acme/ultra-550b");

  const semModo = await router.pickChain(svc, "auto");
  assert.equal(semModo.modo, "automatico");
  assert.ok(semModo.fila.length > 0);
});
