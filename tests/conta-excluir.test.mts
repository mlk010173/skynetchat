// Excluir a própria conta: regras puras + contrato da RPC/Edge Function.
// O comportamento com banco de verdade é o smoke de produção com conta
// descartável (zero linhas dela, outra conta intacta) — aqui travamos as
// recusas que não podem regredir: id no corpo, interno, admin, grants.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const {
  validarPedidoExclusao,
  ehChamadaInterna,
  ehContaAdmin,
} = await import("../supabase/functions/_shared/excluir-conta.ts");

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("corpo válido é só { confirmacao: EXCLUIR }", () => {
  assert.deepEqual(validarPedidoExclusao({ confirmacao: "EXCLUIR" }), { ok: true });
  assert.equal(validarPedidoExclusao({ confirmacao: "excluir" }).ok, false);
  assert.equal(validarPedidoExclusao({}).ok, false);
  assert.equal(validarPedidoExclusao(null).ok, false);
  assert.equal(validarPedidoExclusao("EXCLUIR").ok, false);
});

test("id no corpo é recusado (conta é a da sessão)", () => {
  for (const campo of ["id", "account_id", "user_id", "auth_user_id", "email", "dono"]) {
    const r = validarPedidoExclusao({ confirmacao: "EXCLUIR", [campo]: "outra-conta" });
    assert.equal(r.ok, false, campo);
    if (!r.ok) assert.equal(r.status, 400, campo);
  }
});

test("chamada interna (service role / x-conta-id) é recusada", () => {
  const chave = "chave-de-servico-bem-longa-123456";
  assert.equal(ehChamadaInterna({
    authorization: `Bearer ${chave}`, apikey: null, xContaId: null, chaveServico: chave,
  }), true);
  assert.equal(ehChamadaInterna({
    authorization: "Bearer jwt.do.usuario", apikey: null, xContaId: "abc", chaveServico: chave,
  }), true);
  assert.equal(ehChamadaInterna({
    authorization: "Bearer jwt.do.usuario", apikey: "anon", xContaId: null, chaveServico: chave,
  }), false);
});

test("admin por role/tier/e-mail verificado não se autoexclui", () => {
  const base = { role: "user", tier: "free", emailVerificado: null, emailsAdmin: ["dono@exemplo.com"] };
  assert.equal(ehContaAdmin(base), false);
  assert.equal(ehContaAdmin({ ...base, role: "admin" }), true);
  assert.equal(ehContaAdmin({ ...base, tier: "admin" }), true);
  assert.equal(ehContaAdmin({ ...base, emailVerificado: "Dono@Exemplo.com" }), true);
  assert.equal(ehContaAdmin({ ...base, emailVerificado: "outro@exemplo.com" }), false);
});

test("RPC: SECURITY DEFINER, só service_role, resíduos e os dois lados", () => {
  const sql = ler("supabase/migrations/20261231040000_excluir_minha_conta.sql");
  assert.match(sql, /security definer/i);
  assert.match(sql, /set search_path = ''/);
  assert.match(sql, /revoke all on function public\.excluir_minha_conta\(uuid, uuid\) from public/);
  assert.match(sql, /revoke all on function public\.excluir_minha_conta\(uuid, uuid\) from anon/);
  assert.match(sql, /revoke all on function public\.excluir_minha_conta\(uuid, uuid\) from authenticated/);
  assert.match(sql, /grant execute on function public\.excluir_minha_conta\(uuid, uuid\) to service_role/);
  assert.doesNotMatch(sql, /grant execute[^;]*to (anon|authenticated|public)/i);
  // resíduos sem FK (dono/conta em texto) e os dois lados
  for (const tabela of [
    "lembretes", "crm_atividades", "crm_negocios", "crm_contatos",
    "sandbox_arquivos", "sandbox_historico", "acc_pedidos", "acc_permissoes",
    "computer_sessions", "acc_memory", "acc_uso", "api_log", "agent_memory",
  ]) {
    assert.match(sql, new RegExp(`delete from public\\.${tabela}\\b`), tabela);
  }
  assert.match(sql, /delete from public\.accounts where id = p_account_id/);
  assert.match(sql, /delete from auth\.users where id = p_auth_user_id/);
  assert.match(sql, /conta admin nao pode ser excluida/);
  assert.match(sql, /conta e usuario divergem/);
});

test("Edge Function: sessão própria, sem resolverIdentidade interno, Firestore aborta", () => {
  const fn = ler("supabase/functions/conta-excluir/index.ts");
  assert.match(fn, /validarPedidoExclusao/);
  assert.match(fn, /ehChamadaInterna/);
  assert.match(fn, /ehContaAdmin/);
  assert.match(fn, /contaDaSessao/);
  assert.match(fn, /auth\.getUser/);
  assert.doesNotMatch(fn, /resolverIdentidade/);
  // espelho Firestore: apaga antes da RPC e aborta (502) se falhar
  assert.match(fn, /firestoreApagar\("accounts", conta\.id\)/);
  assert.ok(fn.indexOf("firestoreApagar") < fn.indexOf('rpc("excluir_minha_conta"'));
  assert.match(fn, /502/);
  const cfg = ler("supabase/config.toml");
  assert.match(cfg, /\[functions\.conta-excluir\][\s\S]*?verify_jwt = false/);
});

test("frontend: zona de perigo com EXCLUIR digitado, sem id no corpo", () => {
  const conta = ler("frontend/src/pages/Account.jsx");
  assert.match(conta, /ZONA DE PERIGO/);
  assert.match(conta, /podeExcluir/);
  const lib = ler("frontend/src/lib.js");
  assert.match(lib, /api\("conta-excluir", \{ method: "POST", body: \{ confirmacao \} \}\)/);
});
