// RBAC frente 6/10: bypasses de permissão fechados em 2026-12-31.
// - piso de consentimento: terminal/sandbox/deploy/mcp/devtool não descem
//   de "critico" (nem infra de "leve"), nem por linha antiga no banco;
// - ADM por e-mail verificado propaga plano efetivo (edge libera, Render
//   não recusa) e vale no chat;
// - role dev via app_metadata vale em todos os caminhos (roleEfetiva);
// - matriz de permissões concorda com podeAvancado (dev = adm);
// - sandbox curl anti-SSRF; interno sem conta não usa pasta/sessão comum;
// - aprovar/retentar tarefa no Render não executa avançado p/ plano free.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const plano = await import("../supabase/functions/_shared/plano.ts");
const politica = await import("../supabase/functions/_shared/politica.ts");
const ssrf = await import("../supabase/functions/_shared/ssrf.ts");
process.env.SKYNET_AGENT_NO_LISTEN = "1";
process.env.AGENT_TOKEN = "token-de-teste";
const A = await import("../server/agent.mjs");

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("piso: critico nao desce p/ leve/livre, nem com linha antiga gravada", () => {
  for (const f of ["terminal", "sandbox", "deploy", "mcp", "devtool"]) {
    assert.equal(politica.politicaEfetiva(f, "livre"), "critico", f);
    assert.equal(politica.politicaEfetiva(f, "leve"), "critico", f);
    assert.equal(politica.politicaEfetiva(f, "critico"), "critico", f);
    assert.equal(politica.politicaEfetiva(f, "bloqueado"), "bloqueado", f);
    assert.equal(politica.escolhaPermitida(f, "livre").ok, false, f);
    assert.equal(politica.escolhaPermitida(f, "bloqueado").ok, true, f);
  }
  // infra: piso leve (1x/dia), pode subir p/ critico/bloqueado
  assert.equal(politica.politicaEfetiva("infra", "livre"), "leve");
  assert.equal(politica.escolhaPermitida("infra", "livre").ok, false);
  assert.equal(politica.escolhaPermitida("infra", "critico").ok, true);
  // leve comum continua escolha do dono; invalido cai no padrao
  assert.equal(politica.politicaEfetiva("imagem", "livre"), "leve"); // piso estrito (auditoria auth-perm): leve nao desce p/ livre
  assert.equal(politica.politicaEfetiva("terminal", "qualquer"), "critico");
  assert.equal(politica.politicaEfetiva("imagem", null), "leve");
  // ferramenta desconhecida nao grava politica
  assert.equal(politica.escolhaPermitida("inventada", "livre").ok, false);
});

test("planoEfetivo: ADM por e-mail vai admin p/ o Render; free segue free", () => {
  assert.deepEqual(plano.planoEfetivo({ tier: "free", role: "user", admin: true }),
    { tier: "admin", role: "admin" });
  assert.deepEqual(plano.planoEfetivo({ tier: "free", role: "user" }),
    { tier: "free", role: "user" });
  assert.deepEqual(plano.planoEfetivo({ tier: "pro", role: "user" }),
    { tier: "pro", role: "user" });
  assert.deepEqual(plano.planoEfetivo({}), { tier: "free", role: "user" });
});

test("roleEfetiva: app_metadata dev/admin vale; user_metadata nunca entra", () => {
  assert.equal(plano.roleEfetiva("user", "dev"), "dev");
  assert.equal(plano.roleEfetiva("user", "admin"), "admin");
  assert.equal(plano.roleEfetiva("dev", "user"), "dev");
  assert.equal(plano.roleEfetiva("admin", "dev"), "admin");
  assert.equal(plano.roleEfetiva("user", "superuser"), "user");
  assert.equal(plano.roleEfetiva(null, null), "user");
  // e o resultado libera avancado igual em todo caminho
  assert.equal(plano.podeAvancado({ tier: "free", role: plano.roleEfetiva("user", "dev") }), true);
});

test("modoDaConta concorda com podeAvancado (dev/owner/dono = adm)", () => {
  assert.equal(plano.modoDaConta({ logado: false }), "novato");
  assert.equal(plano.modoDaConta({ logado: true, tier: "free", role: "user" }), "cliente");
  assert.equal(plano.modoDaConta({ logado: true, tier: "pro", role: "user" }), "pro");
  for (const role of ["dev", "admin", "owner", "dono"]) {
    assert.equal(plano.modoDaConta({ logado: true, tier: "free", role }), "adm", role);
  }
  assert.equal(plano.modoDaConta({ logado: true, tier: "admin", role: "user" }), "adm");
});

test("sandbox curl: so https publico (anti-SSRF)", () => {
  for (const ruim of [
    "http://example.com", "https://localhost/x", "https://127.0.0.1/x",
    "https://10.0.0.5/x", "https://192.168.1.1/x", "https://172.16.0.1/x",
    "https://169.254.169.254/latest/meta-data", "https://[::1]/x",
    "https://[fe80::1]/x", "https://[fd00::1]/x", "https://[::ffff:127.0.0.1]/x",
    "https://interno.local/x", "https://svc.internal/x", "https://intranet/x",
    "https://user:pass@example.com/x", "ftp://example.com", "nao-e-url", "",
  ]) {
    assert.equal(ssrf.urlPublicaHttps(ruim).ok, false, ruim);
  }
  assert.equal(ssrf.urlPublicaHttps("https://example.com/pagina").ok, true);
  assert.equal(ssrf.urlPublicaHttps("https://8.8.8.8/x").ok, true);
});

async function chamar(method: string, url: string, headers: Record<string, string>, corpo?: unknown) {
  const res: any = { code: 0, body: "", writeHead(c: number) { this.code = c; }, setHeader() {}, end(b: string) { this.body = b; } };
  const req: any = {
    method, url,
    headers: { authorization: "Bearer token-de-teste", ...headers },
    async *[Symbol.asyncIterator]() { if (corpo !== undefined) yield JSON.stringify(corpo); },
  };
  await A.handler(req, res);
  return { code: res.code, dados: JSON.parse(res.body || "{}") };
}
const FREE = { "x-skynet-tier": "free", "x-skynet-role": "user" };
const PRO = { "x-skynet-tier": "pro", "x-skynet-role": "user" };
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("render: aprovar tarefa com terminal como free = 403; como pro executa", async () => {
  const criada = await chamar("POST", "/engine/tasks", PRO, {
    titulo: "rbac", passos: [{ toolId: "terminal", agenteId: "code", args: { cmd: "pwd" } }],
  });
  assert.ok([200, 201].includes(criada.code), JSON.stringify(criada.dados));
  const id = criada.dados.tarefa.id;
  await espera(150); // passo sensivel para em waiting_approval
  const negada = await chamar("POST", `/engine/tasks/${id}/approve`, FREE, {});
  assert.equal(negada.code, 403);
  assert.equal(negada.dados.codigo, "plano_sem_acesso");
  const aprovada = await chamar("POST", `/engine/tasks/${id}/approve`, PRO, {});
  assert.equal(aprovada.code, 200);
  assert.equal(aprovada.dados.tarefa.estado, "completed");
});

test("contrato: piso aplicado na edge (politicaDa, painel, endpoint, decidir)", () => {
  const perm = ler("supabase/functions/_shared/permissoes.ts");
  assert.match(perm, /politicaDaLinha\(ferramenta, linha\.politica, linha\.aprovado_em\)/);
  assert.match(perm, /politicaDaLinha\(ferramenta, p\.politica, p\.aprovado_em\)/);
  const fn = ler("supabase/functions/permissoes/index.ts");
  assert.match(fn, /escolhaPermitida\(ferramenta, politica\)/);
  assert.match(fn, /typeof corpo\.autorizar !== "boolean"/);
  assert.match(fn, /modoDaConta\(\{ logado: true, papel, tier, role \}\)/);
});

test("contrato: ADM por e-mail e identidade unica em todos os caminhos", () => {
  const ident = ler("supabase/functions/_shared/identidade.ts");
  assert.match(ident, /roleEfetiva\(dono\?\.role, \(user as any\)\.app_metadata\?\.role\)/);
  assert.match(ident, /export function planoHeaders/);
  for (const fn of ["agent", "agent-exec"]) {
    assert.match(ler(`supabase/functions/${fn}/index.ts`), /planoHeaders\(ident\)\.tier/, fn);
  }
  const computer = ler("supabase/functions/computer/index.ts");
  assert.match(computer, /ident\.interno && !ident\.contaId/);
  assert.match(computer, /planoHeaders\(ident\)/);
  assert.match(computer, /adminEmail/);
  const sandbox = ler("supabase/functions/sandbox/index.ts");
  assert.match(sandbox, /ident\.interno && !ident\.contaId/);
  assert.match(sandbox, /urlPublicaHttps\(args\[0\]/);
  assert.match(sandbox, /redirect: "manual"/);
  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /ehEmailAdmin\(conta\.recovery_email, conta\.recovery_email_verified\)/);
  assert.match(chat, /emailAdminJwt/);
  assert.match(chat, /conta \? null : jwtDoUsuario/);
  // dev via app_metadata nao pula mais a checagem de conta bloqueada
  assert.doesNotMatch(chat, /!conta && userId && papel !== "dev"/);
});

test("migration: dominio fechado + default critico + revoke sensiveis", () => {
  const mig = ler("supabase/migrations/20261231110000_rbac_piso_permissoes.sql");
  assert.match(mig, /accounts_tier_dominio/);
  assert.match(mig, /acc_permissoes_politica_dominio/);
  assert.match(mig, /set default 'critico'/);
  assert.match(mig, /revoke all on table/);
});
