// Frente backend 7/10: e-mail/Gmail refresh/Resend fallback/conectores
// rate-limit e erros. MOCK ROTULADO: nenhuma chamada real a Google,
// Resend ou provedores — fetch injetado em tudo.
// Rodar: node --test tests/backend7-email-conectores.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

(globalThis as any).Deno = { env: { get: (k: string) => process.env[k] } };
const gmail = await import("../supabase/functions/_shared/gmail.ts");
const conectores = await import("../supabase/functions/_shared/conectores-publicos.ts");
const resend = await import("../supabase/functions/_shared/resend.ts");

const resp = (status: number, body: any, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const cfgTrio = { accessToken: "access-fixo", refreshToken: "r-teste", clientId: "c-teste", clientSecret: "s-teste" };

test("gmail: refresh quebrado cai p/ access token fixo presente", async () => {
  const c = gmail.criarClienteGmail(cfgTrio, {
    fetchFn: (async (url: string, opts: any) => {
      if (String(url).includes("oauth2")) return resp(400, { error: "invalid_grant" });
      assert.equal(opts.headers.Authorization, "Bearer access-fixo");
      return resp(200, { messages: [] });
    }) as any,
  });
  const r = await c.fetchGmail("/messages");
  assert.equal(r.is401, false);
  assert.equal(r.response?.ok, true);
});

test("gmail: cooldown pós-falha não martela o endpoint de token", async () => {
  let tokens = 0;
  const c = gmail.criarClienteGmail({ ...cfgTrio, accessToken: "" }, {
    fetchFn: (async () => { tokens++; return resp(400, { error: "invalid_grant" }); }) as any,
  });
  assert.equal((await c.fetchGmail("/messages")).estado, "refresh_falhou");
  assert.equal((await c.fetchGmail("/messages")).estado, "refresh_falhou");
  assert.equal(tokens, 1, "segunda chamada servida pelo cooldown");
});

test("gmail: rede/timeout vira indisponivel (não throw, não 401 fake)", async () => {
  const c = gmail.criarClienteGmail({ accessToken: "x", refreshToken: "", clientId: "", clientSecret: "" }, {
    fetchFn: (async () => { throw Object.assign(new Error("boom"), { name: "TimeoutError" }); }) as any,
  });
  const r = await c.fetchGmail("/messages");
  assert.equal(r.estado, "indisponivel");
  assert.equal(r.is401, false);
  const envio = await gmail.enviarGmail(c, { to: "a@b.com", subject: "s", body: "b" });
  assert.equal(envio.enviado, false);
  assert.match(envio.motivo!, /inacessivel/);
});

test("gmail: 429/403-quota vira limite_excedido com Retry-After", async () => {
  const c = gmail.criarClienteGmail({ accessToken: "x", refreshToken: "", clientId: "", clientSecret: "" }, {
    fetchFn: (async () => resp(429, { error: { message: "quota" } }, { "Retry-After": "42" })) as any,
  });
  const r = await c.fetchGmail("/messages");
  assert.equal(r.estado, "limite_excedido");
  assert.equal(r.retryAfterSegundos, 42);
  assert.equal(gmail.retryAfterSegundos(resp(429, {}, { "Retry-After": "99999" })), 3600, "teto saneado");
});

test("conectores: upstream 429 propaga codigo limite + Retry-After", async () => {
  conectores.limparCacheConectores();
  const r = await conectores.executarConector("coingecko", { moeda: "bitcoin" },
    (async () => resp(429, {}, { "Retry-After": "30" })) as any, { semCache: true, intervaloMs: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.codigo, "limite");
  assert.equal(r.statusUpstream, 429);
  assert.equal(r.retryAfterSegundos, 30);
});

test("conectores: parâmetro inválido é codigo parametro; desconhecido idem", async () => {
  const p = await conectores.executarConector("brapi", { ticker: "../../etc" }, (async () => resp(200, {})) as any);
  assert.equal(p.codigo, "parametro");
  const d = await conectores.executarConector("nao-existe", {}, (async () => resp(200, {})) as any);
  assert.equal(d.codigo, "desconhecido");
  const grande = await conectores.executarConector("wikipedia-api", { consulta: "x".repeat(3000) },
    (async () => resp(200, {})) as any);
  assert.equal(grande.codigo, "parametro");
});

test("conectores: fila com teto recusa excesso em vez de pendurar", async () => {
  conectores.limparCacheConectores();
  let liberarFetch!: () => void;
  const trava = new Promise<void>((r) => { liberarFetch = r; });
  const fetchLento = (async () => { await trava; return resp(200, { search: [{ id: "Q1", label: "X" }] }); }) as any;
  const pedidos = Array.from({ length: 7 }, (_, i) =>
    conectores.executarConector("wikidata", { consulta: `q${i}` }, fetchLento, { semCache: true, intervaloMs: 0 }));
  // 5 entram na fila; o 6º/7º são recusados na hora com limiteLocal
  const recusados = await Promise.race([
    Promise.all([pedidos[5], pedidos[6]]),
    new Promise((_, rej) => setTimeout(() => rej(new Error("recusa não foi imediata")), 2000)),
  ]) as any[];
  assert.ok(recusados.every((r) => !r.ok && r.limiteLocal && r.codigo === "limite" && r.retryAfterSegundos >= 1));
  liberarFetch();
  const primeiros = await Promise.all(pedidos.slice(0, 5));
  assert.ok(primeiros.every((r) => r.ok));
});

test("conectores: corpo grande demais é cortado na leitura", async () => {
  conectores.limparCacheConectores();
  const grande = new Response("x".repeat(600 * 1024), { status: 200 });
  const r = await conectores.executarConector("wikidata", { consulta: "grande" },
    (async () => grande) as any, { semCache: true, intervaloMs: 0 });
  assert.equal(r.ok, false);
  assert.match(r.erro!, /grande demais/);
});

test("resend: sucesso com Idempotency-Key; 429 honesto sem vazar chave", async () => {
  let headers: any = null;
  const ok = await resend.enviarResend((async (_u: string, opts: any) => {
    headers = opts.headers;
    return resp(200, { id: "re_123" });
  }) as any, { apiKey: "chave-teste", from: "SKYNETchat <a@b.com>", to: "c@d.com",
    subject: "s", body: "b", idempotencyKey: "email_outbox:1" });
  assert.deepEqual(ok, { enviado: true, id: "re_123" });
  assert.equal(headers["Idempotency-Key"], "email_outbox:1");

  const limite = await resend.enviarResend((async () =>
    resp(429, { message: "Too many requests" }, { "Retry-After": "15" })) as any,
    { apiKey: "chave-teste", from: "a@b.com", to: "c@d.com", subject: "s", body: "b" });
  assert.equal(limite.enviado, false);
  assert.equal(limite.statusUpstream, 429);
  assert.equal(limite.retryAfterSegundos, 15);
  assert.ok(!limite.motivo!.includes("chave-teste"));

  const semChave = await resend.enviarResend((async () => { throw new Error("não chama"); }) as any,
    { apiKey: "", from: "a@b.com", to: "c@d.com", subject: "s", body: "b" });
  assert.match(semChave.motivo!, /RESEND_API_KEY ausente/);

  const rede = await resend.enviarResend((async () => {
    throw Object.assign(new Error("x"), { name: "TimeoutError" });
  }) as any, { apiKey: "k", from: "a@b.com", to: "c@d.com", subject: "s", body: "b" });
  assert.match(rede.motivo!, /rede\/timeout/);
});

test("wiring: rate-limit nas functions e fallback preservado no auth", () => {
  const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(ler("supabase/functions/conectores/index.ts"), /liberar\("conectores:" \+ ipDe\(req\), 60, "minute"\)/);
  assert.match(ler("supabase/functions/email/index.ts"), /liberar\(`email:\$\{ident\.id\}:\$\{ipDe\(req\)\}`, 60, "minute"\)/);
  assert.match(ler("supabase/functions/integracoes/index.ts"), /liberar\("integracoes:" \+ ipDe\(req\), 30, "minute"\)/);
  const auth = ler("supabase/functions/auth/index.ts");
  assert.match(auth, /enviarResend\(fetch,/);
  assert.match(auth, /enviarGmail\(clienteGmailPadrao\(\)/, "fallback Gmail continua depois do Resend");
  assert.match(auth, /idempotencyKey: `email_outbox:\$\{linha\.id\}`/);
  // nenhum segredo hardcoded novo nos arquivos tocados
  for (const f of ["supabase/functions/_shared/resend.ts", "supabase/functions/_shared/gmail.ts",
                   "supabase/functions/_shared/conectores-publicos.ts"]) {
    assert.doesNotMatch(ler(f), /re_[A-Za-z0-9]{10,}|Bearer [A-Za-z0-9._-]{20,}/, f);
  }
});
