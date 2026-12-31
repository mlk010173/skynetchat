// Endpoint público de mídia: devolve o embed tocável para YouTube, Spotify,
// SoundCloud, Vimeo e arquivos diretos. Sem chave de API externa.
// Rate limit persistido por IP (rate_bater, mesmo padrão de api/mcp/chat):
// a busca dispara fetch externo (YouTube etc.), então sem teto vira proxy
// de busca grátis. 30/min por IP; estourou ou RPC indisponível = 429
// (liberar falha fechada, como nas outras funções públicas).
import { resolverMidia } from "../_shared/midia.ts";
import { ipDe, liberar, respostaLimite } from "../_shared/limite.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";

const LIMITE_MIDIA_MIN = 30;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  const bloqueioManut = await guardManutencao(req, { cors });
  if (bloqueioManut) return bloqueioManut;
  if (!(await liberar("midia:" + ipDe(req), LIMITE_MIDIA_MIN, "minute"))) {
    return respostaLimite(cors);
  }
  try {
    const url = new URL(req.url);
    let pedido: Record<string, unknown> = {};
    if (req.method === "POST") pedido = await req.json().catch(() => ({}));
    const consulta = String(pedido.consulta ?? url.searchParams.get("q") ?? "").slice(0, 200);
    const provedor = String(pedido.provedor ?? url.searchParams.get("p") ?? "").toLowerCase();
    const link = String(pedido.url ?? url.searchParams.get("url") ?? "");
    if (!consulta && !link) return json({ ok: false, mensagem: "Informe q= (busca) ou url= (link de mídia)." }, 400);
    const r = await resolverMidia({ consulta, provedor, url: link });
    return json(r);
  } catch (e) {
    return json({ ok: false, mensagem: "Falha ao resolver a mídia.", erro: String(e).slice(0, 140) }, 500);
  }
});
