// Backend frente 2 (auth/contas/código/recuperação/sessões/JWT):
//  - sessão opaca expira por inatividade em TODAS as funções (contaDaSessao),
//    não só em functions/auth;
//  - conta bloqueada é recusada no JWT (jwtInvalidadoParaAuthUser), no
//    login por código (auth-code) e no chat (nem dev, nem anônimo);
//  - signup por código nasce unificado: auth.users + auth_codes + accounts
//    com o mesmo código (sem accounts preguiçoso mudando o dono da cota);
//  - sessão opaca que não gravou não é devolvida como se valesse.
// Banco de verdade é o smoke com conta descartável pós-deploy; aqui
// travamos a regra pura e os contratos de fonte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const inv = await import("../supabase/functions/_shared/sessao-invalidacao.ts");
const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("sessaoOpacaExpirada: 30d de inatividade, ilegível expira", () => {
  const agora = Date.parse("2026-12-31T20:00:00Z");
  const dia = 24 * 60 * 60 * 1000;
  assert.equal(inv.sessaoOpacaExpirada("2026-12-31T19:00:00Z", agora), false);
  assert.equal(inv.sessaoOpacaExpirada(new Date(agora - 30 * dia).toISOString(), agora), false);
  assert.equal(inv.sessaoOpacaExpirada(new Date(agora - 30 * dia - 1).toISOString(), agora), true);
  assert.equal(inv.sessaoOpacaExpirada(new Date(agora - 90 * dia).toISOString(), agora), true);
  assert.equal(inv.sessaoOpacaExpirada(null, agora), true);
  assert.equal(inv.sessaoOpacaExpirada("lixo", agora), true);
  assert.equal(inv.SESSAO_OPACA_INATIVIDADE_MS, 30 * dia);
});

test("contaDaSessao expira, revoga e renova last_used com teto de 1x/hora", () => {
  const sessao = ler("supabase/functions/_shared/sessao.ts");
  assert.match(sessao, /select\("token, account_id, revoked, created_at, last_used"\)/);
  assert.match(sessao, /sessaoOpacaExpirada\(\(sess as any\)\.last_used\)/);
  assert.match(sessao, /Date\.now\(\) - ultimoUsoMs > 60 \* 60 \* 1000/);
});

test("JWT de conta bloqueada / lookup falho é recusado (fail-closed)", () => {
  const sessao = ler("supabase/functions/_shared/sessao.ts");
  assert.match(sessao, /if \(dono\.bloqueada\) return true;/);
  assert.match(sessao, /contaPorAuthUserId: \$\{error\.message\}/);
  // nenhum chamador transforma erro do resolvedor em liberação
  for (const fn of ["auth-code", "automations-run"]) {
    const fonte = ler(`supabase/functions/${fn}/index.ts`);
    assert.doesNotMatch(fonte, /jwtInvalidadoParaAuthUser\([^)]*\)\.catch\(\(\) => false\)/, fn);
  }
  // identidade: lookup da conta falho não vira free sem conta
  const identidade = ler("supabase/functions/_shared/identidade.ts");
  assert.match(identidade, /if \(!busca\?\.ok\) return null;/);
});

test("auth-code: login bloqueado recusa antes de rotacionar/cunhar", () => {
  const fonte = ler("supabase/functions/auth-code/index.ts");
  const login = fonte.slice(fonte.indexOf('action === "login"'));
  const posBloqueio = login.indexOf("contaBloqueio?.blocked");
  assert.ok(posBloqueio > 0, "checagem de bloqueio existe");
  assert.ok(posBloqueio < login.indexOf("rotacionarSeRecuperacaoPendente(String(row.user_id), code)"));
  assert.ok(posBloqueio < login.indexOf("mintSession(row.email)"));
});

test("auth-code signup: accounts nasce junto, com rollback completo", () => {
  const fonte = ler("supabase/functions/auth-code/index.ts");
  assert.match(fonte, /from\("accounts"\)\.insert\(\{\s*auth_user_id: created\.user\.id,/);
  assert.match(fonte, /recovery_email_verified: false,/);
  // falha ao gravar accounts ou ao cunhar sessão desfaz os três cofres
  assert.match(fonte, /account_store/);
  assert.match(fonte, /from\("accounts"\)\.delete\(\)\.eq\("auth_user_id", created\.user\.id\)/);
});

test("chat: bloqueada não escapa como dev nem como anônimo", () => {
  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /donoJwt\?\.bloqueada && !req\.headers\.get\("x-session"\)/);
});

test("auth: sessão opaca não gravada não é devolvida", () => {
  const auth = ler("supabase/functions/auth/index.ts");
  const ocorrencias = auth.match(/const \{ error: erroSessao \} = await svc\.from\("acc_sessions"\)\.insert/g) ?? [];
  assert.equal(ocorrencias.length, 2); // access-code + login
});
