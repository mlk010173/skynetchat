#!/usr/bin/env node
// Smoke pós-deploy: baixa o index de cada host e TODOS os chunks referenciados
// (recursivo, incluindo lazy) exigindo HTTP 200 em todos. Nasceu do P0 de
// 2026-12-31 (31/47 chunks 404 nos dois hosts, site preso no skeleton).
// Uso: node scripts/smoke-chunks.mjs [base...]
const bases = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["https://skynetchat-xi.vercel.app", "https://mlk010173.github.io/skynetchat"];

let falhou = false;
for (const base of bases) {
  const raiz = base.replace(/\/$/, "");
  const vistos = new Set();
  const fila = [];
  const buscar = async (path) => {
    try {
      const r = await fetch(raiz + path);
      return { status: r.status, corpo: await r.text() };
    } catch (e) {
      return { status: String(e.cause?.code || e.message), corpo: "" };
    }
  };
  const index = await buscar("/");
  if (index.status !== 200) {
    console.log(`${raiz} index ${index.status} FALHA`);
    falhou = true;
    continue;
  }
  for (const m of index.corpo.matchAll(/assets\/([\w\-.]+)/g)) fila.push(m[1]);
  const resultados = new Map();
  while (fila.length) {
    const nome = fila.pop();
    if (vistos.has(nome)) continue;
    vistos.add(nome);
    const r = await buscar("/assets/" + nome);
    resultados.set(nome, r.status);
    if (r.status === 200 && nome.endsWith(".js")) {
      for (const m of r.corpo.matchAll(/["'](?:\.\/)?([\w\-]+-[\w\-]{6,}\.(?:js|css))["']/g))
        if (!vistos.has(m[1])) fila.push(m[1]);
      for (const m of r.corpo.matchAll(/assets\/([\w\-.]+)/g))
        if (!vistos.has(m[1])) fila.push(m[1]);
    }
  }
  const ruins = [...resultados].filter(([, s]) => s !== 200);
  console.log(`${raiz} chunks ${resultados.size - ruins.length}/${resultados.size} ok`);
  for (const [nome, s] of ruins) console.log(`  FALHA ${s} assets/${nome}`);
  if (ruins.length) falhou = true;
}
process.exit(falhou ? 1 : 0);
