// Roteador automático de modelos do SKYNET (compartilhado pelas edge functions).
// Objetivo: o frontend nunca escolhe "o modelo da moda" — ele pede "auto" e o
// servidor decide quem responde, com base em saúde, latência e prioridade.
// Se um modelo falhar, demorar ou der erro, o próximo da fila assume sozinho.

import { atende, capacidadesDe, lerSobrescritas, type Requisitos } from "./capacidades.ts";
import { normalizarModo, orcamentoDoModo, type ModoInteligencia } from "./agent-core/modos.ts";

export { normalizarModo, type ModoInteligencia };

export type ModelTier = "rapido" | "equilibrado" | "potente" | "raciocinio";

export interface Provider {
  id: string;
  baseUrl: string;
  keyEnv: string;
}

export interface ModelInfo {
  id: string;
  provider: string;
  label: string;
  tier: ModelTier;
  priority: number; // menor = preferido dentro do mesmo tier
}

export interface HealthRow {
  model_id: string;
  ok: number;
  fail: number;
  avg_ms: number;
  cooldown_until: string | null;
  last_error: string | null;
  updated_at?: string | null;
  /** falhas consecutivas (coluna opcional; sem ela o contador vai embutido em last_error) */
  consec_fail?: number | null;
}

const DEFAULT_TIMEOUT_MS = 8000; // deadline até o 1º TOKEN de cada candidato (headers não contam)
const DEFAULT_ORCAMENTO_MS = 25_000; // orçamento total até o 1º token, somando todos os candidatos
const DEFAULT_OCIO_STREAM_MS = 15_000; // stream que fica 15s sem entregar nada é abortado
// Hedge: se o candidato da vez não entregou o 1º token nesse prazo, o próximo
// da fila entra EM PARALELO (o perdedor é cancelado, sem registrar falha).
const HEDGE_RAPIDO_MS = 2500; // tiers rapido/equilibrado
const HEDGE_POTENTE_MS = 4000; // tiers potente/raciocinio (1º token naturalmente mais lento)
// Cooldown por falhas CONSECUTIVAS (sucesso zera o contador):
const COOLDOWN_CONSEC_MS = [30_000, 120_000, 600_000]; // 1ª, 2ª, 3ª+ falha seguida

const envMs = (nome: string, padrao: number) => {
  const v = Number(Deno.env.get(nome));
  return Number.isFinite(v) && v > 0 ? v : padrao;
};
export const timeoutMs = () => envMs("SKYNET_MODEL_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
export const orcamentoMs = () => envMs("SKYNET_ORCAMENTO_MS", DEFAULT_ORCAMENTO_MS);
export const ocioStreamMs = () => envMs("SKYNET_OCIO_STREAM_MS", DEFAULT_OCIO_STREAM_MS);
export const hedgeMs = (tier?: ModelTier) => {
  const forcado = Number(Deno.env.get("SKYNET_HEDGE_MS"));
  if (Number.isFinite(forcado) && forcado > 0) return forcado;
  return tier === "potente" || tier === "raciocinio" ? HEDGE_POTENTE_MS : HEDGE_RAPIDO_MS;
};

// ------------------------------------------------------------------ provedores
let cacheProvedores: { chave: string; lista: Provider[] } | null = null;
export function providers(): Provider[] {
  const chaveCache = `${Deno.env.get("OPENAI_BASE_URL") ?? ""}|${Deno.env.get("SKYNET_PROVIDERS") ?? ""}`;
  if (cacheProvedores?.chave === chaveCache) return cacheProvedores.lista;
  const lista = montarProvedores();
  cacheProvedores = { chave: chaveCache, lista };
  return lista;
}

function montarProvedores(): Provider[] {
  const lista: Provider[] = [];
  const primario: Provider = {
    id: "primary",
    baseUrl: (Deno.env.get("OPENAI_BASE_URL") ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
    keyEnv: "OPENAI_API_KEY",
  };
  lista.push(primario);

  // Provedores extras opcionais: SKYNET_PROVIDERS = [{"id":"nvidia","baseUrl":"https://integrate.api.nvidia.com/v1","keyEnv":"NVIDIA_API_KEY"}]
  const extra = Deno.env.get("SKYNET_PROVIDERS");
  if (extra) {
    try {
      const arr = JSON.parse(extra);
      if (Array.isArray(arr)) {
        for (const p of arr) {
          if (p && typeof p.id === "string" && typeof p.baseUrl === "string") {
            lista.push({
              id: p.id,
              baseUrl: String(p.baseUrl).replace(/\/+$/, ""),
              keyEnv: typeof p.keyEnv === "string" ? p.keyEnv : "OPENAI_API_KEY",
            });
          }
        }
      }
    } catch { /* catálogo extra inválido: ignora */ }
  }
  return lista;
}

export function providerOf(id: string): Provider | null {
  const p = providers().find((x) => x.id === id);
  if (!p) return null;
  return Deno.env.get(p.keyEnv) ? p : null;
}

// ------------------------------------------------------------------ catálogo
const TIERS: ModelTier[] = ["rapido", "equilibrado", "potente", "raciocinio"];

function catalogoBase(): ModelInfo[] {
  // 1) Catálogo completo em JSON (recomendado)
  const raw = Deno.env.get("SKYNET_CATALOG");
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length) {
        return arr
          .filter((m) => m && typeof m.id === "string")
          .map((m, i) => ({
            id: m.id,
            provider: typeof m.provider === "string" ? m.provider : "primary",
            label: typeof m.label === "string" ? m.label : m.id,
            tier: (TIERS.includes(m.tier) ? m.tier : "equilibrado") as ModelTier,
            priority: Number.isFinite(m.priority) ? Number(m.priority) : i,
          }));
      }
    } catch { /* cai para o formato antigo */ }
  }

  // 2) Formato antigo: SKYNET_MODELS="a,b,c" (o 1º é o potente, os demais equilibrados)
  const lista = (Deno.env.get("SKYNET_MODELS") ?? "gpt-4o-mini,gpt-4o")
    .split(",").map((m) => m.trim()).filter(Boolean);
  return lista.map((id, i) => ({
    id,
    provider: "primary",
    label: id,
    tier: (i === 0 ? "equilibrado" : i === 1 ? "potente" : "rapido") as ModelTier,
    priority: i,
  }));
}

/**
 * Modelos declarados dentro de cada provedor extra.
 * `SKYNET_PROVIDERS` aceita, por provedor, uma lista `models` (array ou "a,b").
 * Assim um gateway (OmniRoute, por exemplo) entra no catálogo com um segredo só:
 *   [{"id":"omniroute","baseUrl":"https://host/v1","keyEnv":"OMNIROUTE_API_KEY",
 *     "models":["gpt-4o-mini","claude-3-5-sonnet"],"tier":"equilibrado"}]
 */
export function modelosDosProvedoresExtras(): ModelInfo[] {
  const extra = Deno.env.get("SKYNET_PROVIDERS");
  if (!extra) return [];
  let arr: unknown;
  try { arr = JSON.parse(extra); } catch { return []; }
  if (!Array.isArray(arr)) return [];

  const saida: ModelInfo[] = [];
  for (const p of arr) {
    if (!p || typeof p.id !== "string") continue;
    const brutos = Array.isArray(p.models) ? p.models : typeof p.models === "string" ? p.models.split(",") : [];
    const tier = (TIERS.includes(p.tier) ? p.tier : "equilibrado") as ModelTier;
    for (const bruto of brutos) {
      const id = String(bruto ?? "").trim();
      if (!id) continue;
      saida.push({
        id,
        provider: p.id,
        label: id,
        tier,
        priority: 100 + saida.length,
      });
    }
  }
  return saida;
}

let cacheCatalogo: { chave: string; lista: ModelInfo[] } | null = null;
export function catalog(): ModelInfo[] {
  const chaveCache = `${Deno.env.get("SKYNET_CATALOG") ?? ""}|${Deno.env.get("SKYNET_MODELS") ?? ""}|${Deno.env.get("SKYNET_PROVIDERS") ?? ""}`;
  if (cacheCatalogo?.chave === chaveCache) return cacheCatalogo.lista;
  const lista = montarCatalogo();
  cacheCatalogo = { chave: chaveCache, lista };
  return lista;
}

function montarCatalogo(): ModelInfo[] {
  const base = catalogoBase();
  const vistos = new Set(base.map((m) => `${m.provider}:${m.id}`));
  const extras = modelosDosProvedoresExtras().filter((m) => !vistos.has(`${m.provider}:${m.id}`));
  return extras.length ? [...base, ...extras] : base;
}

export function isKnown(id: string): boolean {
  return catalog().some((m) => m.id === id);
}

// ------------------------------------------------------------------ saúde
const SAUDE_TTL_MS = 3000; // pickChain repetido no mesmo isolate não relê o banco
let cacheSaude: { em: number; mapa: Map<string, HealthRow> } | null = null;
let saudeEmVoo: Promise<Map<string, HealthRow>> | null = null;

export async function health(svc: any): Promise<Map<string, HealthRow>> {
  if (cacheSaude && Date.now() - cacheSaude.em < SAUDE_TTL_MS) return cacheSaude.mapa;
  if (saudeEmVoo) return saudeEmVoo;
  saudeEmVoo = (async () => {
    const mapa = new Map<string, HealthRow>();
    try {
      const { data } = await svc.from("model_health")
        .select("model_id, ok, fail, avg_ms, cooldown_until, last_error, updated_at")
        .limit(200);
      for (const row of data ?? []) mapa.set(row.model_id, row as HealthRow);
    } catch { /* tabela ausente: todos começam saudáveis */ }
    cacheSaude = { em: Date.now(), mapa };
    return mapa;
  })();
  try { return await saudeEmVoo; } finally { saudeEmVoo = null; }
}

function emCooldown(h: HealthRow | undefined): boolean {
  if (!h?.cooldown_until) return false;
  return new Date(h.cooldown_until).getTime() > Date.now();
}

/**
 * Preferência por saúde/latência já medidas em produção (casamento por trecho
 * do id, pois o catálogo real vive no secret SKYNET_CATALOG):
 * rápido: bolt → lightning → qwen 35b · equilibrado: super-vl · potente: ultra 550b.
 * step-5, laguna e minimax foram rebaixados (lentos/instáveis); kimi e glm
 * nunca abrem a fila (ver a trava em pickChain) — só entram como reserva.
 */
const PREFERENCIAS: { teste: RegExp; bonus: number }[] = [
  { teste: /bolt/, bonus: 40 },
  { teste: /lightning/, bonus: 32 },
  { teste: /qwen[^/]*35b/, bonus: 24 },
  { teste: /super[-_.]?vl/, bonus: 40 },
  { teste: /ultra[^/]*550b|550b/, bonus: 40 },
  { teste: /step[-_.]?5/, bonus: -25 },
  { teste: /laguna/, bonus: -25 },
  { teste: /minimax/, bonus: -25 },
  { teste: /kimi/, bonus: -40 },
  { teste: /(^|[/_.-])glm/, bonus: -40 },
];
const ehKimiOuGlm = (id: string) => /kimi/.test(id.toLowerCase()) || /(^|[/_.-])glm/.test(id.toLowerCase());
function preferencia(id: string): number {
  const minusculo = id.toLowerCase();
  for (const p of PREFERENCIAS) if (p.teste.test(minusculo)) return p.bonus;
  return 0;
}

function pontuacao(m: ModelInfo, h: HealthRow | undefined): number {
  const ok = h?.ok ?? 0;
  const fail = h?.fail ?? 0;
  const total = ok + fail;
  const taxa = total === 0 ? 0.85 : ok / total; // sem histórico: otimista, mas não perfeito
  const latencia = h?.avg_ms && h.avg_ms > 0 ? h.avg_ms : 2500;
  const penalLatencia = Math.min(latencia / 1000, 30) * 1.6;
  const penalPrioridade = m.priority * 0.8;
  // A taxa já entra como 100*taxa; a antiga penalFalha=(1-taxa)*60 punia a
  // mesma falha uma segunda vez e enterrava modelo bom com poucas amostras.
  return 100 * taxa - penalLatencia - penalPrioridade + preferencia(m.id);
}

/**
 * Monta a fila de modelos que vão tentar responder.
 * - "auto" (ou vazio): todos, ordenados pela melhor nota agora.
 * - "melhor"/"best": começa pelos tiers mais fortes e cai para os leves.
 * - id específico: começa nele e mantém o resto como rede de segurança.
 */
export async function pickChain(
  svc: any,
  pedido: string | undefined,
  opts: {
    apenasConhecidos?: boolean;
    rapido?: boolean;
    forte?: boolean;
    requisitos?: Requisitos;
    /** preferência de modo do cliente (automatico|leve|maximo); backend decide o resto */
    modo?: unknown;
    complexidade?: number;
  } = {},
): Promise<{ fila: ModelInfo[]; pedido: string; auto: boolean; modo: ModoInteligencia; semCompativel?: boolean }> {
  // Modo de inteligência (Agent Core): leve força começo leve, máximo força
  // começo forte; automático mantém as heurísticas rapido/forte de quem chama.
  // Sem `modo` (clientes antigos) o comportamento é exatamente o de antes.
  const modo = normalizarModo(opts.modo);
  const orcamentoModo = orcamentoDoModo(modo, opts.complexidade ?? 0.5);
  if (modo === "leve") opts = { ...opts, rapido: true, forte: false };
  else if (modo === "maximo") opts = { ...opts, rapido: false, forte: true };
  const sobrescritas = lerSobrescritas(Deno.env.get("SKYNET_CAPACIDADES"));
  // modelos de imagem, áudio puro, moderação e calibração nunca conversam: saem SEMPRE do
  // roteador de chat (antes entravam na fila de exploração), e os requisitos do pedido
  // (visão, ferramentas, contexto) filtram o restante.
  const conversaveis = catalog().filter((m) => providerOf(m.provider) && atende(capacidadesDe(m.id, sobrescritas), {}));
  const exigentes = opts.requisitos && Object.values(opts.requisitos).some(Boolean)
    ? conversaveis.filter((m) => atende(capacidadesDe(m.id, sobrescritas), opts.requisitos!))
    : conversaveis;
  // se nenhum modelo declara o que o pedido exige, tenta com todos (melhor tentar do que calar)
  // e avisa quem chamou
  const semCompativel = exigentes.length === 0 && conversaveis.length > 0;
  const todos = exigentes.length ? exigentes : conversaveis;
  if (!todos.length) return { fila: [], pedido: pedido ?? "auto", auto: true, modo };

  const h = await health(svc);
  const disponiveis = todos.filter((m) => !emCooldown(h.get(m.id)));
  const base = disponiveis.length ? disponiveis : todos; // se todos de castigo, tenta de novo

  const pedidoLimpo = (pedido ?? "auto").trim().toLowerCase();
  const auto = !pedidoLimpo || pedidoLimpo === "auto" || pedidoLimpo === "melhor" || pedidoLimpo === "best";

  const ordenado = [...base].sort((a, b) => pontuacao(b, h.get(b.id)) - pontuacao(a, h.get(a.id)));

  let fila = ordenado;

  // MODO RÁPIDO: pedido curto começa pelos modelos leves/velozes e mantém os fortes
  // como rede de segurança (se o leve falhar, o potente responde em seguida).
  if (opts.rapido && (auto || pedidoLimpo === "melhor")) {
    const leves = ordenado.filter((m) => m.tier === "rapido" || m.tier === "equilibrado");
    const fortes = ordenado.filter((m) => m.tier !== "rapido" && m.tier !== "equilibrado");
    if (leves.length) fila = [...leves, ...fortes];
  }

  // MODO FORTE: pedido com ferramenta ou texto longo precisa de modelo que
  // sintetize conteúdo real. Modelo leve tende a devolver chamada de ferramenta
  // em XML ou resposta vazia, e o usuário fica sem a resposta.
  if (opts.forte && (auto || pedidoLimpo === "melhor")) {
    const fortes = ordenado.filter((m) => m.tier === "potente" || m.tier === "raciocinio");
    const medios = ordenado.filter((m) => m.tier === "equilibrado");
    const leves = ordenado.filter((m) => m.tier === "rapido");
    fila = [...fortes, ...medios, ...leves];
  }

  const pedidoValido = todos.find((m) => m.id.toLowerCase() === pedidoLimpo);
  if (pedidoValido) {
    fila = [pedidoValido, ...ordenado.filter((m) => m.id !== pedidoValido.id)];
  } else if ((pedidoLimpo === "melhor" || pedidoLimpo === "best") && !opts.rapido) {
    const fortes = ordenado.filter((m) => m.tier === "raciocinio" || m.tier === "potente");
    const resto = ordenado.filter((m) => m.tier !== "raciocinio" && m.tier !== "potente");
    fila = [...fortes, ...resto];
  }

  // kimi/glm nunca abrem a fila automática (1º token lento demais): vão para o
  // fim, como reserva. Pedido explícito por id continua sendo respeitado.
  if (!pedidoValido && fila.length > 1 && ehKimiOuGlm(fila[0].id)) {
    const cabeca = fila.filter((m) => !ehKimiOuGlm(m.id));
    if (cabeca.length) fila = [...cabeca, ...fila.filter((m) => ehKimiOuGlm(m.id))];
  }

  const filaFinal = fila.slice(0, orcamentoModo.maxCandidatos);

  // EXPLORAÇÃO: modelos sem histórico nunca entram na conta se só a nota decidir
  // (os já medidos sempre ganham). Reservamos a última vaga para um deles, em rodízio,
  // para que a base de saúde cresça e o roteador descubra modelos novos e bons.
  const semHistorico = todos.filter((m) => !h.get(m.id) && !ehKimiOuGlm(m.id));
  if (semHistorico.length && filaFinal.length > 1) {
    const semente = Math.abs(Number(pedidoLimpo.length) * 7 + new Date().getUTCMinutes()) % semHistorico.length;
    const escolhido = semHistorico[semente];
    const jaTem = filaFinal.some((m) => m.id === escolhido.id);
    if (!jaTem && filaFinal[0].id !== escolhido.id) filaFinal[filaFinal.length - 1] = escolhido;
  }

  return { fila: filaFinal, pedido: pedido ?? "auto", auto, modo, ...(semCompativel ? { semCompativel } : {}) };
}

// ------------------------------------------------------------------ registro
export async function registrar(
  svc: any,
  modelId: string,
  sucesso: boolean,
  ms: number,
  erro?: string,
): Promise<void> {
  try {
    const { data } = await svc.from("model_health").select("*").eq("model_id", modelId).maybeSingle();
    const row = data as HealthRow | null;
    const ok = (row?.ok ?? 0) + (sucesso ? 1 : 0);
    const fail = (row?.fail ?? 0) + (sucesso ? 0 : 1); // cumulativo: alimenta a taxa de sucesso
    const mediaAntiga = row?.avg_ms ?? 0;
    const avg = sucesso ? Math.round(mediaAntiga ? (mediaAntiga + ms) / 2 : ms) : (mediaAntiga || 0);

    // Falhas CONSECUTIVAS decidem o cooldown (antes era o fail cumulativo, que
    // nunca resetava: modelo com 3 falhas na vida ficava 10min de castigo por
    // qualquer tropeço novo). Sucesso zera o contador.
    // A coluna consec_fail é opcional: se ela não existir no banco, o contador
    // viaja embutido no fim de last_error ("... [consec=2]") e some no sucesso,
    // quando last_error volta a null. Criar a coluna dispensa o embutido.
    const temColunaConsec = !!row && "consec_fail" in row;
    const consecAnterior = temColunaConsec
      ? Number(row?.consec_fail ?? 0)
      : Number(/\[consec=(\d+)\]$/.exec(row?.last_error ?? "")?.[1] ?? 0);
    const consec = sucesso ? 0 : consecAnterior + 1;

    let cooldown: string | null = null;
    if (!sucesso) {
      const janela = COOLDOWN_CONSEC_MS[Math.min(consec, COOLDOWN_CONSEC_MS.length) - 1];
      cooldown = new Date(Date.now() + janela).toISOString();
    }

    await svc.from("model_health").upsert({
      model_id: modelId,
      ok,
      fail,
      avg_ms: avg,
      cooldown_until: cooldown,
      last_error: sucesso ? null : `${(erro ?? "erro").slice(0, 180)} [consec=${consec}]`,
      updated_at: new Date().toISOString(),
      ...(temColunaConsec ? { consec_fail: consec } : {}),
    }, { onConflict: "model_id" });
    cacheSaude = null; // próxima pickChain já enxerga o novo cooldown
  } catch { /* métrica é opcional: nunca quebra o chat */ }
}
