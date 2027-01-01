// Captura sob demanda de uma página (usada pelo navegador ao vivo do chat).
// Público, com limite simples por IP para não virar gerador de carga.
import { capturarTela } from "../_shared/print.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { ipDe, liberar } from "../_shared/limite.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-session",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const bloqueioManut = await guardManutencao(req, { cors: cors, escrita: req.method !== "GET" && req.method !== "HEAD" });
  if (bloqueioManut) return bloqueioManut;
  const url = new URL(req.url);
  let alvo = url.searchParams.get("url") ?? "";
  let largura = Number(url.searchParams.get("w") ?? 1280);
  let altura = Number(url.searchParams.get("h") ?? 800);
  if (req.method === "POST") {
    const corpo = await req.json().catch(() => ({}));
    alvo = alvo || String(corpo?.url ?? "");
    if (corpo?.w) largura = Number(corpo.w);
    if (corpo?.h) altura = Number(corpo.h);
  }
  if (!alvo) {
    return new Response(JSON.stringify({ ok: false, erro: "informe url" }), {
      status: 400, headers: { ...cors, "content-type": "application/json" },
    });
  }
  if (!(await liberar("print:" + ipDe(req), 20, "minute"))) {
    return new Response(JSON.stringify({ ok: false, erro: "muitas capturas em pouco tempo, aguarde um minuto" }), {
      status: 429, headers: { ...cors, "content-type": "application/json" },
    });
  }
  const w = Number.isFinite(largura) ? Math.min(Math.max(largura, 320), 1920) : 1280;
  const h = Number.isFinite(altura) ? Math.min(Math.max(altura, 240), 1200) : 800;
  const r = await capturarTela(alvo, w, h);
  return new Response(JSON.stringify({ ...r, em: new Date().toISOString() }), {
    status: r.ok ? 200 : 502,
    headers: { ...cors, "content-type": "application/json", "cache-control": "no-store" },
  });
});
