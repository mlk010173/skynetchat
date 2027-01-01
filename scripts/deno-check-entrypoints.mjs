#!/usr/bin/env node
// deno check em TODOS os entrypoints das Edge Functions (auditoria 30,
// agentes 02/19): antes nenhum typecheck rodava e import duplicado
// derrubou agent/agent-exec/imagem em produção sem o CI ver.
//
// Regras:
// - Erro de BOOT reprova sempre: sintaxe (TS1xxx), identificador
//   duplicado (TS2300) e módulo não encontrado (TS2307).
// - Dívida de tipos pré-existente entra como baseline (ratchet): pode
//   diminuir (avisa p/ atualizar), nunca aumentar nem surgir em função
//   nova. Baseline medido em 2027-01-01 com deno 2.9.10 sobre c1cd7e3;
//   os 6/6/8 de agent/agent-exec/imagem são o P0 de boot (TS2300) —
//   após o P0, caem p/ 0 e o baseline deve ser zerado neles.
// Uso: node scripts/deno-check-entrypoints.mjs  (DENO_BIN p/ caminho)
import { spawnSync } from "node:child_process";
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const BASELINE = {
  agent: 6, "agent-exec": 6, auth: 2, chat: 41, conversations: 6,
  devtool: 2, imagem: 8, sandbox: 2, status: 2,
};
const BOOT = /TS(1\d{3}|2300|2307) \[ERROR\]/;
const [bin, ...prefixo] = (process.env.DENO_BIN || "deno").split(" ").filter(Boolean);

const raiz = "supabase/functions";
const funcoes = readdirSync(raiz, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name !== "_shared" && existsSync(join(raiz, d.name, "index.ts")))
  .map((d) => d.name).sort();

let falhou = false;
for (const nome of funcoes) {
  const r = spawnSync(bin, [...prefixo, "check", "--node-modules-dir=none", join(raiz, nome, "index.ts")],
    { encoding: "utf8", timeout: 180_000 });
  const saida = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.replace(/\u001b\[[0-9;]*m/g, "");
  const erros = (saida.match(/TS\d+ \[ERROR\]/g) ?? []).length;
  const teto = BASELINE[nome] ?? 0;
  if (r.error) { console.log(`FALHA ${nome}: deno não executou (${r.error.message})`); falhou = true; continue; }
  if (BOOT.test(saida)) {
    console.log(`FALHA ${nome}: erro de boot (sintaxe/duplicado/módulo) — ${erros} erro(s)`);
    falhou = true;
  } else if (erros > teto) {
    console.log(`FALHA ${nome}: ${erros} erros de tipo > baseline ${teto} (regressão)`);
    falhou = true;
  } else if (erros < teto) {
    console.log(`ok    ${nome}: ${erros} erros (baseline ${teto} — atualizar baseline p/ ${erros})`);
  } else {
    console.log(`ok    ${nome}: ${erros} erros${teto ? " (baseline)" : ""}`);
  }
  if ((BOOT.test(saida) || erros > teto)) {
    for (const linha of saida.split("\n").filter((l) => /TS\d+ \[ERROR\]/.test(l)).slice(0, 12)) {
      console.log(`      ${linha.trim()}`);
    }
  }
}
console.log(falhou ? "deno check FALHOU" : `deno check ok (${funcoes.length} entrypoints)`);
process.exit(falhou ? 1 : 0);
