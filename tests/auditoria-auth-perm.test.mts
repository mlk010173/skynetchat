// Auditoria AUTH/PERMISSÕES/FERRAMENTAS/AGENTES (2026-12-31).
// Regressões dos incidentes provados ao vivo com contas descartáveis:
// piso de consentimento, replay de autorização, corrida no decidir,
// decidir sem campo autorizando, get_code devolvendo código permanente.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { aplicarPiso, modoDaConta, PADROES, pisoPolitica } from "../supabase/functions/_shared/politica.ts";

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("piso: crítica nunca vira livre/leve; leve nunca vira livre", () => {
  for (const f of ["terminal", "sandbox", "mcp", "deploy", "devtool"]) {
    assert.equal(aplicarPiso(f, "livre"), "critico", f);
    assert.equal(aplicarPiso(f, "leve"), "critico", f);
    assert.equal(aplicarPiso(f, "bloqueado"), "bloqueado", f);
  }
  for (const f of ["imagem", "widget", "arquivo", "lembrete", "infra"]) {
    assert.equal(aplicarPiso(f, "livre"), "leve", f);
    assert.equal(aplicarPiso(f, "critico"), "critico", f);
  }
  assert.equal(aplicarPiso("calcular", "bloqueado"), "bloqueado");
  assert.equal(aplicarPiso("ferramenta_inventada", "livre"), "critico");
  assert.equal(aplicarPiso("terminal", "lixo"), "critico");
  assert.equal(pisoPolitica("lembrete"), "leve");
  assert.equal(PADROES.habilidade, "livre");
});

test("modoDaConta: admin/owner/dono são adm, não cliente", () => {
  assert.equal(modoDaConta({ logado: false }), "novato");
  assert.equal(modoDaConta({ logado: true, papel: "admin", tier: "free" }), "adm");
  assert.equal(modoDaConta({ logado: true, papel: "dev" }), "adm");
  assert.equal(modoDaConta({ logado: true, papel: "owner" }), "adm");
  assert.equal(modoDaConta({ logado: true, tier: "admin" }), "adm");
  assert.equal(modoDaConta({ logado: true, tier: "pro" }), "pro");
  assert.equal(modoDaConta({ logado: true, tier: "free" }), "cliente");
});

test("contrato: replay de autorização fechado (expiração + continuado + claim)", () => {
  const s = ler("supabase/functions/_shared/permissoes.ts");
  assert.match(s, /if \(data\.continuado_em\) return null/);
  assert.match(s, /expira_em.*<= Date\.now\(\)/s);
  assert.match(s, /\.is\("continuado_em", null\)/);
  assert.match(s, /marcarContinuado\(id: string\): Promise<boolean>/);
  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /const reivindicou = await marcarContinuado/);
  assert.match(chat, /if \(!reivindicou\) retomada = null/);
});

test("contrato: decidir/autorizacaoVale com claim atômico de estado", () => {
  const s = ler("supabase/functions/_shared/permissoes.ts");
  // claim inclui expiração/continuado: expirado ou já retomado não consome
  assert.match(s, /\.eq\("estado", "pendente"\)\s*\n\s*\.gt\("expira_em", new Date\(\)\.toISOString\(\)\)\s*\n\s*\.select\("id"\)/);
  assert.match(s, /\.eq\("estado", "autorizado"\)\s*\n\s*\.is\("continuado_em", null\)/);
  // autorizar não rebaixa política própria critico/bloqueado
  assert.match(s, /atual\.politica === "leve"/);
});

test("contrato: endpoint permissoes exige piso, ferramenta conhecida e booleano", () => {
  const s = ler("supabase/functions/permissoes/index.ts");
  assert.match(s, /politica_abaixo_do_piso/);
  assert.match(s, /escolhaPermitida\(ferramenta, politica\)/);
  assert.match(ler("supabase/functions/_shared/politica.ts"), /Ferramenta desconhecida/);
  assert.match(s, /typeof corpo\.autorizar !== "boolean"/);
  assert.doesNotMatch(s, /autorizar !== false/);
  assert.match(s, /aprovado_em: null/);
});

test("contrato: get_code desligado, ferramenta do modelo passa pela política", () => {
  const ac = ler("supabase/functions/auth-code/index.ts");
  assert.match(ac, /get_code_disabled/);
  assert.doesNotMatch(ac, /code: await aesDecrypt/);
  const chat = ler("supabase/functions/chat/index.ts");
  assert.match(chat, /politicaModelo !== "livre"/);
  // bloqueado no clique direto é fail-closed
  assert.match(ler("supabase/functions/agent/index.ts"), /ferramentaBloqueada\(donos, tool\)\.catch\(\(\) => true\)/);
  assert.match(ler("supabase/functions/imagem/index.ts"), /ferramentaBloqueada\(donos, "imagem"\)\.catch\(\(\) => true\)/);
});

test("contrato: token de link de e-mail sai também da query string", () => {
  const s = ler("frontend/src/auth.jsx");
  // frente A: limpeza imediata via urlSemSegredos (search+hash) antes de await
  assert.match(s, /urlSemSegredos\(window\.location\.href\)/);
  assert.match(ler("frontend/src/auth-helpers.js"), /delete\(k\)|\.delete\(/);
  assert.doesNotMatch(s, /\$\{window\.location\.search\}\$\{rota\}/);
});
