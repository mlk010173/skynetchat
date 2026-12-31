// Testes do refresh do Gmail (supabase/functions/_shared/gmail.ts).
// Rodar: node --test tests/gmail-refresh.test.mts
// MOCK ROTULADO: nenhum teste chama o Google de verdade; o fetch é
// injetado e simula oauth2.googleapis.com/token + gmail.googleapis.com.
import { test } from "node:test";
import assert from "node:assert/strict";

(globalThis as any).Deno = { env: { get: (k: string) => process.env[k] } };
const gmail = await import("../supabase/functions/_shared/gmail.ts");

const cfgCompleta = {
  accessToken: "",
  refreshToken: "refresh-de-teste",
  clientId: "client-de-teste",
  clientSecret: "secret-de-teste",
};
const cfgLegada = { accessToken: "access-fixo", refreshToken: "", clientId: "", clientSecret: "" };

function resp(status: number, body: any) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("sem credencial: pendente_configuracao listando nomes, sem chamar rede", async () => {
  let chamou = false;
  const c = gmail.criarClienteGmail(
    { accessToken: "", refreshToken: "", clientId: "", clientSecret: "" },
    { fetchFn: (async () => { chamou = true; return resp(200, {}); }) as any },
  );
  const r = await c.fetchGmail("/messages");
  assert.equal(chamou, false);
  assert.equal(r.estado, "pendente_configuracao");
  assert.deepEqual(r.faltando, ["GMAIL_REFRESH_TOKEN", "GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET"]);
});

test("legado (estado atual prod): access fixo funciona; 401 = token_expirado com faltando", async () => {
  const ok = gmail.criarClienteGmail(cfgLegada, {
    fetchFn: (async (url: string, opts: any) => {
      assert.match(String(url), /gmail\.googleapis\.com/);
      assert.equal(opts.headers.Authorization, "Bearer access-fixo");
      return resp(200, { messages: [] });
    }) as any,
  });
  assert.equal((await ok.fetchGmail("/messages")).is401, false);

  const expirado = gmail.criarClienteGmail(cfgLegada, {
    fetchFn: (async () => resp(401, { error: { message: "unauth" } })) as any,
  });
  const r = await expirado.fetchGmail("/messages");
  assert.equal(r.estado, "token_expirado");
  assert.deepEqual(r.faltando, ["GMAIL_REFRESH_TOKEN", "GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET"]);
  assert.ok(!r.error?.includes("access-fixo"), "erro nunca vaza token");
});

test("refresh: troca no endpoint Google (mock), cacheia e usa Bearer novo", async () => {
  let tokens = 0;
  const c = gmail.criarClienteGmail(cfgCompleta, {
    fetchFn: (async (url: string, opts: any) => {
      if (String(url).includes("oauth2.googleapis.com/token")) {
        tokens++;
        const corpo = new URLSearchParams(opts.body);
        assert.equal(corpo.get("grant_type"), "refresh_token");
        assert.equal(corpo.get("refresh_token"), "refresh-de-teste");
        assert.equal(corpo.get("client_id"), "client-de-teste");
        return resp(200, { access_token: "access-novo", expires_in: 3600 });
      }
      assert.equal(opts.headers.Authorization, "Bearer access-novo");
      return resp(200, { messages: [{ id: "1" }] });
    }) as any,
  });
  assert.equal((await c.fetchGmail("/messages")).data.messages[0].id, "1");
  await c.fetchGmail("/messages");
  assert.equal(tokens, 1, "segunda chamada usa cache, sem novo refresh");
});

test("401 com refresh: renova uma vez e repete uma vez", async () => {
  let tokens = 0, chamadas = 0;
  const c = gmail.criarClienteGmail(cfgCompleta, {
    fetchFn: (async (url: string, opts: any) => {
      if (String(url).includes("oauth2")) {
        tokens++;
        return resp(200, { access_token: `tok-${tokens}`, expires_in: 3600 });
      }
      chamadas++;
      return opts.headers.Authorization === "Bearer tok-2"
        ? resp(200, { ok: true })
        : resp(401, {});
    }) as any,
  });
  const r = await c.fetchGmail("/messages");
  assert.equal(r.is401, false);
  assert.equal(tokens, 2);
  assert.equal(chamadas, 2);
});

test("refresh recusado (invalid_grant): refresh_falhou sem vazar segredo", async () => {
  const c = gmail.criarClienteGmail(cfgCompleta, {
    fetchFn: (async () => resp(400, { error: "invalid_grant" })) as any,
  });
  const r = await c.fetchGmail("/messages");
  assert.equal(r.estado, "refresh_falhou");
  assert.match(r.error || "", /invalid_grant/);
  assert.ok(!r.error?.includes("secret-de-teste") && !r.error?.includes("refresh-de-teste"));
});

test("cache expira: depois do expiry renova de novo", async () => {
  let agora = 1_000_000, tokens = 0;
  const c = gmail.criarClienteGmail(cfgCompleta, {
    agora: () => agora,
    fetchFn: (async (url: string) => {
      if (String(url).includes("oauth2")) {
        tokens++;
        return resp(200, { access_token: `tok-${tokens}`, expires_in: 3600 });
      }
      return resp(200, {});
    }) as any,
  });
  await c.fetchGmail("/messages");
  agora += 3600_000; // passou do expiry
  await c.fetchGmail("/messages");
  assert.equal(tokens, 2);
});

test("configGmail/faltandoRefresh: só nomes, trio parcial detectado", () => {
  const cfg = gmail.configGmail((n: string) =>
    ({ GMAIL_REFRESH_TOKEN: "x" } as Record<string, string>)[n]);
  assert.deepEqual(gmail.faltandoRefresh(cfg), ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET"]);
  assert.equal(gmail.temRefresh(cfg), false);
});
