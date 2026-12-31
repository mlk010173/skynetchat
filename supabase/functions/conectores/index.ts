// Conectores públicos sem chave (catálogo SKYNETchat, frente conectores reais).
// GET  -> lista os adaptadores ativos (sem chave)
// POST { id, params } -> executa a chamada real e devolve o resultado normalizado
// verify_jwt=true (config.toml), igual a integracoes: não é proxy público aberto.
// Nenhum segredo aqui: só APIs públicas. Quem exige chave segue "requer_chave"
// no catálogo até existir secret no backend. Ver docs/conectores-publicos.md.
import { executarConector, listaPublicos } from "../_shared/conectores-publicos.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method === "GET") return json({ ok: true, total: listaPublicos().length, conectores: listaPublicos() });
  if (req.method !== "POST") return json({ ok: false, erro: "método não suportado" }, 405);

  let corpo: { id?: unknown; params?: unknown };
  try { corpo = await req.json(); } catch { return json({ ok: false, erro: "JSON inválido" }, 400); }
  const id = String(corpo?.id ?? "");
  const params = (corpo?.params && typeof corpo.params === "object" && !Array.isArray(corpo.params))
    ? corpo.params as Record<string, unknown> : {};
  if (!id) return json({ ok: false, erro: "informe o id do conector" }, 400);

  const resultado = await executarConector(id, params);
  // Falha do upstream é 502 honesto; id desconhecido é 404. Nunca sucesso fake.
  const status = resultado.ok ? 200 : resultado.erro?.includes("desconhecido") ? 404 : 502;
  return json(resultado, status);
});
