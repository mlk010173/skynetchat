#!/usr/bin/env node
// Smoke de telemetria SKYNETchat — mede latência/bytes das URLs PÚBLICAS.
// Sem segredo, sem login, só GET por padrão. POST de upload só com
// --upload E --upload-url explícitos do operador (nunca por padrão).
// Uso: node scripts/smoke-telemetria.mjs [--n=5] [--timeout-ms=10000]
//      [--intervalo-ms=250] [--url nome=https://...] [--falhar-se-erro]
//      [--upload --upload-url=https://... --upload-bytes=65536]
// Saída: um único JSON no stdout (logs humanos, se houver, vão ao stderr).
// Doc: docs/PERFORMANCE-TELEMETRIA.md

const ALVOS_PADRAO = [
  { nome: "vercel", url: "https://skynetchat-xi.vercel.app/" },
  { nome: "pages", url: "https://mlk010173.github.io/skynetchat/" },
  { nome: "supabase-status", url: "https://rkgwhhtenfozdwzpvxjj.supabase.co/functions/v1/status" },
  { nome: "render-health", url: "https://skynet-agent.onrender.com/health" },
];
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024; // teto de leitura por resposta
const MAX_UPLOAD_BYTES = 1024 * 1024; // teto duro do POST opcional

function arg(nome, padrao) {
  const prefixo = `--${nome}=`;
  const achado = process.argv.slice(2).find((a) => a.startsWith(prefixo));
  return achado ? achado.slice(prefixo.length) : padrao;
}
const temFlag = (nome) => process.argv.slice(2).includes(`--${nome}`);
const inteiro = (v, padrao, min, max) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : padrao;
};

const N = inteiro(arg("n", "5"), 5, 1, 200);
const TIMEOUT_MS = inteiro(arg("timeout-ms", "10000"), 10000, 500, 60000);
const INTERVALO_MS = inteiro(arg("intervalo-ms", "250"), 250, 0, 10000);
const UPLOAD = temFlag("upload");
const UPLOAD_URL = arg("upload-url", "");
const UPLOAD_BYTES = inteiro(arg("upload-bytes", "65536"), 65536, 1, MAX_UPLOAD_BYTES);

if (UPLOAD && !UPLOAD_URL) {
  console.error("--upload exige --upload-url=<url> explícita (endpoint de eco/upload do operador). Nada foi enviado.");
  process.exit(2);
}
if (UPLOAD && !/^https:\/\//.test(UPLOAD_URL)) {
  console.error("--upload-url precisa ser https://. Nada foi enviado.");
  process.exit(2);
}

const alvos = [...ALVOS_PADRAO];
for (const a of process.argv.slice(2)) {
  if (!a.startsWith("--url=")) continue;
  const resto = a.slice("--url=".length);
  const i = resto.indexOf("=");
  if (i > 0) alvos.push({ nome: resto.slice(0, i), url: resto.slice(i + 1) });
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

async function medirUm(alvo) {
  const t0 = performance.now();
  try {
    const res = await fetch(alvo.url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "skynet-smoke-telemetria/1", accept: "*/*" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const ttfbMs = performance.now() - t0;
    let bytes = 0;
    let truncado = false;
    if (res.body) {
      const leitor = res.body.getReader();
      for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_DOWNLOAD_BYTES) { truncado = true; await leitor.cancel(); break; }
      }
    }
    return {
      ok: res.status >= 200 && res.status < 400,
      status: res.status,
      ms: Math.round(performance.now() - t0),
      ttfb_ms: Math.round(ttfbMs),
      bytes,
      ...(truncado ? { truncado: true } : {}),
      cache_control: res.headers.get("cache-control"),
      content_encoding: res.headers.get("content-encoding"),
    };
  } catch (e) {
    return { ok: false, status: null, ms: Math.round(performance.now() - t0), erro: String(e?.name || e).slice(0, 80) };
  }
}

async function medirUpload() {
  // Só roda com --upload + --upload-url. Corpo sintético, sem dado do usuário.
  const corpo = new Uint8Array(UPLOAD_BYTES).fill(120); // "x"
  const t0 = performance.now();
  try {
    const res = await fetch(UPLOAD_URL, {
      method: "POST",
      headers: { "user-agent": "skynet-smoke-telemetria/1", "content-type": "application/octet-stream" },
      body: corpo,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.arrayBuffer().catch(() => null);
    const ms = performance.now() - t0;
    return { ok: res.status >= 200 && res.status < 400, status: res.status, ms: Math.round(ms),
      bytes_enviados: UPLOAD_BYTES, kbps_aprox: Math.round((UPLOAD_BYTES * 8) / (ms / 1000) / 1000) };
  } catch (e) {
    return { ok: false, status: null, ms: Math.round(performance.now() - t0), erro: String(e?.name || e).slice(0, 80) };
  }
}

function percentil(ordenados, p) {
  if (!ordenados.length) return null;
  const i = Math.min(ordenados.length - 1, Math.ceil((p / 100) * ordenados.length) - 1);
  return ordenados[Math.max(0, i)];
}

function resumir(amostras) {
  const ms = amostras.map((a) => a.ms).sort((x, y) => x - y);
  const ok = amostras.filter((a) => a.ok).length;
  return {
    amostras: amostras.length,
    sucesso: ok,
    taxa_sucesso: amostras.length ? Number((ok / amostras.length).toFixed(3)) : 0,
    status_http: [...new Set(amostras.map((a) => a.status))],
    ms: {
      min: ms[0] ?? null,
      p50: percentil(ms, 50),
      p95: percentil(ms, 95),
      p99: percentil(ms, 99),
      max: ms[ms.length - 1] ?? null,
      media: ms.length ? Math.round(ms.reduce((s, v) => s + v, 0) / ms.length) : null,
    },
    bytes_mediana: percentil(amostras.map((a) => a.bytes ?? 0).sort((x, y) => x - y), 50),
    cache_control: amostras.find((a) => a.cache_control)?.cache_control ?? null,
    content_encoding: amostras.find((a) => a.content_encoding)?.content_encoding ?? null,
    detalhe: amostras,
  };
}

const resultado = {
  ferramenta: "smoke-telemetria",
  gerado_em: new Date().toISOString(),
  config: { n: N, timeout_ms: TIMEOUT_MS, intervalo_ms: INTERVALO_MS, upload: UPLOAD,
    nota: "sequencial por rodada; sem segredo/login; GET apenas salvo --upload explícito" },
  alvos: {},
};

// Rodadas sequenciais: um alvo por vez, para não medir a própria contenção.
const bruto = Object.fromEntries(alvos.map((a) => [a.nome, []]));
for (let rodada = 0; rodada < N; rodada++) {
  for (const alvo of alvos) bruto[alvo.nome].push(await medirUm(alvo));
  if (rodada < N - 1 && INTERVALO_MS) await dormir(INTERVALO_MS);
}
for (const alvo of alvos) resultado.alvos[alvo.nome] = { url: alvo.url, ...resumir(bruto[alvo.nome]) };

if (UPLOAD) {
  const amostras = [];
  for (let i = 0; i < N; i++) amostras.push(await medirUpload());
  resultado.upload = { url: UPLOAD_URL, bytes_por_envio: UPLOAD_BYTES, ...resumir(amostras) };
}

console.log(JSON.stringify(resultado, null, 2));
const algumFalhou = Object.values(resultado.alvos).some((a) => a.taxa_sucesso < 1);
if (temFlag("falhar-se-erro") && algumFalhou) process.exit(1);
