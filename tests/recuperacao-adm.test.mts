// Frente RECUPERAÇÃO+ADM (2026-12-31): regras puras + contratos de fonte.
// Banco de verdade é smoke com conta descartável pós-migration; aqui
// travamos o que não pode regredir:
//  - recuperação rotaciona pós-uso (claim atômico, dois cofres, login
//    nunca quebra se a rotação falhar);
//  - troca de e-mail só troca/desverifica após confirmar o novo;
//  - ADM tier/role só via RPC auditada, sem auto-rebaixar/último admin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const {
  decidirTrocaEmail,
  formatarCodigo12,
  respostaMudancaAdmin,
  rotacaoPendente,
  validarMudancaAdmin,
} = await import("../supabase/functions/_shared/recuperacao-adm.ts");

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("formatarCodigo12 / rotacaoPendente", () => {
  assert.equal(formatarCodigo12("123456789012"), "1234-5678-9012");
  assert.equal(formatarCodigo12("1234-5678-9012"), "1234-5678-9012");
  assert.equal(rotacaoPendente("2026-12-31T12:00:00Z"), true);
  assert.equal(rotacaoPendente(null), false);
  assert.equal(rotacaoPendente(""), false);
  assert.equal(rotacaoPendente("lixo"), false);
});

test("troca de e-mail: mesmo verificado é no-op, resto fica pendente", () => {
  assert.deepEqual(
    decidirTrocaEmail({ emailAtual: "a@x.com", emailAtualVerificado: true, emailNovo: " A@x.com " }),
    { acao: "ja_verificado", emailNovo: "a@x.com" },
  );
  // Novo diferente: pendente — o atual verificado NÃO é desverificado aqui.
  assert.equal(
    decidirTrocaEmail({ emailAtual: "a@x.com", emailAtualVerificado: true, emailNovo: "b@x.com" }).acao,
    "pendente",
  );
  // Mesmo e-mail ainda não verificado: pendente (precisa confirmar).
  assert.equal(
    decidirTrocaEmail({ emailAtual: "a@x.com", emailAtualVerificado: false, emailNovo: "a@x.com" }).acao,
    "pendente",
  );
  assert.equal(decidirTrocaEmail({ emailNovo: "b@x.com" }).acao, "pendente");
});

test("validarMudancaAdmin: só admin, valores, auto-rebaixar, último admin", () => {
  const base = { atorId: "eu", atorRole: "admin", alvoId: "outra", alvoRole: "user", campo: "tier" as const, valor: "pro", totalAdmins: 2 };
  assert.equal(validarMudancaAdmin(base).ok, true);
  assert.equal(validarMudancaAdmin({ ...base, atorRole: "user" }).ok, false);
  assert.equal(validarMudancaAdmin({ ...base, valor: "gold" }).ok, false);
  assert.equal(validarMudancaAdmin({ ...base, campo: "role", valor: "dono" }).ok, false);
  const auto = validarMudancaAdmin({ ...base, alvoId: "eu", alvoRole: "admin", campo: "role", valor: "user" });
  assert.equal(auto.ok, false);
  if (!auto.ok) assert.equal(auto.codigo, "self_demote");
  const ultimo = validarMudancaAdmin({ ...base, alvoRole: "admin", campo: "role", valor: "dev", totalAdmins: 1 });
  assert.equal(ultimo.ok, false);
  if (!ultimo.ok) { assert.equal(ultimo.codigo, "last_admin"); assert.equal(ultimo.status, 409); }
  assert.equal(
    validarMudancaAdmin({ ...base, alvoRole: "admin", campo: "role", valor: "dev", totalAdmins: 2 }).ok,
    true,
  );
  // Promover nunca esbarra nas guardas de rebaixamento.
  assert.equal(validarMudancaAdmin({ ...base, campo: "role", valor: "admin", totalAdmins: 1 }).ok, true);
});

test("respostaMudancaAdmin traduz status da RPC", () => {
  assert.equal(respostaMudancaAdmin("ok").http, 200);
  assert.equal(respostaMudancaAdmin("unchanged").http, 200);
  assert.equal(respostaMudancaAdmin("not_admin").http, 403);
  assert.equal(respostaMudancaAdmin("not_found").http, 404);
  assert.equal(respostaMudancaAdmin("last_admin").http, 409);
  assert.equal(respostaMudancaAdmin("self_demote").http, 400);
});

test("migration: pendência, auditoria, RPCs só service_role, último admin com lock", () => {
  const sql = ler("supabase/migrations/20261231060000_recuperacao_rotacao_admin_auditoria.sql");
  assert.match(sql, /add column if not exists code_recovery_pending_at timestamptz/);
  assert.match(sql, /create table if not exists public\.admin_audit_log/);
  assert.match(sql, /actor_account_id uuid references public\.accounts/);
  assert.match(sql, /from_value text/);
  assert.match(sql, /to_value text/);
  assert.match(sql, /alter table public\.admin_audit_log enable row level security/);
  assert.match(sql, /revoke all on table public\.admin_audit_log from public, anon, authenticated/);
  for (const fn of ["reivindicar_rotacao_recuperacao\\(uuid\\)", "admin_aplicar_mudanca\\(uuid, uuid, text, text\\)"]) {
    assert.match(sql, new RegExp(`revoke all on function public\\.${fn} from public, anon, authenticated`));
    assert.match(sql, new RegExp(`grant execute on function public\\.${fn} to service_role`));
  }
  assert.doesNotMatch(sql, /grant execute[^;]*to (anon|authenticated|public)/i);
  // claim atômico + restauração possível (retorna o timestamp)
  assert.match(sql, /for update/);
  assert.match(sql, /return v_pendente/);
  // último admin: trava todas as linhas admin antes de contar
  assert.match(sql, /perform 1 from public\.accounts where role = 'admin' order by id for update/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /'last_admin'/);
  assert.match(sql, /'self_demote'/);
  // auditoria na mesma transação da mudança
  assert.match(sql, /insert into public\.admin_audit_log/);
  // confirmação de e-mail sincroniza auth_codes e recusa e-mail em uso
  assert.match(sql, /update public\.auth_codes\s+set recovery_email = lower\(p_email\)/);
  assert.match(sql, /return 'email_in_use'/);
});

test("rollback desfaz coluna/tabela/RPCs e restaura a confirmação anterior", () => {
  const sql = ler("supabase/rollbacks/20261231060000_recuperacao_rotacao_admin_auditoria_down.sql");
  assert.match(sql, /drop function if exists public\.admin_aplicar_mudanca/);
  assert.match(sql, /drop function if exists public\.reivindicar_rotacao_recuperacao/);
  assert.match(sql, /drop table if exists public\.admin_audit_log/);
  assert.match(sql, /drop column if exists code_recovery_pending_at/);
  assert.match(sql, /create or replace function public\.confirm_recovery_email_verification/);
});

test("auth: recuperação marca pendência só com e-mail enviado e não troca o código no pedido", () => {
  const fn = ler("supabase/functions/auth/index.ts");
  const pedido = fn.slice(fn.indexOf('acao === "recovery-request"'), fn.indexOf('acao === "recovery-email"'));
  assert.match(pedido, /code_recovery_pending_at: pendenteDesde/);
  assert.match(pedido, /if \(!envio\.enviado/);
  assert.doesNotMatch(pedido, /trocarCodigo\(/);
  assert.match(pedido, /decifrarCodigoLogin/); // envia o código que realmente entra
});

test("auth: login rotaciona pós-uso, devolve código novo e não quebra se falhar", () => {
  const fn = ler("supabase/functions/auth/index.ts");
  assert.match(fn, /rotacionarSeRecuperacaoPendente\(svc, alvo/);
  assert.match(fn, /codeRotated: true, newCode: codigoRotacionado/);
  // claim atômico + restaura pendência se a troca falhar
  assert.match(fn, /rpc\("reivindicar_rotacao_recuperacao"/);
  assert.match(fn, /code_recovery_pending_at: reivindicado/);
  // troca sincroniza os dois cofres e desfaz auth_codes se accounts falhar
  const troca = fn.slice(fn.indexOf("async function trocarCodigo"), fn.indexOf("async function rotacionarSeRecuperacaoPendente"));
  assert.match(troca, /sincronizarCodigoLogin\(svc, conta, novo\)/);
  assert.match(troca, /sincronizarCodigoLogin\(svc, conta, codigoAntigo\)/);
  assert.match(troca, /code_recovery_pending_at: null/);
});

test("auth: troca de e-mail não toca accounts antes de confirmar", () => {
  const fn = ler("supabase/functions/auth/index.ts");
  const salvar = fn.slice(fn.indexOf('acao === "recovery-email")'), fn.indexOf('acao === "recovery-email-verify"'));
  assert.doesNotMatch(salvar, /from\("accounts"\)\.update/);
  assert.match(salvar, /decidirTrocaEmail/);
  assert.match(salvar, /pendingEmail: email/);
  const verificar = fn.slice(fn.indexOf('acao === "recovery-email-verify"'), fn.indexOf('acao === "new-code"'));
  assert.match(verificar, /corpo\.email/);
  // status da RPC (incl. email_in_use) traduzido pelo mapeamento
  // compartilhado — detalhe em tests/recuperacao-email-colisao.test.mts
  assert.match(verificar, /respostaConfirmacaoEmail/);
  assert.match(verificar, /respostaErroConfirmacaoEmail/);
});

test("auth: ADM tier/role só via RPC auditada (503 sem migration), auditoria listável", () => {
  const fn = ler("supabase/functions/auth/index.ts");
  const adm = fn.slice(fn.indexOf('acao === "admin-set-tier"'), fn.indexOf('acao === "admin-novo-codigo"'));
  assert.match(adm, /rpc\("admin_aplicar_mudanca"/);
  assert.match(adm, /validarMudancaAdmin/);
  assert.match(adm, /503/);
  assert.doesNotMatch(adm, /from\("accounts"\)\.update\(\{ (tier|role)/);
  assert.match(fn, /acao === "admin-auditoria"/);
  assert.match(fn, /from\("admin_audit_log"\)/);
  // novo código do admin também sincroniza os dois cofres e audita
  const novo = fn.slice(fn.indexOf('acao === "admin-novo-codigo"'), fn.indexOf('acao === "admin-fila"'));
  assert.match(novo, /trocarCodigo\(svc, alvo\)/);
  assert.match(novo, /action: "novo_codigo"/);
});

test("auth-code: login rotaciona sincronizado; set_recovery_email sem verificação desligado", () => {
  const fn = ler("supabase/functions/auth-code/index.ts");
  assert.match(fn, /rotacionarSeRecuperacaoPendente\(String\(row\.user_id\), code\)/);
  assert.match(fn, /codeRotated: true, newCode: rotacao\.codigo/); // item 4: rotaciona antes de cunhar
  assert.match(fn, /rpc\("reivindicar_rotacao_recuperacao"/);
  assert.match(fn, /cifrarCodigoConta\(novo\)/);
  assert.match(fn, /gravarCodigoAuthCodes\(userId, codigoUsado\)/); // rollback
  const setEmail = fn.slice(fn.indexOf('action === "set_recovery_email"'), fn.indexOf('action === "login"'));
  assert.match(setEmail, /410/);
  assert.doesNotMatch(setEmail, /update\(\{ recovery_email/);
});

test("frontend: /admin confirma de→para, mostra auditoria e trava o próprio papel", () => {
  const adm = ler("frontend/src/pages/Admin.jsx");
  assert.match(adm, /mensagemConfirmacao\(pendente\)/);
  assert.match(adm, /admin-auditoria/);
  assert.match(adm, /disabled=\{busy \|\| souEu\}/);
  assert.match(adm, /admin-set-tier|admin-set-role/);
  const login = ler("frontend/src/pages/Login.jsx");
  assert.match(login, /data\.newCode/);
  assert.match(login, /GUARDEI, ENTRAR/);
  const conta = ler("frontend/src/pages/Account.jsx");
  assert.match(conta, /pendenteEmail/);
  assert.doesNotMatch(conta, /setVerificado\(false\);\s*\n\s*setCodigoEnviado\(true\)/);
});
