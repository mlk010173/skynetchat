// Painel de saúde do backend (público, sem dados sensíveis).
// Tudo em paralelo (Promise.all), sem query duplicada, com cache em memória
// de 30s + Cache-Control de CDN: o painel não pode ser mais lento que o chat.
import { json } from "../_shared/apikey.ts";
import { svc } from "../_shared/sessao.ts";

// cliente em escopo de módulo (preguiçoso), reutilizado entre requisições
let dbCache: ReturnType<typeof svc> | null = null;
const db = () => dbCache ??= svc();

const CACHE = "public, s-maxage=30, stale-while-revalidate=120";
const CORPO_TTL_MS = 30_000;
const INTEGRACOES_TTL_MS = 60_000;

let cacheCorpo: { em: number; dados: Record<string, unknown> } | null = null;
let corpoEmVoo: Promise<Record<string, unknown>> | null = null;
let cacheIntegracoes: { em: number; dados: unknown[] } | null = null;
let integracoesEmVoo: Promise<unknown[]> | null = null;

function segundoPlano(p: Promise<unknown>) {
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p.catch(() => {}));
  else void p.catch(() => {});
}

async function medirIntegracoes(): Promise<unknown[]> {
  const agenteUrl = (Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com").replace(/\/+$/, "");
  const medir = async (nome: string, url: string, timeoutMs: number, init?: RequestInit) => {
    const t0 = performance.now();
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const vivo = r.ok || r.status === 400 || r.status === 405 || r.status === 422;
      return { motor: nome, ok: vivo, status: r.status, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      return { motor: nome, ok: false, erro: String(e).slice(0, 70), ms: Math.round(performance.now() - t0) };
    }
  };
  const chaveModelos = Deno.env.get("OPENAI_API_KEY") ?? "";
  const dados = await Promise.all([
    medir("render-agente", `${agenteUrl}/health`, 4000),
    medir("provedor-modelos", `${Deno.env.get("OPENAI_BASE_URL") ?? "https://integrate.api.nvidia.com/v1"}/models`, 4000, {
      headers: { Authorization: `Bearer ${chaveModelos}` },
    }),
    medir("gerador-imagem-nvidia", "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.2-klein-4b", 4000, {
      method: "POST",
      headers: { Authorization: `Bearer ${chaveModelos}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "" }),
    }),
    // Pollinations é fallback de imagem: fora do caminho crítico, teto de 800ms
    medir("fallback-imagem", "https://image.pollinations.ai/", 800, { method: "HEAD" }),
  ]);
  cacheIntegracoes = { em: Date.now(), dados };
  return dados;
}

/** Integrações cacheadas por 60s; vencidas, servem o valor velho e renovam atrás. */
function integracoes(): Promise<unknown[]> {
  const fresca = cacheIntegracoes && Date.now() - cacheIntegracoes.em < INTEGRACOES_TTL_MS;
  if (fresca) return Promise.resolve(cacheIntegracoes!.dados);
  integracoesEmVoo ??= medirIntegracoes().finally(() => { integracoesEmVoo = null; });
  if (cacheIntegracoes) {
    segundoPlano(integracoesEmVoo);
    return Promise.resolve(cacheIntegracoes.dados);
  }
  return integracoesEmVoo;
}

async function montarStatus(): Promise<Record<string, unknown>> {
  const inicio = performance.now();
  const banco = db();
  const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

  // colunas reais de model_health: model_id/avg_ms/updated_at (a consulta
  // antiga pedia model/latency_ms/checked_at, que não existem: vinha vazia)
  const [saudeR, chamadasR, contasR, conversasR, mensagensR, listaIntegracoes] = await Promise.all([
    banco
      .from("model_health")
      .select("model_id, ok, fail, avg_ms, cooldown_until, updated_at")
      .order("updated_at", { ascending: false })
      .limit(400),
    banco.from("api_log").select("rota, status").gte("created_at", desde).limit(2000),
    banco.from("accounts").select("id", { count: "exact", head: true }),
    banco.from("conversations").select("id", { count: "exact", head: true }),
    banco.from("messages").select("id", { count: "exact", head: true }),
    integracoes(),
  ]);

  const agora = Date.now();
  const ultimos = new Map<string, any>();
  for (const l of saudeR.data ?? []) if (!ultimos.has(l.model_id)) ultimos.set(l.model_id, l);
  const modelos = [...ultimos.values()]
    .map((m) => ({
      modelo: m.model_id,
      // "ok" = fora de cooldown (não existe coluna ok booleana; ok/fail são contadores)
      ok: !(m.cooldown_until && new Date(m.cooldown_until).getTime() > agora),
      // campos que a versão em produção já expunha (compatibilidade)
      ms: m.avg_ms ?? 0,
      falhas: m.fail ?? 0,
      em_espera: Boolean(m.cooldown_until && new Date(m.cooldown_until).getTime() > agora),
      visto: m.updated_at,
      latencia_ms: m.avg_ms ?? null,
      visto_em: m.updated_at,
    }))
    .sort((a, b) => (a.latencia_ms ?? 9e9) - (b.latencia_ms ?? 9e9));

  const chamadas = chamadasR.data ?? [];
  const total = chamadas.length;
  const erros = chamadas.filter((c: any) => c.status >= 400).length;

  return {
    ok: true,
    verificado_em: new Date().toISOString(),
    resposta_ms: Math.round(performance.now() - inicio),
    // reaproveita a contagem de accounts (antes havia uma 2ª query igual só p/ isto)
    banco: contasR.error ? "falha" : "ok",
    funcoes: ["chat", "models", "conversations", "auth", "auth-code", "imagem", "api", "mcp", "status", "agent", "agent-exec", "email", "memorias", "integracoes", "automations-run", "automations-tick"],
    modelos: {
      medidos: modelos.length,
      saudaveis: modelos.filter((m) => m.ok).length,
      detalhe: modelos.slice(0, 12),
    },
    integracoes: listaIntegracoes,
    chaves: {
      huggingface: Boolean(Deno.env.get("HF_TOKEN")),
      resend: Boolean(Deno.env.get("RESEND_API_KEY")),
      gmail: Boolean(Deno.env.get("GMAIL_ACCESS_TOKEN")),
      agente: Boolean(Deno.env.get("AGENT_TOKEN")),
    },
    uso_24h: { chamadas_api: total, erros, taxa_erro: total ? Number((erros / total).toFixed(3)) : 0 },
    numeros: { contas: contasR.count ?? 0, conversas: conversasR.count ?? 0, mensagens: mensagensR.count ?? 0 },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });

  if (!cacheCorpo || Date.now() - cacheCorpo.em >= CORPO_TTL_MS) {
    corpoEmVoo ??= montarStatus()
      .then((dados) => {
        cacheCorpo = { em: Date.now(), dados };
        return dados;
      })
      .finally(() => { corpoEmVoo = null; });
    await corpoEmVoo.catch(() => null); // falhou: cai para o cache velho, se houver
    if (!cacheCorpo) return json({ ok: false, error: "status indisponível" }, 503, { "Cache-Control": "no-store" });
  }

  // cache/ms_painel: campos que a versão em produção já expunha
  return json({ ...cacheCorpo.dados, cache: true, ms_painel: 0 }, 200, { "Cache-Control": CACHE });
});
