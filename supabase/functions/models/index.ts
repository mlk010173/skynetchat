// Edge Function: models — catálogo do backend (o frontend não decide nada).
// Devolve os modelos disponíveis, o tier de cada um e as opções automáticas.
// Resposta pública e igual para todo mundo: cache em memória (45s) + CDN
// (s-maxage=30, stale-while-revalidate=120) tiram o banco do caminho quente.
import { catalog, health, ordenarPorSaude, providerOf } from "../_shared/router.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "public, s-maxage=30, stale-while-revalidate=120",
};

// cliente em escopo de módulo (preguiçoso): reutilizado entre requisições do
// mesmo isolate em vez de recriado a cada GET
let svcCache: ReturnType<typeof createClient> | null = null;
const svc = () =>
  svcCache ??= createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

const CACHE_TTL_MS = 45_000;
let cache: { em: number; corpo: string } | null = null;
let emVoo: Promise<string> | null = null;

async function montarCorpo(): Promise<string> {
  // Ordem exibida = saúde atual (saudáveis primeiro, reserva/cooldown por
  // último), não a ordem crua do secret: com SKYNET_CATALOG antigo o
  // catálogo abria com kimi/step/glm, que falham na 1ª tentativa.
  const saude = await health(svc()).catch(() => new Map());
  const lista = ordenarPorSaude(catalog().filter((m) => providerOf(m.provider)), saude);

  const modelos = lista.map((m) => {
    const h = saude.get(m.id);
    const total = (h?.ok ?? 0) + (h?.fail ?? 0);
    return {
      id: m.id,
      label: m.label,
      tier: m.tier,
      provider: m.provider,
      // avg_ms 0 = nunca respondeu: latência desconhecida, não 0ms.
      // amostras/atualizado_em deixam o cliente distinguir medição de
      // hoje de histórico velho (a taxa é cumulativa, sem janela).
      latencia_ms: h?.avg_ms && h.avg_ms > 0 ? h.avg_ms : null,
      taxa_sucesso: total ? Math.round(((h!.ok ?? 0) / total) * 100) : null,
      amostras: total,
      atualizado_em: h?.updated_at ?? null,
      em_cooldown: !!h?.cooldown_until && new Date(h.cooldown_until).getTime() > Date.now(),
    };
  });

  return JSON.stringify({
    ok: true,
    ai_configured: modelos.length > 0,
    automatico: [
      { id: "auto", label: "Automático (melhor agora)" },
      { id: "melhor", label: "Máxima qualidade" },
    ],
    models: modelos,
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  if (!cache || Date.now() - cache.em >= CACHE_TTL_MS) {
    // dedupe: requisições simultâneas com cache vencido compartilham 1 montagem
    emVoo ??= montarCorpo()
      .then((corpo) => {
        cache = { em: Date.now(), corpo };
        return corpo;
      })
      .finally(() => { emVoo = null; });
    // se a montagem falhar e houver cache velho, serve o velho
    await emVoo.catch(() => cache?.corpo ?? "");
    if (!cache) {
      return new Response(JSON.stringify({ ok: false, error: "catálogo indisponível" }), {
        status: 503,
        headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
  }

  return new Response(cache.corpo, {
    headers: { ...CORS, "Content-Type": "application/json" },
  });
});
