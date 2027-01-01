// Frente P1 backend/auth/autorização (2027-01-01): regressões dos alvos
// confirmados nos relatórios skynet30 (agentes 06-15, 21-25).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ferramentaCanonica, PADROES, politicaDaLinha, politicaMaisRestritiva,
} from "../supabase/functions/_shared/politica.ts";
import { hashTokenSessao, valoresTokenSessao, ehHashTokenSessao } from "../supabase/functions/_shared/sessao-token.ts";
import { acumularRespostaChat } from "../supabase/functions/_shared/chat.ts";
import { statusOkDerivado, incidentesPublicos } from "../supabase/functions/_shared/telemetria.ts";
import { urlPublicaHttps } from "../supabase/functions/_shared/ssrf.ts";

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("politicaDaLinha: aprovado_em futuro não libera leve; janela 0-24h libera", () => {
  const agora = Date.parse("2027-01-01T12:00:00Z");
  assert.equal(politicaDaLinha("imagem", "leve", "2027-01-02T12:00:00Z", agora), "leve");
  assert.equal(politicaDaLinha("imagem", "leve", "2027-01-01T11:00:00Z", agora), "livre");
  assert.equal(politicaDaLinha("imagem", "leve", "2026-12-31T11:00:00Z", agora), "leve");
  assert.equal(politicaDaLinha("terminal", "livre", "2027-01-01T11:00:00Z", agora), "critico");
  assert.equal(politicaDaLinha("imagem", "bloqueado", null, agora), "bloqueado");
});

test("aliases e mais restritiva: memoria_salvar/computer/video têm política", () => {
  assert.equal(ferramentaCanonica("memoria_salvar"), "memoria");
  assert.equal(ferramentaCanonica("skynet_infra"), "infra");
  assert.equal(PADROES.computer, "critico");
  assert.equal(PADROES.video, "leve");
  assert.equal(politicaMaisRestritiva(["livre", "bloqueado"]), "bloqueado");
  assert.equal(politicaMaisRestritiva(["leve", "critico"]), "critico");
  assert.equal(politicaMaisRestritiva(["livre"]), "livre");
});

test("token opaco: só hash no banco, legado ainda é procurado p/ migração", async () => {
  const hash = await hashTokenSessao("token-de-teste-123");
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, "token-de-teste-123");
  assert.equal(ehHashTokenSessao(hash), true);
  assert.deepEqual(await valoresTokenSessao("token-de-teste-123"), [hash, "token-de-teste-123"]);
  const auth = ler("supabase/functions/auth/index.ts");
  assert.match(auth, /token: await hashTokenSessao\(sess\)/);
  assert.doesNotMatch(auth, /insert\(\{\s*\n\s*token: sess,/);
});

test("perguntar: stream canônico+0: não duplica nem vaza raciocínio", () => {
  const stream = [
    'data: {"type":"response.reasoning_summary_text.delta","delta":"pensando "}',
    'data: {"type":"response.output_text.delta","delta":"Olá"}',
    '0:"Olá"',
    'data: {"type":"response.completed","response":{"conversationId":"c1"}}',
  ].join("\n");
  const r = acumularRespostaChat(stream);
  assert.equal(r.answer, "Olá");
  assert.equal(r.conversationId, "c1");
  const legado = acumularRespostaChat('data: {"type":"response.output_text.delta","delta":"Oi"}\ndata: {"delta":"Oi"}');
  assert.equal(legado.answer, "Oi");
});

test("status: ok derivado do medido; incidente alta aparece no público", () => {
  const svc = (id: string, ok: boolean | null) => ({ id, nome: id, ok, ms: 1, status: 200, erro: null, medido_em: "" });
  assert.equal(statusOkDerivado(true, [svc("vercel", true), svc("fallback-imagem", false)]), true);
  assert.equal(statusOkDerivado(true, [svc("supabase-rest", false)]), false);
  assert.equal(statusOkDerivado(false, [svc("vercel", true)]), false);
  assert.equal(statusOkDerivado(true, [svc("gerador-imagem-nvidia", null)]), true);
  assert.equal(incidentesPublicos([{ severidade: "alta" }, { severidade: "baixa" }]).length, 1);
  const status = ler("supabase/functions/status/index.ts");
  assert.doesNotMatch(status, /const publico = \{\s*\n\s*ok: true,/);
  assert.match(status, /vivoSe: \[401, 403\]/);
  assert.match(status, /vivoSe: \[429\]/);
});

test("print anti-SSRF: host privado/local/http recusados", () => {
  assert.equal(urlPublicaHttps("https://example.com/x").ok, true);
  assert.equal(urlPublicaHttps("https://127.0.0.1/admin").ok, false);
  assert.equal(urlPublicaHttps("https://169.254.169.254/latest").ok, false);
  assert.equal(urlPublicaHttps("http://example.com").ok, false);
  assert.match(ler("supabase/functions/_shared/print.ts"), /urlPublicaHttps\(bruta\)/);
});

test("contrato: replay entre caminhos e decidir expirado fechados", () => {
  const s = ler("supabase/functions/_shared/permissoes.ts");
  // autorizacaoVale filtra continuado na leitura E no claim
  assert.equal((s.match(/\.is\("continuado_em", null\)/g) ?? []).length >= 3, true);
  assert.match(s, /continuado_em: new Date\(\)\.toISOString\(\), estado: "usado"/);
  assert.match(s, /estado: "expirado"/);
  assert.match(s, /if \(error\) \{[^}]*return "bloqueado"/s); // politicaDa fail-closed
  const endpoint = ler("supabase/functions/permissoes/index.ts");
  assert.match(endpoint, /estado === "expirado" \? 409/);
  assert.match(endpoint, /resolverIdentidade\(req\)/);
});

test("contrato: chat valida antes da cota, identidade canônica, idempotência no banco", () => {
  const chat = ler("supabase/functions/chat/index.ts");
  assert.ok(chat.indexOf("Mensagem vazia") < chat.indexOf("consumirMensagem(cotaPendente"));
  assert.ok(chat.indexOf("chat_execucoes") < chat.indexOf("consumirMensagem(cotaPendente"));
  assert.match(chat, /donosPermissao/);
  assert.match(chat, /authUserIdObs !== conta\.auth_user_id/); // JWT de outra pessoa ignorado
  assert.match(chat, /x-auth-user-id/);
  assert.match(chat, /detectarSensivel\(content\)\.sensivel/);
  assert.doesNotMatch(chat, /politicaDa\(userId/);
});

test("contrato: automações executam como dono, com claim e timeout", () => {
  for (const fn of ["automations-run", "automations-tick"]) {
    const s = ler(`supabase/functions/${fn}/index.ts`);
    assert.match(s, /executarPromptAutomacao/, fn);
    assert.doesNotMatch(s, /executePrompt\(auto\.prompt\)/, fn);
  }
  const tick = ler("supabase/functions/automations-tick/index.ts");
  assert.match(tick, /status: "executando"/);
  assert.match(tick, /MAX_POR_TICK/);
  const shared = ler("supabase/functions/_shared/automacoes.ts");
  assert.match(shared, /contaPorAuthUserId\(userId\)/);
  assert.match(shared, /AbortSignal\.timeout/);
});

test("contrato: bloqueado vale em sandbox/computer/devtool/MCP; públicas com limite", () => {
  assert.match(ler("supabase/functions/sandbox/index.ts"), /ferramentaBloqueada\(donoDaChamada\.donos, "sandbox"\)/);
  assert.match(ler("supabase/functions/computer/index.ts"), /ferramentaBloqueada\(donoDaChamada\.donos, "computer"\)/);
  assert.match(ler("supabase/functions/devtool/index.ts"), /ferramentaBloqueada\(donos, "devtool"\)/);
  const mcp = ler("supabase/functions/mcp/index.ts");
  assert.match(mcp, /mapaBloqueio/);
  assert.match(mcp, /podeAvancado\(\{ tier: autor\.tier, role: autor\.role \}\)/);
  assert.match(ler("supabase/functions/skills/index.ts"), /liberar\("skills:" \+ ipDe\(req\), 60, "minute"\)/);
  assert.match(ler("supabase/functions/keepalive/index.ts"), /liberar\("keepalive:" \+ ipDe\(req\)/);
  assert.match(ler("supabase/functions/print/index.ts"), /liberar\("print:" \+ ipDe\(req\), 20, "minute"\)/);
  const video = ler("supabase/functions/video/index.ts");
  assert.match(video, /resolverIdentidade\(req\)/);
  assert.match(video, /ferramentaBloqueada\(donos, "video"\)/);
});

test("contrato: outbox sem corpo e sem domínio de terceiro", () => {
  const auth = ler("supabase/functions/auth/index.ts");
  assert.doesNotMatch(auth, /body: opts\.body,\s*\n\s*kind:/);
  assert.match(auth, /corpo omitido/);
  assert.doesNotMatch(auth, /skynetchat\.net/);
  assert.match(auth, /MAIL_SUPPORT ausente/);
});

test("contrato: deadlock da pesquisa — retry em loop no mesmo slot", () => {
  const pesquisa = ler("frontend/src/pesquisa.js");
  assert.match(pesquisa, /for \(let t = tentativa; ; t\+\+\)/);
  assert.doesNotMatch(pesquisa, /return reader\(target, tentativa \+ 1, sinal\)/);
});
