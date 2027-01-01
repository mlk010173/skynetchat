// Item 4 + Resend bloqueado (2026-12-31):
//  - JWT do Supabase Auth emitido antes da rotação de código é recusado
//    (iat vs accounts.sessions_invalidated_at), refresh apagado via RPC;
//  - Resend com domínio não verificado cai para o Gmail do dono
//    (secrets GMAIL_* existentes); os dois recusando = erro honesto.
// Banco de verdade é o smoke com conta descartável pós-deploy; aqui
// travamos a regra pura e os contratos de fonte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const inv = await import("../supabase/functions/_shared/sessao-invalidacao.ts");
const gmail = await import("../supabase/functions/_shared/gmail.ts");
const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const jwtComIat = (iat: number) => {
  const b64url = (o: object) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64url({ alg: "HS256" })}.${b64url({ sub: "u1", iat })}.assinatura`;
};

test("iatDoJwt lê o iat e recusa lixo", () => {
  assert.equal(inv.iatDoJwt(jwtComIat(1_700_000_000)), 1_700_000_000);
  assert.equal(inv.iatDoJwt("nao-e-jwt"), null);
  assert.equal(inv.iatDoJwt("a.b.c"), null);
  assert.equal(inv.iatDoJwt(""), null);
});

test("jwtAnteriorAInvalidacao: antes/mesmo segundo morre, depois vive", () => {
  const rotacao = "2026-12-31T20:00:00.500Z";
  const seg = Math.floor(Date.parse(rotacao) / 1000);
  assert.equal(inv.jwtAnteriorAInvalidacao(seg - 60, rotacao), true);
  assert.equal(inv.jwtAnteriorAInvalidacao(seg, rotacao), true); // mesmo segundo
  assert.equal(inv.jwtAnteriorAInvalidacao(seg + 1, rotacao), false);
  assert.equal(inv.jwtAnteriorAInvalidacao(seg + 3600, rotacao), false);
  // sem rotação registrada nada é recusado; iat ilegível com rotação = fail-closed
  assert.equal(inv.jwtAnteriorAInvalidacao(seg - 60, null), false);
  assert.equal(inv.jwtAnteriorAInvalidacao(null, rotacao), true);
  assert.equal(inv.jwtAnteriorAInvalidacao(null, null), false);
});

test("sessaoOpacaAnteriorAInvalidacao", () => {
  const rotacao = "2026-12-31T20:00:00.500Z";
  assert.equal(inv.sessaoOpacaAnteriorAInvalidacao("2026-12-31T19:59:59Z", rotacao), true);
  assert.equal(inv.sessaoOpacaAnteriorAInvalidacao("2026-12-31T20:00:01Z", rotacao), false);
  assert.equal(inv.sessaoOpacaAnteriorAInvalidacao("2026-12-31T19:00:00Z", null), false);
});

test("montarRawGmail: RFC822 base64url, assunto acentuado codificado, sem CRLF injetado", () => {
  const raw = gmail.montarRawGmail({
    to: "dono@exemplo.com\r\nBcc: invasor@exemplo.com",
    subject: "Seu código de acesso",
    body: "1234-5678-9012\nGuarde com cuidado.",
  });
  const texto = Buffer.from(raw, "base64url").toString("utf8");
  assert.match(texto, /^To: dono@exemplo\.com Bcc: invasor@exemplo\.com\r\n/);
  assert.ok(!texto.includes("\r\nBcc:"), "CRLF do destinatário não vira header");
  assert.match(texto, /Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/);
  const corpo = texto.split("\r\n\r\n")[1].replace(/\r\n/g, "");
  assert.equal(Buffer.from(corpo, "base64").toString("utf8"), "1234-5678-9012\nGuarde com cuidado.");
  assert.equal(gmail.assuntoMime("plain subject"), "plain subject");
});

test("enviarGmail: sucesso, recusa de escopo e não-configurado são honestos", async () => {
  const cfg = { accessToken: "x", refreshToken: "r", clientId: "c", clientSecret: "s" };
  const mk = (fetchFn: any) => gmail.criarClienteGmail(cfg, { fetchFn });
  // refresh ok + send ok
  const ok = mk(async (url: string) =>
    String(url).includes("oauth2")
      ? new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 })
      : new Response(JSON.stringify({ id: "msg1" }), { status: 200 }));
  assert.deepEqual(
    await gmail.enviarGmail(ok, { to: "a@b.com", subject: "s", body: "b" }),
    { enviado: true, id: "msg1" },
  );
  // escopo só-leitura: Google recusa o send com 403
  const semEscopo = mk(async (url: string) =>
    String(url).includes("oauth2")
      ? new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 })
      : new Response(JSON.stringify({ error: { message: "Request had insufficient authentication scopes." } }), { status: 403 }));
  const r = await gmail.enviarGmail(semEscopo, { to: "a@b.com", subject: "s", body: "b" });
  assert.equal(r.enviado, false);
  assert.match(r.motivo ?? "", /insufficient authentication scopes/);
  assert.equal(gmail.gmailConfigurado({ accessToken: "", refreshToken: "", clientId: "", clientSecret: "" }), false);
  assert.equal(gmail.gmailConfigurado(cfg), true);
});

test("contratos: toda aceitação de JWT confere a invalidação", () => {
  const identidade = ler("supabase/functions/_shared/identidade.ts");
  assert.match(identidade, /jwtAceitoParaConta\(token, dono\.sessionsInvalidatedAt\)/);
  const auth = ler("supabase/functions/auth/index.ts");
  assert.match(auth, /jwtAceitoParaConta\(jwt, existente\.sessions_invalidated_at\)/);
  assert.match(auth, /invalidarSessoesDaConta\(String\(conta\.id\), svc\)/);
  // fallback Gmail depois do Resend, erro dos dois gravado
  assert.match(auth, /enviarGmail\(clienteGmailPadrao\(\)/);
  assert.match(auth, /provider_id: viaGmail\.id \? `gmail:/);
  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /jwtAceitoParaConta\(authHeader\.slice\(7\)/);
  // permissoes usa resolverIdentidade (que confere jwtAceitoParaConta acima)
  assert.match(ler("supabase/functions/permissoes/index.ts"), /resolverIdentidade\(req\)/);
  for (const fn of ["conversations", "crm", "lembretes", "conta-excluir", "automations-run", "auth-code"]) {
    assert.match(ler(`supabase/functions/${fn}/index.ts`), /jwtInvalidadoParaAuthUser/, fn);
  }
  // auth-code rotaciona ANTES de cunhar a sessão nova
  const authCode = ler("supabase/functions/auth-code/index.ts");
  assert.ok(
    authCode.indexOf("rotacionarSeRecuperacaoPendente(String(row.user_id), code)") <
      authCode.indexOf("const mint = await mintSession(row.email);", authCode.indexOf("action === \"login\"")),
    "rotação antes do mint no login",
  );
});

test("migration 20261231080000: coluna + RPC que apaga auth.sessions, só service_role", () => {
  const mig = ler("supabase/migrations/20261231080000_sessoes_invalidacao_rotacao.sql");
  assert.match(mig, /add column if not exists sessions_invalidated_at timestamptz/);
  assert.match(mig, /delete from auth\.sessions where user_id = v_auth_user_id/);
  assert.match(mig, /revoke all on function public\.invalidar_sessoes_conta\(uuid\) from public, anon, authenticated/);
  assert.match(mig, /grant execute on function public\.invalidar_sessoes_conta\(uuid\) to service_role/);
});
