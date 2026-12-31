// Conectores públicos REAIS (sem chave/credencial) do catálogo SKYNETchat.
//
// Cada adaptador aqui faz uma chamada HTTP real a uma API pública e normaliza
// a resposta. Nada é simulado: se o serviço responder erro/timeout, o erro
// sobe como está (status do upstream incluído). Testado ao vivo em
// 2026-12-31 via scripts/testar-conectores-publicos.mjs (ver
// docs/conectores-publicos.md). Conectores que exigem chave NÃO ficam aqui:
// ficam marcados "requer_chave" no catálogo até existir secret no backend.
//
// Sem APIs do Deno de propósito: o mesmo módulo roda na Edge Function
// (conectores) e nos testes Node (tests/conectores.test.mts).

export type ItemConector = { titulo: string; detalhe?: string; url?: string };
export type ResultadoConector = {
  ok: boolean;
  id: string;
  fonte: string;
  resumo?: string;
  itens?: ItemConector[];
  erro?: string;
  statusUpstream?: number;
  /** Segundos p/ esperar antes de repetir (upstream 429 ou fila local). */
  retryAfterSegundos?: number;
  /** true quando quem barrou foi o limite local (fila), não o upstream. */
  limiteLocal?: boolean;
  /** Classe do erro p/ a function mapear HTTP sem farejar texto. */
  codigo?: "desconhecido" | "parametro" | "limite" | "upstream";
};
export type Params = Record<string, unknown>;

type Pedido = { url: string; headers?: Record<string, string> };
type Adaptador = {
  id: string;
  nome: string;
  descricao: string;
  exemplo: Params;
  /** Condição de uso honesta exibida no catálogo/UI (ex.: não comercial). */
  condicoes?: string;
  /** Intervalo mínimo entre chamadas ao provedor (fila serial por provedor). */
  intervaloMs?: number;
  /** TTL do cache em memória do isolate (segundos). */
  cacheSegundos?: number;
  montar: (p: Params) => Pedido;
  extrair: (corpo: unknown, p: Params) => { resumo: string; itens: ItemConector[] };
  /** Fluxo próprio (ex.: 2 chamadas). Recebe o fetch já com timeout/validação. */
  rodar?: (p: Params, buscar: (url: string) => Promise<unknown>) => Promise<{ resumo: string; itens: ItemConector[] }>;
  /** Resposta é XML/texto (RSS/Atom), não JSON. */
  texto?: boolean;
};

const UA = "SKYNETchat/1.0 (conectores publicos; https://github.com/mlk010173/skynetchat)";
const txt = (v: unknown, padrao = "") => String(v ?? "").trim() || padrao;
const consulta = (p: Params, padrao: string) => txt(p.consulta, padrao).slice(0, 200);
const enc = encodeURIComponent;
const itens = (lista: ItemConector[]) => lista.filter((i) => i.titulo).slice(0, 10);
const semHtml = (s: unknown) =>
  String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ").trim().slice(0, 300);

/** Extrai <item>/<entry> de RSS/Atom sem dependência externa. */
export function itensDeFeed(xml: string): ItemConector[] {
  const blocos = String(xml).match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) ?? [];
  return itens(blocos.map((b) => {
    const campo = (tag: string) => semHtml(b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1]?.replace(/<!\[CDATA\[|\]\]>/g, ""));
    const link = campo("link") || b.match(/<link[^>]+href="([^"]+)"/)?.[1] || "";
    return { titulo: campo("title"), detalhe: campo("pubDate") || campo("published") || campo("updated"), url: link || undefined };
  }));
}

/** Host público válido para parâmetros de instância/feed (anti-SSRF básico). */
export function hostPublico(host: string): boolean {
  const h = host.toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) return false;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
  return true; // IPs literais não casam com o padrão acima (sem TLD alfabético garantido) e são recusados abaixo
}

export function urlPublicaSegura(bruta: string): URL {
  let u: URL;
  try { u = new URL(bruta); } catch { throw new Error("URL inválida"); }
  if (u.protocol !== "https:") throw new Error("só https é aceito");
  if (u.username || u.password) throw new Error("URL com credencial não é aceita");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || u.hostname.includes(":")) throw new Error("IP literal não é aceito");
  if (!hostPublico(u.hostname)) throw new Error("host não público ou inválido");
  return u;
}

const simbolo = (v: unknown, padrao: string, re = /^[A-Za-z0-9._-]{1,20}$/) => {
  const s = txt(v, padrao);
  if (!re.test(s)) throw new Error(`parâmetro inválido: ${s.slice(0, 30)}`);
  return s;
};
const instancia = (p: Params, padrao: string) => {
  const h = txt(p.instancia, padrao).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!hostPublico(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h)) throw new Error("instância inválida");
  return h;
};
const ipValido = (p: Params) => {
  const ip = txt(p.ip, "8.8.8.8");
  const v4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split(".").every((n) => Number(n) <= 255);
  const v6 = /^[0-9a-fA-F:]{2,45}$/.test(ip) && ip.includes(":");
  if (!v4 && !v6) throw new Error("IP inválido");
  return ip;
};

export const CONECTORES_PUBLICOS: Adaptador[] = [
  {
    id: "wikipedia-api", nome: "Wikipedia API", descricao: "Busca na Wikipédia em português",
    condicoes: "Leitura sem chave; User-Agent identificado, concorrência baixa, atribuição/licença do conteúdo Wikimedia.", intervaloMs: 300,
    exemplo: { consulta: "inteligência artificial" },
    montar: (p) => ({ url: `https://pt.wikipedia.org/w/api.php?action=query&list=search&srsearch=${enc(consulta(p, "tecnologia"))}&format=json&srlimit=5` }),
    extrair: (d: any) => ({
      resumo: `${d?.query?.searchinfo?.totalhits ?? 0} resultado(s) na Wikipédia`,
      itens: itens((d?.query?.search ?? []).map((r: any) => ({
        titulo: r.title, detalhe: semHtml(r.snippet),
        url: `https://pt.wikipedia.org/wiki/${enc(String(r.title).replace(/ /g, "_"))}`,
      }))),
    }),
  },
  {
    id: "open-meteo", nome: "Open-Meteo", descricao: "Clima atual e previsão por cidade (sem chave)",
    condicoes: "NÃO COMERCIAL: API gratuita sem chave é só p/ uso não comercial (atribuição CC BY 4.0, cotas diárias). Assinatura/anúncio/uso comercial exige plano pago ou self-host.", cacheSegundos: 600,
    exemplo: { cidade: "São Paulo" },
    montar: () => ({ url: "https://api.open-meteo.com/v1/forecast?latitude=-23.55&longitude=-46.63&current=temperature_2m" }),
    extrair: () => ({ resumo: "", itens: [] }),
    rodar: async (p, buscar) => {
      const cidade = txt(p.cidade, "São Paulo").slice(0, 80);
      const geo: any = await buscar(`https://geocoding-api.open-meteo.com/v1/search?name=${enc(cidade)}&count=1&language=pt&format=json`);
      const lugar = geo?.results?.[0];
      if (!lugar) throw new Error(`cidade não encontrada: ${cidade}`);
      const d: any = await buscar(
        `https://api.open-meteo.com/v1/forecast?latitude=${lugar.latitude}&longitude=${lugar.longitude}` +
        "&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m" +
        "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3",
      );
      const c = d?.current ?? {};
      return {
        resumo: `${lugar.name}/${lugar.country_code ?? ""}: ${c.temperature_2m}°C (sensação ${c.apparent_temperature}°C, umidade ${c.relative_humidity_2m}%, vento ${c.wind_speed_10m} km/h)`,
        itens: itens((d?.daily?.time ?? []).map((data: string, i: number) => ({
          titulo: data,
          detalhe: `mín ${d.daily.temperature_2m_min[i]}°C · máx ${d.daily.temperature_2m_max[i]}°C · chuva ${d.daily.precipitation_probability_max[i]}%`,
        }))),
      };
    },
  },
  {
    id: "nominatim", nome: "Nominatim", descricao: "Geocoding OpenStreetMap (endereço → coordenadas)",
    condicoes: "Instância pública estrita: máx. 1 req/s p/ todo o app (fila serial impõe por isolate), cache, atribuição OSM, sem autocomplete/bulk. Produto em escala: instância própria ou provedor comercial.", intervaloMs: 1000, cacheSegundos: 86400,
    exemplo: { consulta: "Avenida Paulista, São Paulo" },
    montar: (p) => ({ url: `https://nominatim.openstreetmap.org/search?q=${enc(consulta(p, "São Paulo"))}&format=jsonv2&limit=5` }),
    extrair: (d: any) => ({
      resumo: `${Array.isArray(d) ? d.length : 0} lugar(es) encontrado(s)`,
      itens: itens((Array.isArray(d) ? d : []).map((r: any) => ({
        titulo: r.display_name, detalhe: `lat ${r.lat}, lon ${r.lon} (${r.type ?? r.class ?? ""})`,
        url: `https://www.openstreetmap.org/?mlat=${r.lat}&mlon=${r.lon}`,
      }))),
    }),
  },
  {
    id: "openstreetmap", nome: "OpenStreetMap", descricao: "Consulta elemento do mapa por id (node)",
    condicoes: "Dados OSM (ODbL, atribuição obrigatória); leitura de elemento por id — tiles/Nominatim/Overpass têm políticas próprias.", intervaloMs: 500,
    exemplo: { node: "123" },
    montar: (p) => ({ url: `https://api.openstreetmap.org/api/0.6/node/${simbolo(p.node, "123", /^\d{1,15}$/)}.json` }),
    extrair: (d: any) => {
      const el = d?.elements?.[0] ?? {};
      return {
        resumo: `node ${el.id ?? "?"} em lat ${el.lat}, lon ${el.lon}`,
        itens: itens(Object.entries(el.tags ?? {}).map(([k, v]) => ({ titulo: k, detalhe: String(v) }))),
      };
    },
  },
  {
    id: "wikidata", nome: "Wikidata", descricao: "Busca entidades na base de conhecimento Wikidata",
    condicoes: "Leitura sem chave (política Wikimedia); consultas simples via Action API, atribuição CC0.", intervaloMs: 300,
    exemplo: { consulta: "Brasil" },
    montar: (p) => ({ url: `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${enc(consulta(p, "Brasil"))}&language=pt&format=json&limit=5` }),
    extrair: (d: any) => ({
      resumo: `${(d?.search ?? []).length} entidade(s)`,
      itens: itens((d?.search ?? []).map((r: any) => ({ titulo: `${r.label} (${r.id})`, detalhe: r.description, url: r.concepturi }))),
    }),
  },
  {
    id: "pubmed-entrez", nome: "PubMed/Entrez", descricao: "Busca artigos biomédicos no PubMed (NCBI)",
    condicoes: "Sem chave: teto de 3 req/s por IP (fila serial impõe); chave gratuita sobe p/ 10 req/s.", intervaloMs: 340,
    exemplo: { consulta: "dengue vaccine" },
    montar: (p) => ({ url: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${enc(consulta(p, "covid"))}&retmode=json&retmax=5&sort=relevance` }),
    extrair: (d: any) => ({
      resumo: `${d?.esearchresult?.count ?? 0} artigo(s) no PubMed`,
      itens: itens((d?.esearchresult?.idlist ?? []).map((id: string) => ({
        titulo: `PMID ${id}`, url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
      }))),
    }),
  },
  {
    id: "europe-pmc", nome: "Europe PMC", descricao: "Busca literatura biomédica no Europe PMC",
    condicoes: "Sem chave; uso razoável, texto completo só do subconjunto aberto.", intervaloMs: 120,
    exemplo: { consulta: "dengue" },
    montar: (p) => ({ url: `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${enc(consulta(p, "covid"))}&format=json&pageSize=5&resultType=core` }),
    extrair: (d: any) => ({
      resumo: `${d?.hitCount ?? 0} resultado(s) no Europe PMC`,
      itens: itens((d?.resultList?.result ?? []).map((r: any) => ({
        titulo: r.title, detalhe: `${r.authorString ?? ""} (${r.pubYear ?? ""})`.trim(),
        url: r.doi ? `https://doi.org/${r.doi}` : undefined,
      }))),
    }),
  },
  {
    id: "arxiv-api", nome: "arXiv API", descricao: "Busca preprints no arXiv",
    condicoes: "Sem chave: 1 requisição a cada 3s, uma conexão por vez (fila serial + cache); limite é global, cache/serial são por isolate da função.", intervaloMs: 3000, cacheSegundos: 1800,
    exemplo: { consulta: "large language models" }, texto: true,
    montar: (p) => ({ url: `https://export.arxiv.org/api/query?search_query=all:${enc(consulta(p, "electron"))}&max_results=5&sortBy=relevance` }),
    extrair: (xml: any) => {
      const lista = itensDeFeed(String(xml));
      return { resumo: `${lista.length} preprint(s) no arXiv`, itens: lista };
    },
  },
  {
    id: "open-library", nome: "Open Library", descricao: "Busca livros na Open Library",
    condicoes: "Sem chave; User-Agent identificado (3 req/s), cache; nada de alto tráfego comercial.", intervaloMs: 340,
    exemplo: { consulta: "Dom Casmurro" },
    montar: (p) => ({ url: `https://openlibrary.org/search.json?q=${enc(consulta(p, "machado de assis"))}&limit=5` }),
    extrair: (d: any) => ({
      resumo: `${d?.numFound ?? 0} livro(s) encontrado(s)`,
      itens: itens((d?.docs ?? []).map((r: any) => ({
        titulo: r.title, detalhe: `${(r.author_name ?? []).join(", ")} (${r.first_publish_year ?? "s/ ano"})`,
        url: r.key ? `https://openlibrary.org${r.key}` : undefined,
      }))),
    }),
  },
  {
    id: "internet-archive", nome: "Internet Archive", descricao: "Busca itens no Internet Archive",
    condicoes: "Leitura/busca sem chave; uso gentil, licença por item; escrita exige credenciais.", intervaloMs: 500,
    exemplo: { consulta: "machado de assis" },
    montar: (p) => ({ url: `https://archive.org/advancedsearch.php?q=${enc(consulta(p, "machado"))}&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year&rows=5&output=json` }),
    extrair: (d: any) => ({
      resumo: `${d?.response?.numFound ?? 0} item(ns) no Internet Archive`,
      itens: itens((d?.response?.docs ?? []).map((r: any) => ({
        titulo: r.title ?? r.identifier, detalhe: String(r.year ?? ""),
        url: `https://archive.org/details/${r.identifier}`,
      }))),
    }),
  },
  {
    id: "bbc-rss", nome: "BBC RSS", descricao: "Manchetes da BBC News Brasil (RSS público)",
    condicoes: "NÃO COMERCIAL: feed p/ uso individual/não comercial, com crédito e sem alterar branding; uso empresarial pede licença BBC.", intervaloMs: 1000, cacheSegundos: 900,
    exemplo: {}, texto: true,
    montar: () => ({ url: "https://feeds.bbci.co.uk/portuguese/rss.xml" }),
    extrair: (xml: any) => { const l = itensDeFeed(String(xml)); return { resumo: `${l.length} manchete(s) da BBC Brasil`, itens: l }; },
  },
  {
    id: "google-news-rss", nome: "Google News RSS", descricao: "Notícias do Google News por tema (RSS público)",
    condicoes: "NÃO COMERCIAL/PESSOAL: feed não documentado, restrito pelo próprio feed a leitor pessoal e uso não comercial; não é conector comercial livre.", intervaloMs: 1000, cacheSegundos: 900,
    exemplo: { consulta: "tecnologia" }, texto: true,
    montar: (p) => ({ url: `https://news.google.com/rss/search?q=${enc(consulta(p, "tecnologia"))}&hl=pt-BR&gl=BR&ceid=BR:pt-419` }),
    extrair: (xml: any) => { const l = itensDeFeed(String(xml)); return { resumo: `${l.length} notícia(s) no Google News`, itens: l }; },
  },
  {
    id: "rss-atom", nome: "RSS/Atom", descricao: "Lê qualquer feed RSS/Atom público https informado",
    condicoes: "Capacidade de leitura de feed do usuário, não serviço: SSRF protegido, timeout/tamanho limitados; respeitar termos e atribuição da fonte.", intervaloMs: 1000, cacheSegundos: 900,
    exemplo: { url: "https://feeds.bbci.co.uk/portuguese/rss.xml" }, texto: true,
    montar: (p) => ({ url: urlPublicaSegura(txt(p.url)).toString() }),
    extrair: (xml: any) => { const l = itensDeFeed(String(xml)); return { resumo: `${l.length} item(ns) no feed`, itens: l }; },
  },
  {
    id: "frankfurter-fx", nome: "Frankfurter FX", descricao: "Câmbio oficial BCE (Frankfurter, sem chave)",
    cacheSegundos: 3600,
    exemplo: { de: "USD", para: "BRL" },
    montar: (p) => ({ url: `https://api.frankfurter.dev/v1/latest?base=${simbolo(p.de, "USD", /^[A-Za-z]{3}$/).toUpperCase()}&symbols=${simbolo(p.para, "BRL", /^[A-Za-z]{3}$/).toUpperCase()}` }),
    extrair: (d: any, p) => {
      const para = simbolo(p.para, "BRL", /^[A-Za-z]{3}$/).toUpperCase();
      return { resumo: `1 ${d?.base} = ${d?.rates?.[para]} ${para} (${d?.date}, BCE)`, itens: [] };
    },
  },
  {
    id: "exchangerate-api", nome: "ExchangeRate-API", descricao: "Câmbio open access da ExchangeRate-API (sem chave)",
    cacheSegundos: 3600,
    exemplo: { de: "USD", para: "BRL" },
    montar: (p) => ({ url: `https://open.er-api.com/v6/latest/${simbolo(p.de, "USD", /^[A-Za-z]{3}$/).toUpperCase()}` }),
    extrair: (d: any, p) => {
      const para = simbolo(p.para, "BRL", /^[A-Za-z]{3}$/).toUpperCase();
      return { resumo: `1 ${d?.base_code} = ${d?.rates?.[para]} ${para} (atualizado ${d?.time_last_update_utc ?? ""})`, itens: [] };
    },
  },
  {
    id: "coingecko", nome: "CoinGecko", descricao: "Preço de criptomoeda (API pública, rate limit sem chave)",
    condicoes: "API pública sem chave com rate limit apertado; cache curto e fila serial.", intervaloMs: 2000, cacheSegundos: 60,
    exemplo: { moeda: "bitcoin", para: "brl" },
    montar: (p) => ({ url: `https://api.coingecko.com/api/v3/simple/price?ids=${simbolo(p.moeda, "bitcoin")}&vs_currencies=${simbolo(p.para, "brl", /^[A-Za-z]{3}$/).toLowerCase()}` }),
    extrair: (d: any, p) => {
      const moeda = simbolo(p.moeda, "bitcoin"); const para = simbolo(p.para, "brl", /^[A-Za-z]{3}$/).toLowerCase();
      return { resumo: `${moeda} = ${d?.[moeda]?.[para]} ${para.toUpperCase()} (CoinGecko)`, itens: [] };
    },
  },
  {
    id: "binance-api", nome: "Binance API", descricao: "Preço spot público via data-api.binance.vision (api.binance.com deu 451 geo no teste)",
    exemplo: { par: "BTCUSDT" },
    montar: (p) => ({ url: `https://data-api.binance.vision/api/v3/ticker/price?symbol=${simbolo(p.par, "BTCUSDT", /^[A-Za-z0-9]{5,20}$/).toUpperCase()}` }),
    extrair: (d: any) => ({ resumo: `${d?.symbol} = ${d?.price} (Binance spot público)`, itens: [] }),
  },
  {
    id: "kraken-api", nome: "Kraken API", descricao: "Ticker público da Kraken",
    exemplo: { par: "XBTUSD" },
    montar: (p) => ({ url: `https://api.kraken.com/0/public/Ticker?pair=${simbolo(p.par, "XBTUSD", /^[A-Za-z0-9]{5,20}$/).toUpperCase()}` }),
    extrair: (d: any) => {
      const [par, v] = Object.entries<any>(d?.result ?? {})[0] ?? ["?", {}];
      return { resumo: `${par}: último ${v?.c?.[0]} (Kraken)`, itens: [] };
    },
  },
  {
    id: "coinbase-api", nome: "Coinbase API", descricao: "Preço spot público da Coinbase",
    exemplo: { par: "BTC-BRL" },
    montar: (p) => ({ url: `https://api.coinbase.com/v2/prices/${simbolo(p.par, "BTC-BRL", /^[A-Za-z]{2,10}-[A-Za-z]{2,10}$/).toUpperCase()}/spot` }),
    extrair: (d: any) => ({ resumo: `1 ${d?.data?.base} = ${d?.data?.amount} ${d?.data?.currency} (Coinbase)`, itens: [] }),
  },
  {
    id: "sec-edgar", nome: "SEC EDGAR", descricao: "Dados de empresa listada nos EUA por CIK (SEC, sem chave)",
    exemplo: { cik: "320193" },
    montar: (p) => ({
      url: `https://data.sec.gov/submissions/CIK${simbolo(p.cik, "320193", /^\d{1,10}$/).padStart(10, "0")}.json`,
      headers: { "User-Agent": "SKYNETchat conectores publicos (contato via repositorio mlk010173/skynetchat)" }, // SEC recusa UA com URL (403 no teste)
    }),
    extrair: (d: any) => ({
      resumo: `${d?.name} (${(d?.tickers ?? []).join(", ")}) — ${d?.sicDescription ?? ""}`,
      itens: itens((d?.filings?.recent?.form ?? []).slice(0, 5).map((form: string, i: number) => ({
        titulo: `${form} em ${d.filings.recent.filingDate[i]}`,
        detalhe: d.filings.recent.primaryDocDescription?.[i] ?? "",
      }))),
    }),
  },
  {
    id: "crossref", nome: "Crossref", descricao: "Busca artigos/DOIs no Crossref",
    exemplo: { consulta: "machine learning" },
    montar: (p) => ({ url: `https://api.crossref.org/works?query=${enc(consulta(p, "machine learning"))}&rows=5&select=title,DOI,published,container-title` }),
    extrair: (d: any) => ({
      resumo: `${d?.message?.["total-results"] ?? 0} trabalho(s) no Crossref`,
      itens: itens((d?.message?.items ?? []).map((r: any) => ({
        titulo: (r.title ?? [])[0], detalhe: (r["container-title"] ?? [])[0],
        url: r.DOI ? `https://doi.org/${r.DOI}` : undefined,
      }))),
    }),
  },
  {
    id: "ipapi", nome: "ipapi", descricao: "Geolocalização de IP (ipapi.co, sem chave)",
    exemplo: { ip: "8.8.8.8" },
    montar: (p) => ({ url: `https://ipapi.co/${ipValido(p)}/json/` }),
    extrair: (d: any) => ({ resumo: `${d?.ip}: ${d?.city}/${d?.region}, ${d?.country_name} — ${d?.org ?? ""}`, itens: [] }),
  },
  {
    id: "ipinfo", nome: "IPinfo", descricao: "Geolocalização de IP (IPinfo, sem chave p/ consulta básica)",
    exemplo: { ip: "8.8.8.8" },
    montar: (p) => ({ url: `https://ipinfo.io/${ipValido(p)}/json` }),
    extrair: (d: any) => ({ resumo: `${d?.ip}: ${d?.city}/${d?.region}, ${d?.country} — ${d?.org ?? ""}`, itens: [] }),
  },
  {
    id: "mastodon", nome: "Mastodon", descricao: "Tags em alta numa instância Mastodon pública",
    exemplo: { instancia: "mastodon.social" },
    montar: (p) => ({ url: `https://${instancia(p, "mastodon.social")}/api/v1/trends/tags?limit=10` }),
    extrair: (d: any, p) => ({
      resumo: `Tags em alta em ${instancia(p, "mastodon.social")}`,
      itens: itens((Array.isArray(d) ? d : []).map((t: any) => ({ titulo: `#${t.name}`, url: t.url }))),
    }),
  },
  {
    id: "bluesky", nome: "Bluesky", descricao: "Busca perfis públicos no Bluesky (AppView público; timeline exige login)",
    exemplo: { consulta: "skynet" },
    montar: (p) => ({ url: `https://public.api.bsky.app/xrpc/app.bsky.actor.searchActors?q=${enc(consulta(p, "bluesky"))}&limit=5` }),
    extrair: (d: any) => ({
      resumo: `${(d?.actors ?? []).length} perfil(is) no Bluesky`,
      itens: itens((d?.actors ?? []).map((a: any) => ({
        titulo: `${a.displayName ?? a.handle} (@${a.handle})`, detalhe: semHtml(a.description),
        url: `https://bsky.app/profile/${a.handle}`,
      }))),
    }),
  },
  {
    id: "gitlab", nome: "GitLab", descricao: "Dados públicos de projeto no GitLab.com",
    exemplo: { projeto: "gitlab-org/gitlab" },
    montar: (p) => ({ url: `https://gitlab.com/api/v4/projects/${enc(simbolo(p.projeto, "gitlab-org/gitlab", /^[\w.-]+\/[\w.-]+$/))}` }),
    extrair: (d: any) => ({
      resumo: `${d?.path_with_namespace}: ★ ${d?.star_count} · forks ${d?.forks_count} · branch ${d?.default_branch}`,
      itens: itens([{ titulo: d?.name_with_namespace, detalhe: semHtml(d?.description), url: d?.web_url }]),
    }),
  },
  {
    id: "docker-hub", nome: "Docker Hub", descricao: "Dados públicos de imagem no Docker Hub",
    exemplo: { imagem: "library/node" },
    montar: (p) => ({ url: `https://hub.docker.com/v2/repositories/${simbolo(p.imagem, "library/node", /^[\w.-]+\/[\w.-]+$/)}/` }),
    extrair: (d: any) => ({
      resumo: `${d?.namespace}/${d?.name}: ★ ${d?.star_count} · pulls ${d?.pull_count}`,
      itens: itens([{ titulo: `${d?.namespace}/${d?.name}`, detalhe: semHtml(d?.description), url: `https://hub.docker.com/r/${d?.namespace}/${d?.name}` }]),
    }),
  },
  {
    id: "hugging-face", nome: "Hugging Face", descricao: "Busca modelos públicos no Hugging Face (leitura sem chave)",
    exemplo: { consulta: "whisper" },
    montar: (p) => ({ url: `https://huggingface.co/api/models?search=${enc(consulta(p, "whisper"))}&limit=5&sort=downloads&direction=-1` }),
    extrair: (d: any) => ({
      resumo: `${Array.isArray(d) ? d.length : 0} modelo(s) no Hugging Face`,
      itens: itens((Array.isArray(d) ? d : []).map((m: any) => ({
        titulo: m.id, detalhe: `downloads ${m.downloads ?? 0} · likes ${m.likes ?? 0} · ${m.pipeline_tag ?? ""}`,
        url: `https://huggingface.co/${m.id}`,
      }))),
    }),
  },
  {
    id: "brapi", nome: "brapi", descricao: "Cotação de ação da B3 via brapi (sem token na consulta básica)",
    exemplo: { ticker: "PETR4" },
    montar: (p) => ({ url: `https://brapi.dev/api/quote/${simbolo(p.ticker, "PETR4", /^[A-Za-z0-9]{4,10}$/).toUpperCase()}` }),
    extrair: (d: any) => {
      const r = d?.results?.[0] ?? {};
      return { resumo: `${r.symbol} (${r.longName ?? ""}): R$ ${r.regularMarketPrice} (${r.regularMarketChangePercent ?? "?"}% no dia)`, itens: [] };
    },
  },
  {
    id: "wordpress", nome: "WordPress", descricao: "Posts públicos de site WordPress.com (API pública)",
    exemplo: { site: "en.blog.wordpress.com" },
    montar: (p) => ({ url: `https://public-api.wordpress.com/rest/v1.1/sites/${instancia({ instancia: p.site }, "en.blog.wordpress.com")}/posts?number=5&fields=title,URL,date` }),
    extrair: (d: any) => ({
      resumo: `${d?.found ?? 0} post(s) no site`,
      itens: itens((d?.posts ?? []).map((r: any) => ({ titulo: semHtml(r.title), detalhe: r.date, url: r.URL }))),
    }),
  },
  {
    id: "discourse", nome: "Discourse", descricao: "Tópicos recentes de fórum Discourse público",
    exemplo: { instancia: "meta.discourse.org" },
    montar: (p) => ({ url: `https://${instancia(p, "meta.discourse.org")}/latest.json` }),
    extrair: (d: any, p) => {
      const base = `https://${instancia(p, "meta.discourse.org")}`;
      return {
        resumo: `Tópicos recentes em ${base}`,
        itens: itens((d?.topic_list?.topics ?? []).slice(0, 10).map((t: any) => ({
          titulo: t.title, detalhe: `${t.posts_count} post(s) · ${t.views} views`,
          url: `${base}/t/${t.slug}/${t.id}`,
        }))),
      };
    },
  },
  {
    id: "coursera-dados-públicos", nome: "Coursera (dados públicos)", descricao: "Catálogo público de cursos do Coursera",
    exemplo: { consulta: "google cloud" },
    // A API pública não tem busca no servidor (q=search responde 405, testado):
    // busca uma página do catálogo e filtra localmente pela consulta.
    montar: () => ({ url: "https://api.coursera.org/api/courses.v1?limit=50&fields=name,slug,description" }),
    extrair: (d: any, p) => {
      const termos = consulta(p, "").toLowerCase().split(/\s+/).filter(Boolean);
      const todos = d?.elements ?? [];
      const filtrados = termos.length
        ? todos.filter((c: any) => termos.every((t) => `${c.name} ${c.description ?? ""}`.toLowerCase().includes(t)))
        : todos;
      return {
        resumo: `${filtrados.length} curso(s) de ${todos.length} do catálogo público do Coursera (filtro local; a API não busca no servidor)`,
        itens: itens(filtrados.map((c: any) => ({
          titulo: c.name, detalhe: semHtml(c.description),
          url: c.slug ? `https://www.coursera.org/learn/${c.slug}` : undefined,
        }))),
      };
    },
  },
];

export const IDS_PUBLICOS = CONECTORES_PUBLICOS.map((c) => c.id);

const LIMITE_BYTES = 512 * 1024;

async function buscarCorpo(
  fetchFn: typeof fetch, pedido: Pedido, texto: boolean,
): Promise<{ corpo: unknown; status: number }> {
  let url = pedido.url;
  for (let salto = 0; salto <= 3; salto++) {
    const res = await fetchFn(url, {
      headers: { "User-Agent": UA, Accept: texto ? "application/rss+xml, application/atom+xml, text/xml, */*" : "application/json", ...(pedido.headers ?? {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    });
    if (res.status >= 300 && res.status < 400) {
      const destino = res.headers.get("location");
      if (!destino || salto === 3) throw new Error(`redirect sem destino válido (HTTP ${res.status})`);
      // redirect só para https público (anti-SSRF em feed/instância informada)
      url = urlPublicaSegura(new URL(destino, url).toString()).toString();
      continue;
    }
    // Cap durante a leitura (não depois de baixar tudo p/ memória).
    const declarado = Number(res.headers.get("content-length") || 0);
    if (declarado > LIMITE_BYTES) throw new Error("resposta do serviço grande demais");
    let bruto = "";
    if (res.body && typeof (res.body as any).getReader === "function") {
      const leitor = (res.body as any).getReader();
      const dec = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        total += value?.byteLength ?? 0;
        if (total > LIMITE_BYTES) { try { await leitor.cancel(); } catch { /* já era */ } throw new Error("resposta do serviço grande demais"); }
        bruto += dec.decode(value, { stream: true });
      }
      bruto += dec.decode();
    } else {
      bruto = await res.text();
      if (bruto.length > LIMITE_BYTES) throw new Error("resposta do serviço grande demais");
    }
    if (!res.ok) {
      const e = new Error(res.status === 429
        ? "serviço no limite de uso (HTTP 429); espere e tente de novo"
        : `serviço respondeu HTTP ${res.status}`) as Error & { statusUpstream?: number; retryAfterSegundos?: number };
      e.statusUpstream = res.status;
      const ra = res.headers.get("retry-after")?.trim();
      const raN = ra ? Number(ra) : NaN;
      if (Number.isFinite(raN) && raN >= 0) e.retryAfterSegundos = Math.min(Math.ceil(raN), 3600);
      else if (ra && Number.isFinite(Date.parse(ra))) e.retryAfterSegundos = Math.min(Math.max(Math.ceil((Date.parse(ra) - Date.now()) / 1000), 0), 3600);
      throw e;
    }
    if (texto) return { corpo: bruto, status: res.status };
    try { return { corpo: JSON.parse(bruto), status: res.status }; }
    catch { throw new Error("serviço não devolveu JSON válido"); }
  }
  throw new Error("redirects demais");
}

/** Executa um conector público. Erro é devolvido, nunca disfarçado de sucesso. */
// Camada comum (ordem do Pedro, 2026-12-31): timeout, cache, rate-limit
// serial por provedor, User-Agent identificado e erro honesto. Cache e fila
// vivem na memória do isolate da Edge Function — protegem o provedor no
// caminho comum, mas NÃO são garantia global entre isolates (ex.: arXiv).
const cache = new Map<string, { em: number; resultado: ResultadoConector }>();
const filas = new Map<string, Promise<unknown>>();
const ultimaChamada = new Map<string, number>();
const pendentes = new Map<string, number>();
const emVoo = new Map<string, Promise<ResultadoConector>>();
const MAX_CACHE = 200;
const MAX_PENDENTES_POR_PROVEDOR = 5;
export function limparCacheConectores() { cache.clear(); ultimaChamada.clear(); pendentes.clear(); emVoo.clear(); }

export async function executarConector(
  id: string, params: Params = {}, fetchFn: typeof fetch = fetch,
  opts: { semCache?: boolean; intervaloMs?: number } = {},
): Promise<ResultadoConector> {
  const adaptador = CONECTORES_PUBLICOS.find((c) => c.id === id);
  if (!adaptador) return { ok: false, id, fonte: id, codigo: "desconhecido", erro: "conector público desconhecido (exige chave, instância ou não existe)" };
  let paramsJson = "";
  try { paramsJson = JSON.stringify(params) ?? ""; } catch { paramsJson = ""; }
  if (!paramsJson || paramsJson.length > 2000) {
    return { ok: false, id, fonte: adaptador.nome, codigo: "parametro", erro: "parâmetros grandes demais ou inválidos" };
  }
  const chaveCache = `${id}:${paramsJson}`;
  const ttl = (adaptador.cacheSegundos ?? 300) * 1000;
  const emCache = cache.get(chaveCache);
  if (!opts.semCache && emCache && Date.now() - emCache.em < ttl) return emCache.resultado;

  const jaEmVoo = emVoo.get(chaveCache);
  if (jaEmVoo && !opts.semCache) return jaEmVoo;
  // Fila com teto: sem isso N pedidos viram N x intervalo de espera
  // pendurados na function (arXiv: 3s cada) até o timeout da plataforma.
  if ((pendentes.get(id) ?? 0) >= MAX_PENDENTES_POR_PROVEDOR) {
    const intervalo = opts.intervaloMs ?? adaptador.intervaloMs ?? 150;
    return { ok: false, id, fonte: adaptador.nome, codigo: "limite", limiteLocal: true,
      retryAfterSegundos: Math.max(1, Math.ceil((intervalo * MAX_PENDENTES_POR_PROVEDOR) / 1000)),
      erro: "fila do provedor cheia (limite local); espere e tente de novo" };
  }
  pendentes.set(id, (pendentes.get(id) ?? 0) + 1);
  const executar = async (): Promise<ResultadoConector> => {
    const intervalo = opts.intervaloMs ?? adaptador.intervaloMs ?? 150;
    const espera = (ultimaChamada.get(id) ?? 0) + intervalo - Date.now();
    if (espera > 0) await new Promise((r) => setTimeout(r, espera));
    ultimaChamada.set(id, Date.now());
    return executarSemFila(adaptador, id, params, fetchFn);
  };
  // fila serial por provedor: uma chamada por vez, espaçada pelo intervalo
  const anterior = filas.get(id) ?? Promise.resolve();
  const atual = anterior.then(executar, executar);
  filas.set(id, atual.catch(() => undefined));
  if (!opts.semCache) emVoo.set(chaveCache, atual);
  try {
    const resultado = await atual;
    if (resultado.ok && !opts.semCache) {
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
      cache.set(chaveCache, { em: Date.now(), resultado });
    }
    return resultado;
  } finally {
    pendentes.set(id, Math.max(0, (pendentes.get(id) ?? 1) - 1));
    if (emVoo.get(chaveCache) === atual) emVoo.delete(chaveCache);
  }
}

async function executarSemFila(
  adaptador: Adaptador, id: string, params: Params, fetchFn: typeof fetch,
): Promise<ResultadoConector> {
  try {
    const { resumo, itens: lista } = adaptador.rodar
      ? await adaptador.rodar(params, async (url) => (await buscarCorpo(fetchFn, { url }, false)).corpo)
      : adaptador.extrair((await buscarCorpo(fetchFn, adaptador.montar(params), Boolean(adaptador.texto))).corpo, params);
    if (!resumo && !lista.length) return { ok: false, id, fonte: adaptador.nome, erro: "serviço respondeu sem dados utilizáveis" };
    return { ok: true, id, fonte: adaptador.nome, resumo, itens: lista };
  } catch (e) {
    const erro = e as Error & { statusUpstream?: number; retryAfterSegundos?: number };
    const msg = String(erro?.message ?? e).slice(0, 200);
    const ehParametro = /inválid|invalido|só https|não é aceito|não público/i.test(msg) && !erro?.statusUpstream;
    return {
      ok: false, id, fonte: adaptador.nome, erro: msg,
      codigo: erro?.statusUpstream === 429 ? "limite" : ehParametro ? "parametro" : "upstream",
      ...(erro?.statusUpstream ? { statusUpstream: erro.statusUpstream } : {}),
      ...(erro?.retryAfterSegundos ? { retryAfterSegundos: erro.retryAfterSegundos } : {}),
    };
  }
}

export function listaPublicos() {
  return CONECTORES_PUBLICOS.map(({ id, nome, descricao, exemplo, condicoes }) => ({ id, nome, descricao, exemplo, condicoes: condicoes ?? null, requerChave: false }));
}
