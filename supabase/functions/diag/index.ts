// diag — sonda de provedores (diagnóstico), SOMENTE para operação.
// Exige a chave de operação no padrão do repo (modelos-provedor): SOMENTE
// header x-ops-key (ou Authorization: Bearer) com o secret SKYNET_OPS_KEY;
// AGENT_TOKEN também é aceito como secret existente. Chave em query (?k=)
// não é aceita (vaza em log). Sem token válido: 401 imediato, antes de
// qualquer sonda — a versão antiga em produção pendurava ~25s aqui.
// Não devolve base, tamanho de chave nem corpo bruto do provedor: só
// status, latência, total de modelos e o modelo testado.
import { segredoConfere } from "../_shared/identidade.ts";

const KEY = Deno.env.get("OPENAI_API_KEY") ?? "";
const BASE = (Deno.env.get("OPENAI_BASE_URL") ?? "https://integrate.api.nvidia.com/v1").replace(/\/+$/, "");
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-ops-key, x-session",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
const json = (c: number, b: unknown) =>
  new Response(JSON.stringify(b, null, 1), { status: c, headers: { ...cors, "content-type": "application/json" } });

function autorizado(req: Request): boolean {
  const recebido = req.headers.get("x-ops-key") ??
    (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!recebido) return false;
  const ops = Deno.env.get("SKYNET_OPS_KEY") ?? "";
  const agente = Deno.env.get("AGENT_TOKEN") ?? "";
  // Fail-closed: sem nenhum dos secrets no painel, ninguém entra.
  return segredoConfere(recebido, ops) || segredoConfere(recebido, agente);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const url = new URL(req.url);
  if (!autorizado(req)) return json(401, { ok: false, error: "não autorizado" });

  const modelo = (url.searchParams.get("modelo") ?? "").slice(0, 120);
  const out: Record<string, unknown> = { ok: true, tem_chave: KEY.length > 0 };

  // 1. catálogo do provedor
  const t0 = Date.now();
  try {
    const r = await fetch(`${BASE}/models`, {
      headers: KEY ? { authorization: `Bearer ${KEY}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    const txt = await r.text();
    let n = 0;
    try { n = (JSON.parse(txt)?.data ?? []).length; } catch { /* noop */ }
    out.models = { status: r.status, ms: Date.now() - t0, total: n };
  } catch (e) {
    out.models = { erro: String(e).slice(0, 200), ms: Date.now() - t0 };
  }

  // 2. uma completude mínima
  const alvo = modelo || (Deno.env.get("SKYNET_MODELS") ?? "").split(",")[0].trim() || "openai/gpt-oss-120b";
  const t1 = Date.now();
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: alvo, messages: [{ role: "user", content: "responda só: ok" }], max_tokens: 8, stream: false }),
      signal: AbortSignal.timeout(30_000),
    });
    await r.text().catch(() => "");
    out.chat = { status: r.status, ms: Date.now() - t1, modelo: alvo };
  } catch (e) {
    out.chat = { erro: String(e).slice(0, 200), ms: Date.now() - t1, modelo: alvo };
  }
  return json(200, out);
});
