// Keep-alive: mantém o worker do Render e o caminho do chat quentes.
// Público por necessidade do cron, mas NÃO é amplificador: resultado
// cacheado 60s no isolate (sondas no máximo 1x/min por instância),
// limite persistido por IP e detalhe dos alvos só com token ops/tick.
import { ipDe, liberar } from "../_shared/limite.ts";
import { segredoConfere } from "../_shared/identidade.ts";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-tick-token, x-ops-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const medir = async (url: string, init?: RequestInit) => {
  const t0 = performance.now();
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(12000) });
    return { url, status: r.status, ms: Math.round(performance.now() - t0), ok: r.status < 500 };
  } catch (e) {
    return { url, status: 0, ms: Math.round(performance.now() - t0), ok: false, erro: String((e as Error)?.message ?? e).slice(0, 80) };
  }
};

let cache: { em: number; corpo: { ok: boolean; quando: string; alvos: unknown[] } } | null = null;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const detalhe = segredoConfere(req.headers.get("x-tick-token") ?? "", Deno.env.get("TICK_TOKEN") ?? "") ||
    segredoConfere(req.headers.get("x-ops-key") ?? "", Deno.env.get("SKYNET_OPS_KEY") ?? "");
  if (cache && Date.now() - cache.em < 60_000) {
    const corpo = detalhe ? cache.corpo : { ok: cache.corpo.ok, quando: cache.corpo.quando, cache: true };
    return new Response(JSON.stringify(corpo), {
      headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  if (!(await liberar("keepalive:" + ipDe(req), 12, "minute"))) {
    return new Response(JSON.stringify({ ok: false, error: "muitas chamadas em pouco tempo" }), {
      status: 429, headers: { ...CORS, "Content-Type": "application/json", "Retry-After": "60" },
    });
  }
  const supa = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const agente = Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com";
  const site = Deno.env.get("SITE_URL") ?? "https://skynetchat-xi.vercel.app";

  const alvos = await Promise.all([
    medir(`${agente}/health`),
    medir(`${supa}/functions/v1/models`, { headers: { apikey: chave, authorization: `Bearer ${chave}` } }),
    medir(site, { method: "HEAD" }),
    medir(`${supa}/rest/v1/accounts?select=id&limit=1`, { headers: { apikey: chave, authorization: `Bearer ${chave}`, prefer: "count=exact" } }),
  ]);

  const lento = alvos.filter((a) => !a.ok || a.ms > 2500);
  cache = { em: Date.now(), corpo: { ok: lento.length === 0, quando: new Date().toISOString(), alvos } };
  const corpo = detalhe ? cache.corpo : { ok: cache.corpo.ok, quando: cache.corpo.quando };
  return new Response(JSON.stringify(corpo), {
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
});
