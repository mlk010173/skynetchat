// P0 restante 2027-01-01: identidade única de memória (JWT A + x-session
// B), portão de escrita de memória, Render GET // e defaults de suporte.
// Rodar: node --test tests/p0-resto-memoria-render-suporte.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { donoUnicoMemoria } = await import("../supabase/functions/_shared/identidade-unica.ts");
const memoria = await import("../supabase/functions/_shared/memoria.ts");
const resend = await import("../supabase/functions/_shared/resend.ts");

process.env.SKYNET_AGENT_NO_LISTEN = "1";
const A: any = await import("../server/agent.mjs");

/* ------------------------------------------------ (a) identidade única */

test("identidade única: JWT de A + x-session de B descarta o JWT", () => {
  const d = donoUnicoMemoria({ jwtAuthUserId: "uid-a", contaId: "conta-b", contaDoJwtId: "conta-a" });
  assert.equal(d.authUserId, null);
  assert.equal(d.contaId, "conta-b");
  assert.deepEqual(d.donos, ["conta-b"]);
  assert.equal(d.jwtDescartado, true);
});

test("identidade única: JWT sem conta vinculada + x-session descarta o JWT", () => {
  const d = donoUnicoMemoria({ jwtAuthUserId: "uid-a", contaId: "conta-b", contaDoJwtId: null });
  assert.deepEqual(d.donos, ["conta-b"]);
  assert.equal(d.jwtDescartado, true);
});

test("identidade única: JWT vinculado à mesma conta acompanha (mesmo dono)", () => {
  const d = donoUnicoMemoria({ jwtAuthUserId: "uid-a", contaId: "conta-a", contaDoJwtId: "conta-a" });
  assert.equal(d.authUserId, "uid-a");
  assert.deepEqual(d.donos, ["uid-a", "conta-a"]);
  assert.equal(d.jwtDescartado, false);
});

test("identidade única: só JWT, só sessão e anônimo", () => {
  assert.deepEqual(
    donoUnicoMemoria({ jwtAuthUserId: "uid-a", contaId: null, contaDoJwtId: "conta-a" }).donos,
    ["uid-a", "conta-a"],
  );
  assert.deepEqual(donoUnicoMemoria({ jwtAuthUserId: null, contaId: "conta-b" }).donos, ["conta-b"]);
  assert.deepEqual(donoUnicoMemoria({}).donos, []);
  assert.deepEqual(donoUnicoMemoria({ jwtAuthUserId: "  ", contaId: "" }).donos, []);
});

test("contrato: chat reconcilia identidade antes de ler/gravar memória", () => {
  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /donoUnicoMemoria\(\{\s*jwtAuthUserId: authUserIdObs,\s*contaId,\s*contaDoJwtId,\s*\}\)/);
  assert.match(chat, /authUserIdObs = dono\.authUserId;/);
  // reconciliação vem antes da montagem dos donos da memória
  assert.ok(chat.indexOf("donoUnicoMemoria({") < chat.indexOf("const donosMemoria"));
  const ident = ler("supabase/functions/_shared/identidade.ts");
  assert.match(ident, /export \{ donoUnicoMemoria, type DonoUnico \} from "\.\/identidade-unica\.ts";/);
});

/* ------------------------------------------------- (a) portão de escrita */

test("portão: segredo com pedido explícito continua barrado", () => {
  for (const frase of [
    "lembre que minha senha é abc12345",
    "guarde meu token sk-1234567890abcdef",
    "anote: api key abcdef1234567890",
  ]) {
    const r = memoria.podeGravarMemoriaAutomatica(frase);
    assert.equal(r.pode, false, frase);
    assert.ok(r.motivos.length > 0);
  }
});

test("portão: fato implícito sem consentimento explícito não grava cru", () => {
  for (const frase of [
    "meu nome é Pedro e moro em Vitória",
    "prefiro respostas curtas",
    "minha cor favorita é azul",
  ]) {
    assert.deepEqual(memoria.podeGravarMemoriaAutomatica(frase),
      { pode: false, motivos: ["sem_consentimento_explicito"] }, frase);
  }
});

test("portão: pedido explícito sem sensível grava", () => {
  assert.equal(memoria.podeGravarMemoriaAutomatica("lembre que prefiro respostas curtas").pode, true);
  assert.equal(memoria.podeGravarMemoriaAutomatica("guarde que o projeto usa Supabase").pode, true);
  assert.equal(memoria.podeGravarMemoriaAutomatica("lembre disso").pode, true);
  assert.equal(memoria.podeGravarMemoriaAutomatica("lembre " + "x".repeat(600)).pode, false);
});

test("contrato: nenhum caminho de escrita de memória ignora o portão", () => {
  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /podeGravarMemoriaAutomatica\(content\)\.pode/);
  assert.doesNotMatch(chat, /meu nome\|eu sou\|eu tenho/); // regex ampla antiga morreu
  // ferramenta memoria salvar -> acc_memory
  assert.match(chat, /const sensivel = detectarSensivel\(texto\);/);
  const auth = ler("supabase/functions/auth/index.ts");
  assert.match(auth, /detectarSensivel\(`\$\{chave\} \$\{valor\}`\)/);
  assert.match(auth, /codigo: "memoria_sensivel"/);
  const agent = ler("server/agent.mjs");
  assert.match(agent, /detectarSensivelMemoria\(texto\)/);
  assert.doesNotMatch(agent, /email \|\| "anonimo"/);
});

test("render: detector de sensível pega segredo e libera fato comum", () => {
  assert.equal(A.detectarSensivelMemoria("minha senha é abc12345").sensivel, true);
  assert.equal(A.detectarSensivelMemoria("token ghp_1234567890abcdefghij").sensivel, true);
  assert.equal(A.detectarSensivelMemoria("prefiro respostas curtas").sensivel, false);
});

/* ---------------------------------------------------------- (b) Render */

function mockRes() {
  return {
    code: 0, body: "", statusCode: 0, writableEnded: false, destroyed: false,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) { this.headers[k] = v; },
    on() {},
    writeHead(c: number) { this.code = c; this.statusCode = c; },
    end(b?: string) { this.body = b ?? ""; this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  };
}

test("render: GET // responde 400 e não derruba o handler", async () => {
  for (const url of ["//", "//%", "http://[::1"]) {
    const res = mockRes();
    await A.handler({ method: "GET", url, headers: {} }, res);
    assert.equal(res.code, 400, url);
    assert.equal(JSON.parse(res.body).codigo, "url_invalida");
  }
  // processo segue vivo p/ a próxima requisição
  const res = mockRes();
  await A.handler({ method: "GET", url: "/health", headers: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(JSON.parse(res.body).ok, true);
});

test("render: parseUrlSegura nunca lança", () => {
  assert.equal(A.parseUrlSegura("//"), null);
  assert.equal(A.parseUrlSegura("/health")?.pathname, "/health");
  assert.equal(A.parseUrlSegura(undefined)?.pathname, "/");
  assert.equal(A.parseUrlSegura(null)?.pathname, "/");
});

test("contrato: handler do Render tem wrapper 500", () => {
  const agent = ler("server/agent.mjs");
  assert.match(agent, /const handlerInterno = async \(req, res\) => \{/);
  assert.match(agent, /export const handler = async \(req, res\) => \{\s*try \{\s*await handlerInterno\(req, res\);/);
  assert.match(agent, /codigo: "erro_interno"/);
  assert.doesNotMatch(agent, /const url = new URL\(req\.url/);
});

/* ------------------------------------------- (c) suporte/remetente */

test("suporte: sem MAIL_SUPPORT não há destino (nada de terceiro)", () => {
  assert.equal(resend.resolverDestinoSuporte({}), null);
  assert.equal(resend.resolverDestinoSuporte({ MAIL_SUPPORT: "" }), null);
  assert.equal(resend.resolverDestinoSuporte({ MAIL_SUPPORT: "invalido" }), null);
  assert.equal(resend.resolverDestinoSuporte({ MAIL_SUPPORT: " Suporte@Exemplo.com " }),
    "suporte@exemplo.com");
});

test("remetente: MAIL_FROM > RESEND_FROM, sem default inventado", () => {
  assert.equal(resend.resolverRemetente({}), null);
  assert.equal(resend.resolverRemetente({ MAIL_FROM: "", RESEND_FROM: "" }), null);
  assert.equal(resend.resolverRemetente({ RESEND_FROM: "SKYNETchat <a@b.com>" }),
    "SKYNETchat <a@b.com>");
  assert.equal(resend.resolverRemetente({ MAIL_FROM: "x@y.com", RESEND_FROM: "a@b.com" }), "x@y.com");
  assert.equal(resend.resolverRemetente({ MAIL_FROM: "lixo", RESEND_FROM: "a@b.com" }), "a@b.com");
});

test("contrato: auth sem default de domínio de terceiro, erro honesto", () => {
  const auth = ler("supabase/functions/auth/index.ts");
  assert.doesNotMatch(auth, /suporte@skynetchat\.net/);
  assert.match(auth, /resolverDestinoSuporte\(\{ MAIL_SUPPORT: Deno\.env\.get\("MAIL_SUPPORT"\) \}\)/);
  assert.match(auth, /codigo: "suporte_nao_configurado"/);
  assert.match(auth, /resolverRemetente\(\{/);
  assert.match(auth, /sem remetente padrao/);
  const shared = ler("supabase/functions/_shared/resend.ts");
  assert.doesNotMatch(shared, /suporte@skynetchat\.net/);
});

/* ------------------------------------------------- (d) cron/Vault */

test("cron/Vault: migration guardada, sem segredo e sem executar rotação", () => {
  const mig = ler("supabase/migrations/20270103010000_cron_tick_vault_guardado.sql");
  // guardas: janela declarada + secret no Vault + jobs existentes
  assert.match(mig, /current_setting\('skynet\.cron_vault_janela', true\)/);
  assert.match(mig, /vault\.secrets where name = 'skynet_tick_token'/);
  assert.match(mig, /sched_automacoes is null or sched_keepalive is null/);
  // token só via Vault em tempo de execução; schedule preservado
  assert.match(mig, /vault\.decrypted_secrets/);
  assert.match(mig, /cron\.schedule\(\s*'skynet-automacoes',\s*sched_automacoes,/);
  // nenhum valor de segredo no arquivo (só nomes)
  assert.doesNotMatch(mig, /x-tick-token',\s*'[A-Za-z0-9_-]{16,}'/);
  const down = ler("supabase/rollbacks/20270103010000_cron_tick_vault_guardado_down.sql");
  assert.match(down, /cron\.unschedule\('skynet-automacoes'\)/);
  assert.match(down, /NÃO restaura o comando antigo/);
});
