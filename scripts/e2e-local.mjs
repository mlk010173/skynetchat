#!/usr/bin/env node
// E2E local descartável (auditoria 30, agente 29 P1-1): serve o build
// (frontend/dist, ou site/ com E2E_DIR=site) num servidor estático local,
// abre no Chromium (desktop + mobile), bloqueia TODA rede externa
// (nenhuma chamada a produção/Supabase) e exige: app monta, composer
// presente, tema claro aplicável e zero pageerror. Não usa conta nem
// código de acesso — nada de produção, nada gravado em relatório.
// Uso: node scripts/e2e-local.mjs   (requer playwright + chromium)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { chromium } from "playwright";

const RAIZ = process.env.E2E_DIR || "frontend/dist";
const TIPOS = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".txt": "text/plain",
};

const servidor = createServer(async (req, res) => {
  try {
    let caminho = decodeURIComponent(new URL(req.url, "http://local").pathname);
    if (caminho === "/") caminho = "/index.html";
    const arquivo = join(RAIZ, normalize(caminho).replace(/^(\.\.[/\\])+/, ""));
    const corpo = await readFile(arquivo);
    res.writeHead(200, { "content-type": TIPOS[extname(arquivo)] || "application/octet-stream" });
    res.end(corpo);
  } catch {
    res.writeHead(404); res.end("nao encontrado");
  }
});
await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${servidor.address().port}`;
console.log(`E2E servindo ${RAIZ} em ${base} (rede externa bloqueada)`);

let falhas = 0;
const ok = (t) => console.log(`  ok ${t}`);
const falhou = (t) => { console.log(`  FALHA ${t}`); falhas++; };

const navegador = await chromium.launch();
try {
  for (const [nome, viewport] of [["desktop", { width: 1440, height: 900 }], ["mobile", { width: 390, height: 844 }]]) {
    const contexto = await navegador.newContext({ viewport });
    // Só localhost: Supabase/Render/fontes externas abortam (offline honesto)
    await contexto.route("**/*", (rota) => {
      const url = rota.request().url();
      return url.startsWith(base) || url.startsWith("data:") || url.startsWith("blob:")
        ? rota.continue() : rota.abort();
    });
    const pagina = await contexto.newPage();
    const erros = [];
    pagina.on("pageerror", (e) => erros.push(String(e.message).slice(0, 160)));
    await pagina.goto(`${base}/#/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    const composer = pagina.locator('input[aria-label="Mensagem"], textarea[aria-label="Mensagem"]').first();
    try {
      await composer.waitFor({ state: "visible", timeout: 20000 });
      ok(`${nome}: app monta e composer visível`);
    } catch { falhou(`${nome}: composer não apareceu`); }
    const texto = await pagina.textContent("body").catch(() => "");
    if (/SKYNET/i.test(texto || "")) ok(`${nome}: marca SKYNET presente`);
    else falhou(`${nome}: marca SKYNET ausente`);
    // tema claro: token de fundo inverte de verdade (agente 03 P1-1)
    const fundoClaro = await pagina.evaluate(() => {
      document.documentElement.dataset.theme = "white";
      return getComputedStyle(document.documentElement).getPropertyValue("--sk-bg").trim();
    }).catch(() => "");
    if (fundoClaro && fundoClaro !== "#0a0a0b") ok(`${nome}: tema claro aplica (--sk-bg=${fundoClaro})`);
    else falhou(`${nome}: tema claro não aplicou (--sk-bg=${fundoClaro || "vazio"})`);
    if (erros.length) falhou(`${nome}: pageerror(s): ${erros.join(" | ")}`);
    else ok(`${nome}: zero pageerror`);
    await contexto.close();
  }
} finally {
  await navegador.close();
  servidor.close();
}
console.log(falhas ? `E2E FALHOU (${falhas})` : "E2E ok (desktop + mobile, offline)");
process.exit(falhas ? 1 : 0);
