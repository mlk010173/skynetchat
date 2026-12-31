// Frente 4/10 backend/banco — RLS/policies/grants de RPC e exposição de
// service_role. Testes estáticos (sem banco local): a migration de hardening
// precisa classificar TODA tabela e função criada nas migrations, nunca
// conceder nada a anon, e o frontend/bundle não pode conter JWT service_role.
// Rodar: node --test tests/rls-isolamento.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const raiz = new URL("..", import.meta.url).pathname;
const ler = (p) => readFileSync(join(raiz, p), "utf8");
const HARDENING = "supabase/migrations/20261231100000_rls_isolamento_hardening.sql";
const sql = ler(HARDENING);
const rollback = ler(
  "supabase/rollbacks/20261231100000_rls_isolamento_hardening_down.sql",
);

function arquivos(dir, exts) {
  const out = [];
  for (const nome of readdirSync(join(raiz, dir))) {
    const caminho = join(dir, nome);
    const info = statSync(join(raiz, caminho));
    if (info.isDirectory()) out.push(...arquivos(caminho, exts));
    else if (exts.some((e) => nome.endsWith(e))) out.push(caminho);
  }
  return out;
}

const migrations = arquivos("supabase/migrations", [".sql"])
  .filter((p) => !p.endsWith("20261231100000_rls_isolamento_hardening.sql"))
  .map(ler)
  .join("\n");

test("toda tabela criada nas migrations está classificada no hardening", () => {
  const tabelas = new Set(
    [...migrations.matchAll(
      /create table(?: if not exists)?\s+(?:public\.)?"?([a-z_]+)"?\s*\(/gi,
    )].map((m) => m[1].toLowerCase()),
  );
  assert.ok(tabelas.size >= 45, `inventário pequeno demais: ${tabelas.size}`);
  for (const tabela of tabelas) {
    assert.ok(
      sql.includes(`'${tabela}'`),
      `tabela ${tabela} sem classificação (servidor/cliente) no hardening`,
    );
  }
});

test("toda função criada nas migrations/schema está classificada", () => {
  const fontes = migrations + ler("supabase/schema.sql");
  const funcoes = new Set(
    [...fontes.matchAll(
      /create (?:or replace )?function\s+(?:public\.)?"?([a-z_]+)"?\s*\(/gi,
    )].map((m) => m[1].toLowerCase()),
  );
  assert.ok(funcoes.size >= 18, `inventário pequeno demais: ${funcoes.size}`);
  for (const funcao of funcoes) {
    assert.ok(
      sql.includes(`'${funcao}'`),
      `função ${funcao} sem grant explícito no hardening`,
    );
  }
});

test("hardening nunca concede nada a anon nem a public", () => {
  for (const linha of sql.split("\n")) {
    if (/grant/i.test(linha) && !/revoke/i.test(linha)) {
      assert.doesNotMatch(
        linha,
        /\bto\s+(public|anon)\b/i,
        `grant para cliente anônimo: ${linha.trim()}`,
      );
    }
  }
  assert.match(sql, /revoke all on table public\.%I from public, anon, authenticated/);
});

test("tabelas sensíveis são só do servidor (sem grant de cliente)", () => {
  const blocoServidor = sql.slice(
    sql.indexOf("1a) Só servidor"),
    sql.indexOf("1b) Cliente autenticado"),
  );
  for (const tabela of [
    "accounts", "acc_sessions", "auth_codes", "api_keys",
    "recovery_email_verifications", "email_outbox", "sandbox_arquivos",
    "crm_contatos", "admin_audit_log", "computer_sessions",
  ]) {
    assert.ok(
      blocoServidor.includes(`'${tabela}'`),
      `${tabela} deveria estar no bloco só-servidor`,
    );
  }
});

test("cliente só recebe as operações do contrato nas tabelas diretas", () => {
  // uso real do frontend: replay lê activity, painel lê runs, conversas lê
  // mensagens; escrita de runs/agent_memory/image_jobs é do servidor.
  for (const [tabela, ops] of [
    ["messages", "select"],
    ["automations_runs", "select"],
    ["agent_memory", "select"],
    ["image_jobs", "select"],
    ["agent_activity_events", "select"],
    ["notifications", "select, update"],
    ["user_settings", "select, insert, update"],
  ]) {
    assert.ok(
      sql.includes(`('${tabela}',`) && sql.includes(`'${ops}')`),
      `${tabela} deveria ser apenas: ${ops}`,
    );
  }
});

test("política de dono duplo exige consistência (sem contaminação cruzada)", () => {
  assert.match(sql, /user_id is null or %1\$I\.user_id = \(select auth\.uid\(\)\)/);
  assert.match(sql, /account_id is null[\s\S]{0,80}conta_vinculada\(%1\$I\.account_id\)/);
  // conversas: escrita não aceita account_id alheio
  assert.match(sql, /dono_conversas_insert/);
  assert.match(sql, /conversations\.account_id is null/);
  // resumo/chunk só em pai do próprio dono
  assert.match(sql, /memoria_resumos_insert_own[\s\S]{0,300}conversations c/);
  assert.match(sql, /knowledge_chunks\.document_id/);
  // nome legado da policy de atividades é derrubado (senão OR permissivo fica)
  assert.match(sql, /drop policy if exists "atividades leitura propria"/);
});

test("RPCs de negócio só service_role; conta_vinculada é a exceção", () => {
  for (const rpc of [
    "buscar_memorias", "match_memories", "search_conversations",
    "reservar_execucao", "excluir_minha_conta", "admin_aplicar_mudanca",
    "acc_consumir_mensagem", "rate_bater", "consume_image_quota",
  ]) {
    assert.ok(sql.includes(`'${rpc}'`), `${rpc} fora da lista service_role`);
  }
  assert.match(
    sql,
    /revoke all on function %s from public, anon, authenticated/,
  );
  assert.match(sql, /grant execute on function %s to service_role/);
  // trigger não é RPC e on_new_user (definer) ganha search_path fixo
  assert.match(sql, /'on_new_user'/);
  assert.match(sql, /set search_path = public, pg_catalog/);
});

test("migration é guardada/idempotente e tem rollback", () => {
  assert.match(sql, /to_regclass\('public\.' \|\| t\) is not null/);
  assert.match(sql, /drop policy if exists/);
  assert.match(sql, /alter default privileges in schema public/);
  assert.ok(rollback.includes("grant all on table"));
  assert.match(rollback, /REABRE/);
});

function rolesJwt(texto) {
  const roles = [];
  for (const m of texto.matchAll(/\beyJ[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\b/g)) {
    try {
      const payload = JSON.parse(
        Buffer.from(m[1], "base64url").toString("utf8"),
      );
      if (payload?.role) roles.push(payload.role);
    } catch {
      /* não é JWT legível */
    }
  }
  return roles;
}

test("frontend e bundle não expõem service_role (só anon público)", () => {
  for (const arquivo of [
    ...arquivos("frontend/src", [".js", ".jsx"]),
    ...arquivos("site", [".js", ".html"]),
  ]) {
    const texto = ler(arquivo);
    assert.ok(
      !rolesJwt(texto).includes("service_role"),
      `JWT service_role em ${arquivo}`,
    );
    assert.doesNotMatch(
      texto,
      /SUPABASE_SERVICE_ROLE(?:_KEY)?\s*[:=]\s*["'][^"']{8,}["']/,
      `service_role nomeado com valor em ${arquivo}`,
    );
  }
  const env = ler("frontend/.env.production");
  assert.deepEqual(rolesJwt(env), ["anon"]);
  assert.doesNotMatch(env, /SERVICE_ROLE/);
});

test("verificar-bundle aprova o espelho site/", () => {
  const saida = execFileSync(
    process.execPath,
    ["scripts/verificar-bundle.mjs", "site"],
    { cwd: raiz, encoding: "utf8" },
  );
  assert.match(saida, /verificar-bundle: ok/);
});
