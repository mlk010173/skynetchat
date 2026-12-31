// Conectores públicos sem chave + honestidade do catálogo de 568.
// Sem rede: fetch é injetado. O teste ao vivo (rede real) é manual:
// node scripts/testar-conectores-publicos.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CONECTORES_PUBLICOS, IDS_PUBLICOS, executarConector, itensDeFeed, limparCacheConectores, urlPublicaSegura,
} from "../supabase/functions/_shared/conectores-publicos.ts";

const catalogo = JSON.parse(readFileSync(new URL("../frontend/src/data/connectors.json", import.meta.url), "utf8"));
const registry = JSON.parse(readFileSync(new URL("../integrations/registry.json", import.meta.url), "utf8"));

const fetchJson = (corpo: unknown, status = 200) => async () =>
  new Response(JSON.stringify(corpo), { status, headers: { "Content-Type": "application/json" } });

test("catálogo: 568 entradas, contagem fecha e os dois JSONs são idênticos", () => {
  assert.equal(catalogo.total, 568);
  assert.equal(catalogo.connectors.length, 568);
  assert.equal(Object.values(catalogo.contagem).reduce((a: number, b: any) => a + b, 0), 568);
  assert.deepEqual(catalogo.connectors, registry.connectors);
  const ids = catalogo.connectors.map((c: any) => c.id);
  assert.equal(new Set(ids).size, 568, "sem id duplicado");
});

test("catálogo: ativo = só adaptador real testado (32); MCP/cron são capacidade interna", () => {
  const ativos = catalogo.connectors.filter((c: any) => c.status === "ativo").map((c: any) => c.id);
  assert.equal(ativos.length, 32);
  assert.deepEqual(ativos.sort(), [...IDS_PUBLICOS].sort());
  assert.deepEqual(
    catalogo.connectors.filter((c: any) => c.status === "capacidade_interna").map((c: any) => c.id).sort(),
    ["cron-scheduler", "mcp-server"],
  );
  // condições não-comerciais marcadas no catálogo (decisão 2026-12-31)
  for (const id of ["open-meteo", "bbc-rss", "google-news-rss"]) {
    assert.match(catalogo.connectors.find((c: any) => c.id === id).condicoes, /NÃO COMERCIAL/, id);
  }
  assert.match(catalogo.connectors.find((c: any) => c.id === "nominatim").condicoes, /1 req\/s/);
  assert.match(catalogo.connectors.find((c: any) => c.id === "arxiv-api").condicoes, /3s/);
  // metadados do patch passo 1 (kind/access/usageNote) preservados na classificação
  const porId = new Map(catalogo.connectors.map((c: any) => [c.id, c]));
  assert.equal(porId.get("openrouteservice").access, "api_key");
  for (const id of ["mcp-server", "http-api", "webhooks", "cron-scheduler"]) assert.equal(porId.get(id).kind, "capability", id);
  for (const id of ["open-meteo", "bbc-rss", "google-news-rss", "nominatim", "openstreetmap"]) {
    assert.equal(porId.get(id).access, "conditional_terms", id);
    assert.ok(porId.get(id).usageNote, id);
  }
  assert.ok(catalogo.connectors.every((c: any) => c.kind && c.access));
  for (const c of catalogo.connectors) {
    if (c.status === "ativo" && IDS_PUBLICOS.includes(c.id)) {
      assert.equal(c.credentialsExpected, false, c.id);
      assert.ok(c.exemplo && typeof c.exemplo === "object", `${c.id} tem exemplo p/ botão Testar`);
    }
    if (c.status === "requer_chave" || c.status === "requer_instancia") {
      assert.equal(c.credentialsExpected, true, c.id);
      assert.match(c.note, /Requer (chave|instância)/, c.id);
    }
    if (c.status === "invalido") assert.match(c.note, /Inválido/, c.id);
  }
  assert.deepEqual(
    catalogo.connectors.filter((c: any) => c.status === "invalido").map((c: any) => c.id).sort(),
    ["bing-news-search", "bing-search-api", "brave-search-api", "exa-search", "fauna", "pocket", "sendinblue-legacy"],
  );
  // openrouteservice era "sem credencial" no catálogo antigo; teste real deu 401
  assert.equal(catalogo.connectors.find((c: any) => c.id === "openrouteservice").status, "requer_chave");
});

test("executar: monta URL, chama e normaliza (wikipedia)", async () => {
  let urlChamada = "";
  const r = await executarConector("wikipedia-api", { consulta: "skynet" }, async (url: any) => {
    urlChamada = String(url);
    return fetchJson({ query: { searchinfo: { totalhits: 3 }, search: [{ title: "Skynet", snippet: "<b>rede</b>" }] } })();
  });
  assert.match(urlChamada, /pt\.wikipedia\.org\/w\/api\.php/);
  assert.equal(r.ok, true);
  assert.match(r.resumo!, /3 resultado/);
  assert.equal(r.itens![0].titulo, "Skynet");
});

test("executar: erro do upstream sobe honesto, sem sucesso fake", async () => {
  const r = await executarConector("coingecko", {}, fetchJson({ error: "rate" }, 429) as any);
  assert.equal(r.ok, false);
  assert.equal(r.statusUpstream, 429);
  const desconhecido = await executarConector("openai", {}, fetchJson({}) as any);
  assert.equal(desconhecido.ok, false);
  assert.match(desconhecido.erro!, /desconhecido/);
});

test("executar: parâmetro inválido é recusado antes da chamada", async () => {
  let chamou = false;
  const fetchEspiao = async () => { chamou = true; return fetchJson({})(); };
  const r = await executarConector("brapi", { ticker: "../../etc" }, fetchEspiao as any);
  assert.equal(r.ok, false);
  assert.equal(chamou, false);
});

test("rss-atom: só https público (anti-SSRF)", async () => {
  for (const url of ["http://exemplo.com/feed", "https://localhost/feed", "https://127.0.0.1/feed", "https://10.0.0.1/feed", "https://user:pass@exemplo.com/feed"]) {
    assert.throws(() => urlPublicaSegura(url), undefined, url);
    const r = await executarConector("rss-atom", { url }, fetchJson({}) as any, { semCache: true, intervaloMs: 0 });
    assert.equal(r.ok, false, url);
  }
  assert.equal(urlPublicaSegura("https://feeds.bbci.co.uk/portuguese/rss.xml").hostname, "feeds.bbci.co.uk");
});

test("itensDeFeed extrai RSS e Atom", () => {
  const rss = "<rss><channel><item><title><![CDATA[Olá &amp; tchau]]></title><link>https://exemplo.com/1</link><pubDate>hoje</pubDate></item></channel></rss>";
  assert.deepEqual(itensDeFeed(rss), [{ titulo: "Olá & tchau", detalhe: "hoje", url: "https://exemplo.com/1" }]);
  const atom = '<feed><entry><title>Paper</title><link href="https://arxiv.org/abs/1"/><published>2026-01-01</published></entry></feed>';
  assert.equal(itensDeFeed(atom)[0].url, "https://arxiv.org/abs/1");
});

test("todo adaptador tem exemplo e descrição (botão Testar da UI)", () => {
  assert.equal(CONECTORES_PUBLICOS.length, 32);
  for (const c of CONECTORES_PUBLICOS) {
    assert.ok(c.descricao.length > 10, c.id);
    assert.ok(c.exemplo && typeof c.exemplo === "object", c.id);
  }
});

test("executar: timeout e payload inválido viram erro honesto", async () => {
  limparCacheConectores();
  const timeout = await executarConector("wikidata", {}, (async () => {
    throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
  }) as any, { semCache: true, intervaloMs: 0 });
  assert.equal(timeout.ok, false);
  assert.match(timeout.erro!, /timed out/);
  const invalido = await executarConector("wikidata", {}, (async () =>
    new Response("<html>erro</html>", { status: 200 })) as any, { semCache: true, intervaloMs: 0 });
  assert.equal(invalido.ok, false);
  assert.match(invalido.erro!, /JSON válido/);
});

test("camada comum: cache evita segunda chamada; fila serial espaça o provedor", async () => {
  limparCacheConectores();
  let chamadas = 0;
  const fetchConta = (async () => { chamadas++; return fetchJson({ search: [{ id: "Q155", label: "Brasil" }] })(); }) as any;
  await executarConector("wikidata", { consulta: "Brasil" }, fetchConta, { intervaloMs: 0 });
  await executarConector("wikidata", { consulta: "Brasil" }, fetchConta, { intervaloMs: 0 });
  assert.equal(chamadas, 1, "segunda igual veio do cache");

  // arXiv: intervalo real é 3000ms; aqui 120ms p/ provar o espaçamento serial
  limparCacheConectores();
  const inicios: number[] = [];
  const fetchArxiv = (async () => {
    inicios.push(Date.now());
    return new Response("<feed><entry><title>P</title><link href=\"https://arxiv.org/abs/1\"/></entry></feed>", { status: 200 });
  }) as any;
  await Promise.all([
    executarConector("arxiv-api", { consulta: "a" }, fetchArxiv, { semCache: true, intervaloMs: 120 }),
    executarConector("arxiv-api", { consulta: "b" }, fetchArxiv, { semCache: true, intervaloMs: 120 }),
  ]);
  assert.equal(inicios.length, 2);
  assert.ok(inicios[1] - inicios[0] >= 110, `espaçamento serial (${inicios[1] - inicios[0]}ms)`);
  const arxiv = CONECTORES_PUBLICOS.find((c) => c.id === "arxiv-api")!;
  assert.equal(arxiv.intervaloMs, 3000);
});
