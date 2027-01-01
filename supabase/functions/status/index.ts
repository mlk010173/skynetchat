// Painel de saúde + telemetria do backend (público, só agregados).
// Campos históricos mantidos (ok, verificado_em, resposta_ms, banco,
// modelos, integracoes, uso_24h, cache, ms_painel) e telemetria real
// acrescentada: api_log 24h (sucesso %, erros HTTP, percentis, por
// rota, histórico horário), uso_modelos 24h (percentis, por modelo,
// cooldown via model_health), probes de serviços com timeout/cache,
// incidentes e diagnóstico derivados do medido. Tabela que falha vira
// "Não medido" estruturado — nunca derruba o status nem inventa zero.
// Sem segredos e sem contagens sensíveis (contas/conversas/mensagens
// seguem fora da resposta pública, como desde 2026-12-30).
// GET ?acao=ping: ping leve. POST ?acao=ping: upload real medido no
// servidor (lê com teto, conta bytes, descarta; nada é armazenado).
import { json } from "../_shared/apikey.ts";
import { svc } from "../_shared/sessao.ts";
import { ehAdmin, resolverIdentidade } from "../_shared/identidade.ts";
import { ipDe, liberar, respostaLimite } from "../_shared/limite.ts";
import {
  classificarErroProbe,
  contarBytesComTeto,
  derivarIncidentesEDiagnostico,
  incidentesPublicos,
  naoMedido,
  statusOkDerivado,
  telemetriaApiLog,
  telemetriaUsoModelos,
  type ServicoMedido,
} from "../_shared/telemetria.ts";

// cliente em escopo de módulo (preguiçoso), reutilizado entre requisições
let dbCache: ReturnType<typeof svc> | null = null;
const db = () => dbCache ??= svc();

const CACHE = "public, s-maxage=30, stale-while-revalidate=120";
const CORPO_TTL_MS = 30_000;
const SERVICOS_TTL_MS = 300_000;
const PAGINA = 1000;
const MAX_PAGINAS = 5; // amostra máxima de 5000 linhas por tabela/24h
const TETO_UPLOAD_BYTES = 256 * 1024;
const TETO_DOWNLOAD_BYTES = 1024 * 1024;

const cacheCorpo = new Map<string, { em: number; dados: Record<string, unknown> }>();
const corpoEmVoo = new Map<string, Promise<Record<string, unknown>>>();
let cacheServicos: { em: number; dados: ServicoMedido[] } | null = null;
let servicosEmVoo: Promise<ServicoMedido[]> | null = null;

function segundoPlano(p: Promise<unknown>) {
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p.catch(() => {}));
  else void p.catch(() => {});
}

type ProbeDef = {
  id: string;
  nome: string;
  url: string | null; // null = não configurado (não medido)
  timeoutMs: number;
  init?: RequestInit;
  // status que provam "vivo" além de 2xx (ex.: POST vazio recusado)
  vivoSe?: number[];
};

async function medirProbe(def: ProbeDef): Promise<ServicoMedido> {
  const medido_em = new Date().toISOString();
  if (!def.url) {
    return { id: def.id, nome: def.nome, ok: null, ms: null, status: null, erro: "nao_configurado", medido_em };
  }
  let destino: URL;
  try { destino = new URL(def.url); } catch { return { id: def.id, nome: def.nome, ok: null, ms: null, status: null, erro: "configuracao_invalida", medido_em }; }
  const hosts = new Set(["skynetchat-xi.vercel.app","mlk010173.github.io","skynet-agent.onrender.com","integrate.api.nvidia.com","image.pollinations.ai"]);
  if (destino.protocol !== "https:" || !(hosts.has(destino.hostname) || destino.hostname.endsWith(".supabase.co"))) {
    return { id: def.id, nome: def.nome, ok: null, ms: null, status: null, erro: "destino_nao_permitido", medido_em };
  }
  const t0 = performance.now();
  try {
    const r = await fetch(destino, { ...def.init, redirect: "manual", signal: AbortSignal.timeout(def.timeoutMs) });
    const ms = Math.round(performance.now() - t0);
    await r.body?.cancel().catch(() => {}); // saúde não precisa do corpo
    const ok = r.ok || (def.vivoSe ?? []).includes(r.status);
    return { id: def.id, nome: def.nome, ok, ms, status: r.status, erro: ok ? null : `http_${r.status}`, medido_em };
  } catch (e) {
    return {
      id: def.id, nome: def.nome, ok: false,
      ms: Math.round(performance.now() - t0), status: null,
      erro: classificarErroProbe(e), medido_em,
    };
  }
}

async function medirServicos(): Promise<ServicoMedido[]> {
  const env = (nome: string) => (Deno.env.get(nome) ?? "").trim();
  const agenteUrl = (env("AGENT_URL") || "https://skynet-agent.onrender.com").replace(/\/+$/, "");
  const siteUrl = (env("SITE_URL") || "https://skynetchat-xi.vercel.app").replace(/\/+$/, "");
  const supabaseUrl = env("SUPABASE_URL").replace(/\/+$/, "");
  const anonKey = env("SUPABASE_ANON_KEY");
  const chaveModelos = env("OPENAI_API_KEY");
  const baseModelos = (env("OPENAI_BASE_URL") || "https://integrate.api.nvidia.com/v1").replace(/\/+$/, "");
  const authModelos = chaveModelos ? { Authorization: `Bearer ${chaveModelos}` } : undefined;

  const defs: ProbeDef[] = [
    { id: "vercel", nome: "Site (Vercel)", url: siteUrl, timeoutMs: 4000, init: { method: "HEAD" } },
    {
      id: "github-pages", nome: "Site (GitHub Pages)",
      url: "https://mlk010173.github.io/skynetchat/", timeoutMs: 4000, init: { method: "HEAD" },
    },
    {
      // REST raiz com anon key (pública): prova PostgREST de pé sem ler dado.
      id: "supabase-rest", nome: "Supabase REST",
      url: supabaseUrl && anonKey ? `${supabaseUrl}/rest/v1/` : null, timeoutMs: 4000,
      init: { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } },
      vivoSe: [401, 403], // 401 = vivo exigindo chave, não queda
    },
    {
      id: "supabase-auth", nome: "Supabase Auth",
      url: supabaseUrl ? `${supabaseUrl}/auth/v1/health` : null, timeoutMs: 4000,
      init: anonKey ? { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } } : undefined,
      vivoSe: [401, 403],
    },
    { id: "render-agente", nome: "Agente (Render)", url: `${agenteUrl}/health`, timeoutMs: 4000 },
    {
      id: "nvidia-modelos", nome: "NVIDIA (modelos)",
      url: chaveModelos ? `${baseModelos}/models` : null, timeoutMs: 4000,
      init: { headers: authModelos },
    },
    {
      id: "gerador-imagem-nvidia", nome: "Gerador de imagem (NVIDIA)",
      url: null, timeoutMs: 4000, // sem probe seguro sem gerar/custar: Não medido
    },
    // Pollinations é fallback de imagem: fora do caminho crítico, teto de 800ms
    {
      id: "fallback-imagem", nome: "Fallback de imagem (Pollinations)",
      url: "https://image.pollinations.ai/", timeoutMs: 800, init: { method: "HEAD" },
      vivoSe: [429], // limitando = vivo
    },
  ];
  const dados = await Promise.all(defs.map(medirProbe));
  cacheServicos = { em: Date.now(), dados };
  return dados;
}

/** Probes cacheados por 5 min; vencidos, servem o valor velho e renovam atrás. */
function servicos(): Promise<ServicoMedido[]> {
  const fresca = cacheServicos && Date.now() - cacheServicos.em < SERVICOS_TTL_MS;
  if (fresca) return Promise.resolve(cacheServicos!.dados);
  servicosEmVoo ??= medirServicos().finally(() => { servicosEmVoo = null; });
  if (cacheServicos) {
    segundoPlano(servicosEmVoo);
    return Promise.resolve(cacheServicos.dados);
  }
  return servicosEmVoo;
}

/** Busca paginada (PostgREST corta em 1000/página) com teto honesto. */
async function buscarJanela(
  montar: (de: number, ate: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>,
): Promise<{ linhas: any[] | null; truncadoPossivel: boolean }> {
  try {
    const linhas: any[] = [];
    for (let i = 0; i < MAX_PAGINAS; i++) {
      const p = await montar(i * PAGINA, i * PAGINA + PAGINA - 1);
      if (p.error || !p.data) {
        // primeira pagina falhou = nao medido; depois, vale o que ja veio
        if (i === 0) return { linhas: null, truncadoPossivel: false };
        break;
      }
      linhas.push(...p.data);
      if (p.data.length < PAGINA) break; // janela esgotada: nao busca o resto
    }
    return { linhas, truncadoPossivel: linhas.length >= MAX_PAGINAS * PAGINA };
  } catch {
    return { linhas: null, truncadoPossivel: false };
  }
}

async function montarStatus(detalhado = false): Promise<Record<string, unknown>> {
  const inicio = performance.now();
  const agora = Date.now();
  const verificado_em = new Date(agora).toISOString();
  const desde = new Date(agora - 24 * 3600 * 1000).toISOString();

  let banco: ReturnType<typeof svc> | null = null;
  try { banco = db(); } catch { banco = null; }

  const [saudeR, apiR, usoR, listaServicos] = await Promise.all([
    banco
      ? banco.from("model_health")
        .select("model_id, ok, fail, avg_ms, cooldown_until, updated_at")
        .order("updated_at", { ascending: false })
        .limit(400)
        .then((r) => r, () => ({ data: null, error: true }))
      : Promise.resolve({ data: null, error: true }),
    banco
      ? buscarJanela((de, ate) =>
        banco!.from("api_log").select("rota, status, ms, created_at")
          .gte("created_at", desde).order("created_at", { ascending: false })
          .order("id", { ascending: false }).range(de, ate))
      : Promise.resolve({ linhas: null, truncadoPossivel: false }),
    banco
      ? buscarJanela((de, ate) =>
        banco!.from("uso_modelos").select("modelo, duracao_ms, criado_em, tentativas")
          .gte("criado_em", desde).order("criado_em", { ascending: false })
          .order("id", { ascending: false }).range(de, ate))
      : Promise.resolve({ linhas: null, truncadoPossivel: false }),
    servicos(),
  ]);

  const saudeLinhas: any[] = saudeR.error ? [] : (saudeR.data ?? []);
  const ultimos = new Map<string, any>();
  for (const l of saudeLinhas) if (!ultimos.has(l.model_id)) ultimos.set(l.model_id, l);
  const modelos = [...ultimos.values()]
    .map((m) => ({
      modelo: m.model_id,
      // "ok" = fora de cooldown (não existe coluna ok booleana; ok/fail são contadores)
      ok: !(m.cooldown_until && new Date(m.cooldown_until).getTime() > agora),
      // campos que a versão em produção já expunha (compatibilidade)
      ms: typeof m.avg_ms === "number" && m.avg_ms > 0 ? m.avg_ms : null,
      falhas: m.fail ?? 0,
      em_espera: Boolean(m.cooldown_until && new Date(m.cooldown_until).getTime() > agora),
      visto: m.updated_at,
      latencia_ms: typeof m.avg_ms === "number" && m.avg_ms > 0 ? m.avg_ms : null,
      visto_em: m.updated_at,
    }))
    .sort((a, b) => (a.latencia_ms ?? 9e9) - (b.latencia_ms ?? 9e9));

  const api = apiR.linhas
    ? { ...telemetriaApiLog(apiR.linhas, agora), amostra_max: MAX_PAGINAS * PAGINA, truncado_possivel: apiR.truncadoPossivel }
    : naoMedido("consulta_api_log_falhou");
  const usoModelos = usoR.linhas
    ? {
      ...telemetriaUsoModelos(usoR.linhas, saudeLinhas, agora),
      amostra_max: MAX_PAGINAS * PAGINA,
      truncado_possivel: usoR.truncadoPossivel,
      // sem model_health, cooldown não é medido (não vira "zero" inventado)
      ...(saudeR.error ? { cooldown: null, cooldown_nao_medido: naoMedido("consulta_model_health_falhou") } : {}),
    }
    : naoMedido("consulta_uso_modelos_falhou");

  const tabelas = {
    model_health: saudeR.error ? "falha" : "ok",
    api_log: apiR.linhas ? "ok" : "falha",
    uso_modelos: usoR.linhas ? "ok" : "falha",
  };
  const bancoOk = Object.values(tabelas).some((t) => t === "ok");

  const { incidentes, diagnostico } = derivarIncidentesEDiagnostico({
    servicos: listaServicos,
    api,
    // sem model_health o cooldown é null na resposta; para derivar,
    // usa lista vazia (nenhum incidente de cooldown sem evidência)
    modelos: (usoModelos.medido && saudeR.error
      ? { ...usoModelos, cooldown: { em_cooldown: 0, modelos: [] } }
      : usoModelos) as Parameters<typeof derivarIncidentesEDiagnostico>[0]["modelos"],
    medidoEm: verificado_em,
  });

  // integrações: formato histórico (motor/ok/ms) derivado dos probes
  const legado: Record<string, string> = {
    "render-agente": "render-agente",
    "nvidia-modelos": "provedor-modelos",
    "gerador-imagem-nvidia": "gerador-imagem-nvidia",
    "fallback-imagem": "fallback-imagem",
  };
  const integracoes = listaServicos
    .filter((s) => legado[s.id])
    .map((s) => ({ motor: legado[s.id], ok: s.ok === true, ms: s.ms }));

  const okGeral = statusOkDerivado(bancoOk, listaServicos);
  const publico = {
    ok: okGeral,
    verificado_em: verificado_em,
    resposta_ms: Math.round(performance.now() - inicio),
    banco: bancoOk ? "ok" : "falha",
    modelos: { medidos: modelos.length, saudaveis: modelos.filter((m) => m.ok).length },
    integracoes: integracoes.map(({ motor, ok }) => ({ motor, ok })),
    uso_24h: api.medido ? { chamadas_api: api.chamadas, erros: api.erros, taxa_erro: api.taxa_erro ?? null } : { chamadas_api: null, erros: null, taxa_erro: null },
    servicos: listaServicos.map(({ id, nome, ok, medido_em }) => ({ id, nome, ok, medido_em })),
    telemetria: { detalhado: false, rotulo: "Detalhe operacional restrito a admin/dev; público mostra só estado agregado." },
    incidentes: incidentesPublicos(incidentes).map(({ severidade, titulo }: any) => ({ severidade, titulo })),
    diagnostico: [],
  };
  if (!detalhado) return publico;
  return {
    ok: okGeral,
    verificado_em: verificado_em,
    resposta_ms: Math.round(performance.now() - inicio),
    banco: bancoOk ? "ok" : "falha",
    modelos: {
      medidos: modelos.length,
      saudaveis: modelos.filter((m) => m.ok).length,
      detalhe: modelos.slice(0, 12),
    },
    integracoes: integracoes,
    uso_24h: api.medido
      ? { chamadas_api: api.chamadas, erros: api.erros, taxa_erro: api.taxa_erro ?? null }
      : { chamadas_api: null, erros: null, taxa_erro: null },
    servicos: listaServicos,
    telemetria: {
      janela_horas: 24,
      tabelas,
      api,
      modelos: usoModelos,
    },
    incidentes,
    diagnostico,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  const url = new URL(req.url);
  const acao = url.searchParams.get("acao");

  if (acao === "ping" || acao === "download") {
    const ident = await resolverIdentidade(req).catch(() => null);
    if (!ident) return json({ ok: false, erro: "login_necessario" }, 401, { "Cache-Control": "no-store" });
    const ip = ipDe(req);
    const limite = acao === "ping" && req.method === "GET" ? 60 : 6;
    if (!(await liberar(`telemetria-${acao}:${ident.id}:${ip}`, limite, "minute"))) return respostaLimite({ "Cache-Control": "no-store" });
    const t0 = performance.now();
    if (acao === "download") {
      if (req.method !== "GET") return json({ ok: false, erro: "metodo_nao_suportado" }, 405, { "Cache-Control": "no-store" });
      const pedido = Number(url.searchParams.get("bytes") ?? 262144);
      const bytes = Math.max(1024, Math.min(TETO_DOWNLOAD_BYTES, Number.isFinite(pedido) ? Math.floor(pedido) : 262144));
      const corpo = new Uint8Array(bytes);
      for (let i = 0; i < bytes; i++) corpo[i] = (i * 31 + 17) & 255;
      return new Response(corpo, { status: 200, headers: {
        "Content-Type": "application/octet-stream", "Content-Length": String(bytes),
        "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "content-length",
      }});
    }
    if (req.method === "GET" || req.method === "HEAD") {
      return json({ ok: true, acao: "ping", servidor_em: new Date().toISOString(), ms_servidor: Math.round(performance.now() - t0) }, 200, { "Cache-Control": "no-store" });
    }
    if (req.method === "POST") {
      const declarado = Number(req.headers.get("content-length") ?? 0);
      if (Number.isFinite(declarado) && declarado > TETO_UPLOAD_BYTES) {
        return json({ ok: false, acao: "ping", erro: "corpo_acima_do_teto", teto_bytes: TETO_UPLOAD_BYTES }, 413, { "Cache-Control": "no-store" });
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const leitura = contarBytesComTeto(req.body, TETO_UPLOAD_BYTES);
      const prazo = new Promise<{ bytes: number; excedeu: boolean; prazo: true }>((resolve) => {
        timer = setTimeout(() => resolve({ bytes: 0, excedeu: false, prazo: true }), 10_000);
      });
      const resultado: any = await Promise.race([leitura, prazo]);
      if (timer) clearTimeout(timer);
      if (resultado.prazo) return json({ ok: false, acao: "ping", erro: "prazo_leitura" }, 408, { "Cache-Control": "no-store" });
      const ms_servidor = Math.round(performance.now() - t0);
      if (resultado.excedeu) return json({ ok: false, acao: "ping", erro: "corpo_acima_do_teto", teto_bytes: TETO_UPLOAD_BYTES, bytes_lidos: resultado.bytes, ms_servidor }, 413, { "Cache-Control": "no-store" });
      return json({ ok: true, acao: "ping", bytes: resultado.bytes, ms_servidor, servidor_em: new Date().toISOString() }, 200, { "Cache-Control": "no-store" });
    }
    return json({ ok: false, erro: "metodo_nao_suportado" }, 405, { "Cache-Control": "no-store" });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json({ ok: false, erro: "metodo_nao_suportado" }, 405, { "Cache-Control": "no-store" });
  }

  const ident = await resolverIdentidade(req).catch(() => null);
  const detalhado = Boolean(ident && (ehAdmin(ident) || ["dev", "owner", "dono"].includes(ident.role)));
  const chave = detalhado ? "detalhado" : "publico";
  let entrada = cacheCorpo.get(chave);
  const serviuCache = Boolean(entrada && Date.now() - entrada.em < CORPO_TTL_MS);
  if (!serviuCache) {
    let voo = corpoEmVoo.get(chave);
    if (!voo) {
      voo = montarStatus(detalhado).then((dados) => { cacheCorpo.set(chave, { em: Date.now(), dados }); return dados; })
        .finally(() => corpoEmVoo.delete(chave));
      corpoEmVoo.set(chave, voo);
    }
    await voo.catch(() => null);
    entrada = cacheCorpo.get(chave);
    if (!entrada) return json({ ok: false, error: "status indisponível" }, 503, { "Cache-Control": "no-store" });
  }
  return json({ ...entrada.dados, cache: serviuCache, ms_painel: entrada.dados.resposta_ms ?? null }, 200, {
    "Cache-Control": detalhado ? "private, no-store" : CACHE,
  });
});
