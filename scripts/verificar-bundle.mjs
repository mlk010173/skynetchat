#!/usr/bin/env node
// Verificação de segredos no bundle publicado (site/ ou dist/).
//
// Uso: node scripts/verificar-bundle.mjs [diretorio]   (padrão: site)
//
// Falha (exit 1) se encontrar padrão de segredo real. A chave anon do
// Supabase é pública por design (protegida por RLS) e NÃO é sinalizada;
// já um JWT com role service_role no bundle é vazamento grave e falha.
// Nunca imprime o valor encontrado — só arquivo e tipo do padrão.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname } from "node:path";

const raiz = process.argv[2] ?? "site";
const EXTENSOES = new Set([".js", ".mjs", ".html", ".css", ".json", ".txt", ".map"]);

const PADROES = [
  ["chave NVIDIA (nvapi-)", /nvapi-[A-Za-z0-9_-]{10,}/],
  ["chave OpenAI/compatível (sk-)", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ["token GitHub", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["chave AWS", /\bAKIA[0-9A-Z]{16}\b/],
  ["chave privada PEM", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["service_role nomeado", /SUPABASE_SERVICE_ROLE(?:_KEY)?\s*[:=]\s*["'][^"']{8,}["']/],
  ["segredo nomeado com valor", /\b(?:AGENT_TOKEN|OPENAI_API_KEY|AUTH_CODE_PEPPER|CODE_ENC_KEY|TICK_TOKEN|SKYNET_OPS_KEY)\s*[:=]\s*["'][^"']{8,}["']/],
];

function* arquivos(dir) {
  for (const nome of readdirSync(dir)) {
    const caminho = join(dir, nome);
    const info = statSync(caminho);
    if (info.isDirectory()) yield* arquivos(caminho);
    else if (EXTENSOES.has(extname(nome))) yield caminho;
  }
}

/** JWTs do bundle: só o claim role importa; anon é público, service_role não. */
function jwtServiceRole(texto) {
  for (const m of texto.matchAll(/\beyJ[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\b/g)) {
    try {
      const payload = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
      if (payload?.role === "service_role") return true;
    } catch {
      /* não é JWT legível: ignora */
    }
  }
  return false;
}

let examinados = 0;
const achados = [];
for (const caminho of arquivos(raiz)) {
  examinados += 1;
  const texto = readFileSync(caminho, "utf8");
  for (const [nome, padrao] of PADROES) {
    if (padrao.test(texto)) achados.push(`${caminho}: ${nome}`);
  }
  if (jwtServiceRole(texto)) achados.push(`${caminho}: JWT service_role do Supabase`);
}

if (achados.length) {
  console.error(`verificar-bundle: ${achados.length} possível(is) segredo(s) em ${raiz}/ (valores omitidos):`);
  for (const a of achados) console.error(`  - ${a}`);
  process.exit(1);
}
console.log(`verificar-bundle: ok — ${examinados} arquivo(s) em ${raiz}/ sem padrão de segredo.`);
