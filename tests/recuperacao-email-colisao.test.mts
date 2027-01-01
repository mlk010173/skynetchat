// Bug 2027-01-01 (frente 2): código de 8 dígitos correto devolvia
// "Não foi possível confirmar o código." Causa: outra conta (antiga,
// só-código) detém o e-mail como recovery_email NÃO verificado; o
// índice único de produção accounts_recovery_email_unico (lower(email)
// where not null, drift sem migration) barrava o UPDATE da RPC com
// 23505, a transação voltava atrás e a edge devolvia 500 genérico.
// Aqui travamos: mensagens específicas por status, 23505 traduzido,
// RPC liberando só reivindicação não verificada após o código conferir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { respostaConfirmacaoEmail, respostaErroConfirmacaoEmail } =
  await import("../supabase/functions/_shared/recuperacao-adm.ts");

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const MIGRATION = "supabase/migrations/20270102020000_confirm_recovery_email_colisao.sql";

test("respostaConfirmacaoEmail: cada status tem HTTP, código e próximo passo", () => {
  assert.deepEqual(respostaConfirmacaoEmail("verified"), { http: 200, codigo: "verified" });
  const casos: Record<string, number> = {
    expired: 410, locked: 429, email_in_use: 409,
    email_changed: 409, not_found: 404, invalid: 400,
  };
  for (const [status, http] of Object.entries(casos)) {
    const r = respostaConfirmacaoEmail(status);
    assert.equal(r.http, http, status);
    assert.equal(r.codigo, status);
    assert.ok(r.erro && r.erro.length > 10, status);
    assert.doesNotMatch(r.erro!, /Não foi possível confirmar o código/);
  }
  assert.match(respostaConfirmacaoEmail("expired").erro!, /expirado.*Solicite um novo código/i);
  assert.match(respostaConfirmacaoEmail("locked").erro!, /tentativas.*Solicite um novo código/i);
  assert.match(respostaConfirmacaoEmail("invalid").erro!, /inválido.*8 dígitos/i);
  assert.match(respostaConfirmacaoEmail("email_in_use").erro!, /já está verificado em outra conta/);
  // status desconhecido da RPC não vira sucesso nem 500: cai em invalid
  assert.equal(respostaConfirmacaoEmail("lixo").codigo, "invalid");
  assert.equal(respostaConfirmacaoEmail("").http, 400);
});

test("respostaErroConfirmacaoEmail: 23505 é colisão honesta, resto é falha interna sem culpar o código", () => {
  const colisao = respostaErroConfirmacaoEmail({ code: "23505" });
  assert.equal(colisao.http, 409);
  assert.equal(colisao.codigo, "email_in_use");
  for (const erro of [{ code: "42P01" }, { code: null }, {}, null, undefined]) {
    const r = respostaErroConfirmacaoEmail(erro as any);
    assert.equal(r.http, 500);
    assert.equal(r.codigo, "erro_interno");
    assert.match(r.erro, /não foi consumido/);
  }
});

test("migration: libera só não-verificado de outra conta, depois do hash conferir", () => {
  const sql = ler(MIGRATION);
  assert.match(sql, /create or replace function public\.confirm_recovery_email_verification/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = ''/);
  // sem pendência é not_found, não invalid
  assert.match(sql, /if not found then return 'not_found'/);
  // ordem: hash confere ANTES de qualquer liberação/troca
  const idxHash = sql.indexOf("v.code_hash <> p_code_hash");
  const idxLibera = sql.indexOf("recovery_email_verified is not true");
  const idxVerificado = sql.indexOf("a.recovery_email_verified = true");
  assert.ok(idxHash > -1 && idxLibera > idxHash, "liberação só após prova da caixa");
  assert.ok(idxVerificado > idxHash && idxVerificado < idxLibera, "verificado em outra conta recusa antes de liberar");
  assert.match(sql, /return 'email_in_use'/);
  // liberação limpa accounts e auth_codes da outra conta
  assert.match(sql, /set recovery_email = null,\s+recovery_email_verified = false/);
  assert.match(sql, /update public\.auth_codes c\s+set recovery_email = null/);
  // confirmação grava verificado e sincroniza auth_codes (como antes)
  assert.match(sql, /recovery_email_verified = true/);
  assert.match(sql, /update public\.auth_codes\s+set recovery_email = lower\(p_email\)/);
  // corrida residual vira email_in_use, nunca exceção/500
  assert.match(sql, /exception\s+when unique_violation then[\s\S]{0,300}?return 'email_in_use'/);
  // índice de produção versionado, guardado contra duplicados
  assert.match(sql, /create unique index if not exists accounts_recovery_email_unico\s+on public\.accounts \(lower\(recovery_email\)\)\s+where recovery_email is not null/);
  // RPC só service_role
  assert.match(sql, /revoke all on function public\.confirm_recovery_email_verification\(uuid, text, text\) from public, anon, authenticated/);
  assert.match(sql, /grant execute on function public\.confirm_recovery_email_verification\(uuid, text, text\) to service_role/);
  assert.doesNotMatch(sql, /grant execute[^;]*to (anon|authenticated|public)/i);
});

test("rollback restaura a RPC de 20261231060000 e não dropa o índice pré-existente", () => {
  const sql = ler("supabase/rollbacks/20270102020000_confirm_recovery_email_colisao_down.sql");
  assert.match(sql, /create or replace function public\.confirm_recovery_email_verification/);
  assert.match(sql, /if not found then return 'invalid'/);
  assert.doesNotMatch(sql, /drop index/i);
});

test("auth: verify usa o mapeamento, devolve codigo e nunca o 500 genérico", () => {
  const fn = ler("supabase/functions/auth/index.ts");
  const verificar = fn.slice(fn.indexOf('acao === "recovery-email-verify"'), fn.indexOf('acao === "new-code"'));
  assert.match(verificar, /respostaConfirmacaoEmail\(String\(status/);
  assert.match(verificar, /respostaErroConfirmacaoEmail\(error\)/);
  assert.match(verificar, /codigo: r\.codigo/);
  assert.doesNotMatch(fn, /Não foi possível confirmar o código/);
  // log só com SQLSTATE: message/detail podem conter o e-mail
  assert.match(verificar, /console\.error\("recovery-email-verify rpc erro", error\.code/);
  assert.doesNotMatch(verificar, /error\.(message|detail|hint)/);
});

test("auth: envio p/ verificado em outra conta é neutro e indistinguível (item 3, sem enumeração)", () => {
  const fn = ler("supabase/functions/auth/index.ts");
  const salvar = fn.slice(fn.indexOf('acao === "recovery-email")'), fn.indexOf('acao === "recovery-email-verify"'));
  // rate limit cobrado ANTES da consulta: tentativa na colisão conta igual
  const idxLimite = salvar.indexOf('liberarVerificacaoEstrita(svc, "recovery-email-send:" + conta.id, 3, "hour")');
  const idxConsulta = salvar.indexOf('.ilike("recovery_email", padraoEmail)');
  assert.ok(idxLimite > -1 && idxConsulta > idxLimite, "rate limit antes de consultar a colisão");
  // só verificado em outra conta impede o envio, sem caixa e ilike escapado;
  // não verificado não bloqueia (RPC libera na prova da caixa)
  assert.match(salvar, /\.ilike\("recovery_email", padraoEmail\)\.eq\("recovery_email_verified", true\)/);
  assert.match(salvar, /replace\(\/\[\\\\\%_\]\/g, "\\\\\$&"\)/);
  assert.doesNotMatch(salvar, /recovery_email_verified", false/);
  // antes da prova da caixa, nada revela a colisão: sem 409/email_in_use
  // no envio (email_in_use só na confirmação, após o código conferir)
  assert.doesNotMatch(salvar, /email_in_use/);
  assert.doesNotMatch(salvar, /409/);
  assert.doesNotMatch(salvar, /já está verificado em outra conta/);
  // pendência gravada nos dois casos (isca na colisão): nenhum retorno
  // entre a consulta e o insert, senão confirmar daria not_found e
  // denunciaria que nenhum código foi enviado
  const idxInsert = salvar.indexOf('from("recovery_email_verifications").insert');
  assert.ok(idxInsert > idxConsulta);
  assert.doesNotMatch(salvar.slice(idxConsulta, idxInsert), /return json/);
  // código só sai sem colisão: nada é enviado à caixa alheia
  assert.match(salvar, /if \(!emUso\) \{\s+await enviarEmail\(svc, \{/);
  // resposta única e neutra: mesmo corpo/aviso com ou sem colisão, e o
  // resultado do provedor não vaza (provedor fora do ar não distingue
  // e-mail livre de e-mail verificado em outra conta)
  assert.match(salvar, /ok: true,\s+verificationRequired: true,\s+pendingEmail: email,/);
  assert.equal(salvar.split("Se este e-mail puder ser usado aqui, o código chega em instantes.").length - 1, 1);
  assert.doesNotMatch(salvar, /envio\.(enviado|motivo)/);
});

test("frontend: input aceita colar com espaços, one-time-code e status terminal limpa a pendência", () => {
  const conta = ler("frontend/src/pages/Account.jsx");
  assert.match(conta, /replace\(\/\\D\/g, ""\)\.slice\(0, 8\)/); // espaços/hífens fora
  assert.match(conta, /autoComplete="one-time-code"/);
  assert.match(conta, /\["expired", "locked", "not_found", "email_changed"\]\.includes\(d\?\.codigo\)/);
  const terminal = conta.slice(conta.indexOf('includes(d?.codigo)'));
  assert.match(terminal, /setCode8\(""\)/);
  assert.match(terminal, /setCodigoEnviado\(false\)/);
  assert.match(terminal, /setPendenteEmail\(""\)/);
});

test("auth-code signup: recovery_email já usado não dá 500 nem vira oráculo (item 4)", () => {
  const fn = ler("supabase/functions/auth-code/index.ts");
  const signup = fn.slice(fn.indexOf('if (action === "signup") {', fn.indexOf("turnstile")), fn.indexOf('if (action === "get_code")'));
  // normaliza antes de gravar (índice é lower(recovery_email))
  assert.match(signup, /trim\(\)\.toLowerCase\(\)/);
  // auth_codes nasce sem o e-mail; sincroniza só se accounts aceitar
  assert.match(signup, /recovery_email: null,\s+\}\);/);
  // colisão 23505 com e-mail: repete accounts sem vínculo, sem apagar
  // usuário/código nesse caminho e sem campo/mensagem que revele o uso
  assert.match(signup, /\(aerr as any\)\.code === "23505"[\s\S]{0,400}?inserirConta\(null\)/);
  const trechoColisao = signup.slice(signup.indexOf('"23505"'), signup.indexOf("if (aerr) {", signup.indexOf('"23505"')));
  assert.doesNotMatch(trechoColisao, /deleteUser|delete\(\)|return json|email_in_use|já está/);
  // resposta de sucesso é a mesma do signup normal
  assert.match(signup, /return json\(200, \{ ok: true, code, session: mint\.session \}\)/);
  // log de account_store sem message (detalhe pode conter o e-mail)
  assert.doesNotMatch(signup, /account_store", \(aerr as any\)\.code \?\? "", aerr\.message/);
});
