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
// Conferência/fallback de texto é chamada NÃO-streaming: o prazo é até a
// resposta INTEIRA, não até o 1º token. Reusar timeoutMs() (8s, 1º token)
// aqui matava modelo saudável lento (ultra 550b) e o usuário ficava sem texto.
export const textoFallbackMs = () => envMs("SKYNET_TEXTO_FALLBACK_MS", 15_000);
export const textoFallbackTotalMs = () => envMs("SKYNET_TEXTO_FALLBACK_TOTAL_MS", 40_000);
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
      // Sem ORDER BY, o LIMIT cortava linhas arbitrárias se a tabela
      // passasse de 200 modelos (histórico de ids aposentados): as mais
      // recentes são as que decidem a fila de agora. consec_fail fica fora
      // do select de propósito: a coluna só existe depois da migration
      // 20261231120000 e pedi-la antes derrubaria a leitura inteira.
      const { data } = await svc.from("model_health")
        .select("model_id, ok, fail, avg_ms, cooldown_until, last_error, updated_at")
        .order("updated_at", { ascending: false })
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
 * Saúde EFETIVA para decidir a fila (puro, testável):
 * - os contadores ok/fail são cumulativos para sempre; sem decaimento, um
 *   modelo que foi ótimo há um mês (e morreu) abria a fila, e um que falhou
 *   muito no começo nunca se recuperava na taxa. As amostras decaem com
 *   meia-vida de 7 dias desde `updated_at`: saúde velha volta a ser
 *   "desconhecida" e o modelo é reexplorado em vez de condenado/coroado.
 * - a taxa é bayesiana (prior 0,85 com peso 10): 1/1 não vira 100% nem
 *   0/1 vira 0% — pouca amostra não enterra nem coroa ninguém.
 * - a latência velha mistura de volta para o padrão de 2500ms pelo mesmo
 *   fator: avg_ms de mês passado não é a latência de hoje.
 * Linha sem `updated_at` válido (legado/mock) é tratada como fresca.
 */
export const SAUDE_MEIA_VIDA_MS = 7 * 24 * 3600 * 1000;
export function saudeEfetiva(
  h: HealthRow | undefined,
  agora: number = Date.now(),
): { amostras: number; taxa: number; latenciaMs: number; frescor: number } {
  const ok = Math.max(0, h?.ok ?? 0);
  const fail = Math.max(0, h?.fail ?? 0);
  const total = ok + fail;
  const atualizado = h?.updated_at ? new Date(h.updated_at).getTime() : NaN;
  const idade = Number.isFinite(atualizado) ? Math.max(0, agora - atualizado) : 0;
  const frescor = Math.pow(0.5, idade / SAUDE_MEIA_VIDA_MS);
  const amostras = total * frescor;
  const taxa = (ok * frescor + 8.5) / (amostras + 10);
  const medida = h?.avg_ms && h.avg_ms > 0 ? h.avg_ms : 2500;
  const latenciaMs = medida * frescor + 2500 * (1 - frescor);
  return { amostras, taxa, latenciaMs, frescor };
}

/**
 * Prior de preferência a partir da verificação AO VIVO de 2026-12-30
 * (casamento por trecho do id, pois o catálogo real vive no secret
 * SKYNET_CATALOG e a ordem dele pode estar velha):
 * - saudáveis comprovados: ultra-550b, super-vl-120b, laguna-xs-2.1,
 *   nano-omni (responderam texto final na 1ª tentativa);
 * - falhos na 1ª tentativa: bolt e lightning (só raciocínio / truncado
 *   "pr"), kimi-k3.1-pro, step-5-preview, glm-5.3-flash,
 *   minimax-m3.1-flash e qwen4-35b (caíram para o fallback Ultra).
 * Isto é só um PRIOR: o peso cai conforme model_health acumula amostras
 * (ver pontuacao), então saúde medida em produção assume a decisão e um
 * modelo que se recuperar volta sozinho — nada de hardcode cego eterno.
 * Os falhos também nunca ABREM a fila automática (trava em pickChain):
 * só entram como reserva, atrás de qualquer modelo não-reserva.
 */
const PREFERENCIAS: { teste: RegExp; bonus: number }[] = [
  { teste: /ultra[^/]*550b|550b/, bonus: 40 },
  { teste: /super[-_.]?vl/, bonus: 40 },
  { teste: /laguna/, bonus: 32 },
  { teste: /nano[-_.]?omni/, bonus: 32 },
  { teste: /bolt/, bonus: -40 },
  { teste: /lightning/, bonus: -32 },
  { teste: /qwen[^/]*35b/, bonus: -32 },
  { teste: /minimax/, bonus: -32 },
  { teste: /step[-_.]?5/, bonus: -32 },
  { teste: /kimi/, bonus: -40 },
  { teste: /(^|[/_.-])glm/, bonus: -40 },
];
const RESERVA = /bolt|lightning|qwen[^/]*35b|minimax|step[-_.]?5|kimi|(^|[/_.-])glm/;
export const ehReserva = (id: string) => RESERVA.test(id.toLowerCase());
/**
 * Reserva pelo prior, MAS reabilitável: com histórico medido suficiente e
 * taxa alta, o modelo volta a disputar a cabeça — saúde manda, não o prior.
 */
export function ehReservaAgora(m: ModelInfo, h: HealthRow | undefined): boolean {
  if (!ehReserva(m.id)) return false;
  // Reabilitação exige histórico RECENTE: amostras efetivas (com decaimento)
  // e taxa bayesiana — sucesso de mês passado não tira ninguém da reserva.
  const ef = saudeEfetiva(h);
  if (ef.amostras >= 20 && ef.taxa >= 0.8 && !emCooldown(h)) return false;
  return true;
}
function preferencia(id: string): number {
  const minusculo = id.toLowerCase();
  for (const p of PREFERENCIAS) if (p.teste.test(minusculo)) return p.bonus;
  return 0;
}

function pontuacao(m: ModelInfo, h: HealthRow | undefined): number {
  const ef = saudeEfetiva(h);
  const penalLatencia = Math.min(ef.latenciaMs / 1000, 30) * 1.6;
  // priority é desempate, não sentença: provedores extras entram com
  // priority 100+ e a penalidade sem teto (-80) os enterrava atrás até de
  // reserva morta — a rede de segurança de outro provedor nunca era
  // alcançada no fallback. Teto em 20 mantém a ordem declarada sem isso.
  const penalPrioridade = Math.min(Math.max(m.priority, 0), 20) * 0.8;
  // A taxa já entra como 100*taxa; a antiga penalFalha=(1-taxa)*60 punia a
  // mesma falha uma segunda vez e enterrava modelo bom com poucas amostras.
  // O prior de preferência decai com as amostras EFETIVAS (10 = metade do
  // peso, 90 = 1/10): saúde medida e recente manda, o prior desempata.
  const pesoPrior = 10 / (10 + ef.amostras);
  return 100 * ef.taxa - penalLatencia - penalPrioridade + preferencia(m.id) * pesoPrior;
}

/**
 * Ordena modelos pela saúde atual (nota + reserva/cooldown por último).
 * Usado por /models (catálogo exibido já vem com saudáveis na frente mesmo
 * se a ordem do secret estiver velha) e pelo fallback de texto.
 */
export function ordenarPorSaude(
  modelos: ModelInfo[],
  saude: Map<string, HealthRow>,
): ModelInfo[] {
  return [...modelos].sort((a, b) => {
    const grupo = (m: ModelInfo) =>
      (emCooldown(saude.get(m.id)) ? 2 : 0) + (ehReservaAgora(m, saude.get(m.id)) ? 1 : 0);
    return grupo(a) - grupo(b) || pontuacao(b, saude.get(b.id)) - pontuacao(a, saude.get(a.id));
  });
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

  // Reserva (falhos verificados em 2026-12-30: bolt/lightning/kimi/glm/
  // step/minimax/qwen35) nunca abre a fila automática nem fica na frente de
  // modelo não-reserva: vai para o fim. Pedido explícito por id continua
  // sendo respeitado (o usuário escolheu aquele modelo).
  if (!pedidoValido && fila.length > 1) {
    const cabeca = fila.filter((m) => !ehReservaAgora(m, h.get(m.id)));
    if (cabeca.length && cabeca.length < fila.length) {
      fila = [...cabeca, ...fila.filter((m) => ehReservaAgora(m, h.get(m.id)))];
    }
  }

  const filaFinal = fila.slice(0, orcamentoModo.maxCandidatos);

  // EXPLORAÇÃO: modelos sem histórico nunca entram na conta se só a nota decidir
  // (os já medidos sempre ganham). Reservamos a última vaga para um deles, em rodízio,
  // para que a base de saúde cresça e o roteador descubra modelos novos e bons.
  // Correções: histórico velho (amostras efetivas < 1 após o decaimento)
  // também é explorável — antes só quem nunca tinha linha entrava, e modelo
  // aposentado/reativado nunca era remedido; nunca quem está em cooldown;
  // nunca com fila curta (<3 a última vaga É a rede de segurança); e
  // sorteio de verdade — a semente por minuto mandava TODOS os pedidos do
  // mesmo minuto para o mesmo desconhecido.
  const semHistorico = todos.filter(
    (m) => saudeEfetiva(h.get(m.id)).amostras < 1 && !ehReserva(m.id) &&
      !emCooldown(h.get(m.id)) && !filaFinal.some((f) => f.id === m.id),
  );
  if (semHistorico.length && filaFinal.length >= 3) {
    const escolhido = semHistorico[Math.floor(Math.random() * semHistorico.length)];
    filaFinal[filaFinal.length - 1] = escolhido;
  }

  return { fila: filaFinal, pedido: pedido ?? "auto", auto, modo, ...(semCompativel ? { semCompativel } : {}) };
}

// ------------------------------------------------------------------ registro
/**
 * Próxima linha de saúde a partir da atual (puro; a RPC
 * `registrar_saude_modelo` da migration 20261231120000 faz a MESMA conta
 * atomicamente no banco — este caminho é o fallback pré-migration).
 * - latência: EWMA com alfa = 1/min(ok,10) (média de verdade no começo,
 *   alfa 0,1 depois). O (antiga+nova)/2 anterior dava peso 50% à última
 *   amostra para sempre: um pico isolado dobrava a "latência" do modelo e
 *   derrubava a nota dele na fila seguinte.
 * - ms inválido/zero em sucesso NÃO zera a média (latência desconhecida
 *   não é latência zero); ms é limitado a 120s (timeout de conferência).
 * - falha não mexe na média: avg_ms é latência de quem RESPONDEU. Misturar
 *   tempo-até-falhar punia modelo que falha rápido duas vezes.
 */
export function calcularRegistroSaude(
  row: HealthRow | null,
  modelId: string,
  sucesso: boolean,
  ms: number,
  erro?: string,
  agora: number = Date.now(),
): Record<string, unknown> {
  const ok = (row?.ok ?? 0) + (sucesso ? 1 : 0);
  const fail = (row?.fail ?? 0) + (sucesso ? 0 : 1); // cumulativo: alimenta a taxa (com decaimento na leitura)
  const mediaAntiga = row?.avg_ms ?? 0;
  const msValido = Number.isFinite(ms) && ms > 0 ? Math.min(Math.round(ms), 120_000) : 0;
  let avg = mediaAntiga || 0;
  if (sucesso && msValido > 0) {
    if (!mediaAntiga) avg = msValido;
    else {
      const alfa = 1 / Math.min(Math.max(ok, 1), 10);
      avg = Math.round(mediaAntiga * (1 - alfa) + msValido * alfa);
    }
  }

  // Falhas CONSECUTIVAS decidem o cooldown (antes era o fail cumulativo, que
  // nunca resetava: modelo com 3 falhas na vida ficava 10min de castigo por
  // qualquer tropeço novo). Sucesso zera o contador.
  // A coluna consec_fail é opcional: se ela não existir no banco, o contador
  // viaja embutido no fim de last_error ("... [consec=2]") e some no sucesso,
  // quando last_error volta a null. A migration cria a coluna e dispensa isso.
  const temColunaConsec = !!row && "consec_fail" in row;
  const consecAnterior = temColunaConsec
    ? Number(row?.consec_fail ?? 0)
    : Number(/\[consec=(\d+)\]$/.exec(row?.last_error ?? "")?.[1] ?? 0);
  const consec = sucesso ? 0 : consecAnterior + 1;

  let cooldown: string | null = null;
  if (!sucesso) {
    const janela = COOLDOWN_CONSEC_MS[Math.min(consec, COOLDOWN_CONSEC_MS.length) - 1];
    cooldown = new Date(agora + janela).toISOString();
  }

  return {
    model_id: modelId,
    ok,
    fail,
    avg_ms: avg,
    cooldown_until: cooldown,
    last_error: sucesso ? null : `${(erro ?? "erro").slice(0, 180)} [consec=${consec}]`,
    updated_at: new Date(agora).toISOString(),
    ...(temColunaConsec ? { consec_fail: consec } : {}),
  };
}

export async function registrar(
  svc: any,
  modelId: string,
  sucesso: boolean,
  ms: number,
  erro?: string,
): Promise<void> {
  try {
    // Caminho atômico (migration 20261231120000): um UPDATE só no banco.
    // O ler-modificar-escrever abaixo perde contagem sob concorrência —
    // duas respostas simultâneas liam a mesma linha e a segunda escrita
    // apagava o registro da primeira (ok/fail/cooldown errados).
    if (typeof svc?.rpc === "function") {
      const { error } = await svc.rpc("registrar_saude_modelo", {
        p_model_id: modelId,
        p_sucesso: sucesso,
        p_ms: Number.isFinite(ms) && ms > 0 ? Math.min(Math.round(ms), 120_000) : 0,
        p_erro: sucesso ? null : (erro ?? "erro").slice(0, 180),
      });
      if (!error) {
        cacheSaude = null;
        return;
      }
      // Só cai para o caminho legado se a função ainda não existe
      // (pré-migration). Erro transitório da RPC não pode virar escrita
      // dupla nem mascarar o problema: métrica é opcional, desiste.
      const codigo = String(error?.code ?? "");
      const msg = String(error?.message ?? "");
      const semFuncao = codigo === "PGRST202" || codigo === "42883" ||
        /registrar_saude_modelo.*(not found|does not exist|schema cache)/i.test(msg);
      if (!semFuncao) return;
    }
    const { data } = await svc.from("model_health").select("*").eq("model_id", modelId).maybeSingle();
    await svc.from("model_health").upsert(
      calcularRegistroSaude(data as HealthRow | null, modelId, sucesso, ms, erro),
      { onConflict: "model_id" },
    );
    cacheSaude = null; // próxima pickChain já enxerga o novo cooldown
  } catch { /* métrica é opcional: nunca quebra o chat */ }
}

// ------------------------------------------------------- texto final / fallback
// Verificação 2026-12-30: no modo auto o vencedor do hedge era quem
// entregava o 1º token de RACIOCÍNIO (bolt/lightning), cancelava os
// saudáveis em paralelo, registrava "sucesso" e no fim não havia texto
// final. A conferência então tentava o MESMO modelo primeiro, com um
// orçamento único de 8s e um catch em volta do loop inteiro: o timeout
// dele matava a fila e o usuário recebia a frase de erro com HTTP 200.
// As peças abaixo são a correção, testáveis sem rede:
// 1) avaliarTextoFinal decide se o que chegou é resposta de verdade;
// 2) executarFallbackTexto tenta candidatos um a um, cada um com seu
//    timeout e seu catch — timeout de um nunca mata o próximo nem uma
//    resposta parcial boa já obtida;
// 3) candidatosFallbackTexto busca no catálogo INTEIRO (não só na fila
//    cortada do hedge), ordenado por saúde, excluindo quem já falhou.

export type MotivoTexto = "ok" | "vazio" | "so-raciocinio" | "truncado" | "json-ferramenta";

/**
 * O texto inteiro é só a chamada de uma ferramenta em JSON (eco do modelo),
 * não uma resposta? Reproduzido em produção 2026-12-31 (conta descartável):
 * "Calcule 10/0" -> tool.failed consistente, mas a resposta final persistida
 * foi `{"name":"calcular","arguments:{...}}` (e, noutra vez, só
 * `{"expressao":"10/0"}`) — JSON bruto na tela e no histórico. JSON
 * legítimo pedido pelo usuário (outras chaves) continua válido.
 */
export function ehJsonDeFerramenta(textoBruto: string): boolean {
  let texto = String(textoBruto ?? "").trim();
  const cerca = texto.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (cerca) texto = cerca[1].trim();
  if (!texto.startsWith("{") || !texto.endsWith("}")) return false;
  try {
    const obj = JSON.parse(texto);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const chaves = Object.keys(obj).map((c) => c.toLowerCase());
    const temNome = chaves.some((c) => ["name", "tool", "function", "ferramenta", "acao", "action"].includes(c));
    const temArgs = chaves.some((c) =>
      ["arguments", "args", "parameters", "parametros", "expressao", "input", "consulta", "query"].includes(c)
    );
    if (temNome && temArgs) return true;
    // eco só dos argumentos: {"expressao":"10/0"} / {"consulta":"..."}
    // (pesquisa reproduzida 2026-12-31: {"acao":"buscar","consulta":...})
    return chaves.length === 1 && ["expressao", "consulta", "query"].includes(chaves[0]);
  } catch {
    // variante malformada vista em produção: "arguments: { sem fechar aspas
    return /"(?:name|tool|function|ferramenta)"\s*:\s*"[a-z0-9_.-]+"/i.test(texto) &&
      /arguments|expressao/i.test(texto);
  }
}

/** Abaixo disto, finish_reason=length é truncamento (ex.: "pr"), não resposta. */
export const TRUNCADO_MAX_CHARS = 48;
/** Texto segurado no stream até validar: truncado descartado nunca aparece. */
export const SEGURAR_TEXTO_CHARS = TRUNCADO_MAX_CHARS;

export function avaliarTextoFinal(entrada: {
  texto: string;
  finishReason?: string | null;
  /** houve token de raciocínio (reasoning_content/reasoning) */
  raciocinio?: boolean;
  /** stream cortou sem finish_reason/[DONE] (ócio, queda de conexão) */
  cortado?: boolean;
}): { ok: boolean; motivo: MotivoTexto; texto: string } {
  const texto = String(entrada.texto ?? "").trim();
  if (!texto) {
    return { ok: false, motivo: entrada.raciocinio ? "so-raciocinio" : "vazio", texto };
  }
  // Só a chamada da ferramenta em JSON não é resposta: cai para a
  // conferência, que sintetiza em texto com o contexto da ferramenta
  // (inclusive a falha dela) em vez de mostrar/persistir JSON bruto.
  if (ehJsonDeFerramenta(texto)) {
    return { ok: false, motivo: "json-ferramenta", texto };
  }
  // Bateu no teto de saída com quase nada de texto: o raciocínio comeu o
  // orçamento (lightning devolveu "pr"). Texto substantivo cortado no teto
  // (>= TRUNCADO_MAX_CHARS) é resposta parcial boa: mantém, não descarta.
  if (entrada.finishReason === "length" && texto.length < TRUNCADO_MAX_CHARS) {
    return { ok: false, motivo: "truncado", texto };
  }
  // Stream cortado no meio de uma palavra/frase curta, sem pontuação final.
  if (entrada.cortado && texto.length < 16 && !/[.!?…:;)\]"'»]$/.test(texto)) {
    return { ok: false, motivo: "truncado", texto };
  }
  return { ok: true, motivo: "ok", texto };
}

export interface TentativaTexto {
  id: string;
  ok: boolean;
  motivo: MotivoTexto | "timeout" | "erro";
  ms: number;
  detalhe?: string;
}

export interface ResultadoFallbackTexto {
  /** texto final válido; parcial mais longo se todos falharem; null se nada */
  texto: string | null;
  /** modelo que entregou `texto` (null quando texto é o parcial inicial) */
  modelo: string | null;
  motivoFinal: "ok" | "parcial" | "sem-texto" | "cancelado";
  tentativas: TentativaTexto[];
}

/**
 * Tenta cada candidato até um entregar texto final válido.
 * `tentar(cand, timeoutMs)` deve respeitar timeoutMs (AbortSignal) e
 * devolver {texto, finishReason, raciocinio}. Nunca lança por causa de
 * um candidato: erro/timeout/vazio/truncado só registram a tentativa e
 * passam para o próximo. Parcial truncado é guardado e só usado se
 * nenhum candidato entregar texto completo.
 */
export async function executarFallbackTexto<T extends { id: string }>(
  candidatos: T[],
  tentar: (
    cand: T,
    timeoutMs: number,
  ) => Promise<{ texto: string; finishReason?: string | null; raciocinio?: boolean }>,
  opts: {
    timeoutPorCandidatoMs?: number;
    orcamentoTotalMs?: number;
    /** parcial já obtido (ex.: truncado do stream) — nunca piora o resultado */
    parcialInicial?: string | null;
    maxCandidatos?: number;
    /** cancelamento do cliente: para entre candidatos e não registra
     *  o candidato interrompido como falha de saúde do modelo */
    sinal?: AbortSignal | null;
  } = {},
): Promise<ResultadoFallbackTexto> {
  const porCandidato = opts.timeoutPorCandidatoMs ?? textoFallbackMs();
  const prazo = Date.now() + (opts.orcamentoTotalMs ?? textoFallbackTotalMs());
  const tentativas: TentativaTexto[] = [];
  // Parcial inicial que é eco de ferramenta em JSON nunca é mantido (mesma
  // regra dos candidatos): o desfecho honesto é "sem-texto", não JSON bruto.
  const parcialBruto = opts.parcialInicial?.trim() ? opts.parcialInicial.trim() : null;
  let parcial: string | null = parcialBruto && !ehJsonDeFerramenta(parcialBruto) ? parcialBruto : null;
  let modeloParcial: string | null = null;

  for (const cand of candidatos.slice(0, opts.maxCandidatos ?? 6)) {
    if (opts.sinal?.aborted) break;
    const restante = prazo - Date.now();
    // Orçamento residual irrisório não vira tentativa: chamar um modelo com
    // poucos ms só registra um timeout injusto na saúde dele.
    if (restante < 250) break;
    const limite = Math.min(porCandidato, restante);
    const t0 = Date.now();
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([
        tentar(cand, limite),
        new Promise<never>((_, rejeitar) => {
          timer = setTimeout(() => rejeitar(new Error("timeout conferência")), limite);
          // mesmo se tentar() ignorar o sinal, o fallback não fica preso
          opts.sinal?.addEventListener("abort", () => {
            const e = new Error("execução cancelada"); e.name = "AbortError"; rejeitar(e);
          }, { once: true });
        }),
      ]).finally(() => clearTimeout(timer));
      if (opts.sinal?.aborted) break; // entregou tarde: descarta, não é sucesso nem falha
      const avaliacao = avaliarTextoFinal(r);
      tentativas.push({
        id: cand.id,
        ok: avaliacao.ok,
        motivo: avaliacao.motivo,
        ms: Date.now() - t0,
      });
      if (avaliacao.ok) {
        return { texto: avaliacao.texto, modelo: cand.id, motivoFinal: "ok", tentativas };
      }
      // JSON de ferramenta nunca vira o parcial mantido: se todos os
      // candidatos ecoarem a chamada, o desfecho é a frase honesta do
      // chamador, não JSON bruto.
      if (avaliacao.motivo !== "json-ferramenta" && avaliacao.texto &&
          (!parcial || avaliacao.texto.length > parcial.length)) {
        parcial = avaliacao.texto;
        modeloParcial = cand.id;
      }
    } catch (e) {
      if (opts.sinal?.aborted) break; // cancelado nunca vira falha do modelo
      const nome = String((e as Error)?.name ?? "");
      const msg = String((e as Error)?.message ?? e);
      tentativas.push({
        id: cand.id,
        ok: false,
        motivo: nome === "TimeoutError" || /timeout/i.test(msg) ? "timeout" : "erro",
        ms: Date.now() - t0,
        detalhe: msg.slice(0, 120),
      });
      // segue para o próximo candidato: timeout/erro de um não mata a fila
    }
  }

  if (opts.sinal?.aborted) {
    return { texto: null, modelo: null, motivoFinal: "cancelado", tentativas };
  }
  if (parcial) {
    return { texto: parcial, modelo: modeloParcial, motivoFinal: "parcial", tentativas };
  }
  return { texto: null, modelo: null, motivoFinal: "sem-texto", tentativas };
}

/**
 * Candidatos do fallback de texto: catálogo inteiro conversável, ordenado
 * por saúde (saudáveis primeiro, reserva/cooldown por último), sem quem
 * já falhou nesta resposta. Mesmo com o secret antigo (ordem errada) e
 * mesmo se o saudável ficou fora da fila cortada do hedge, ele é achado.
 */
export async function candidatosFallbackTexto(
  svc: any,
  excluirIds: string[] = [],
): Promise<ModelInfo[]> {
  const sobrescritas = lerSobrescritas(Deno.env.get("SKYNET_CAPACIDADES"));
  const excluir = new Set(excluirIds);
  const conversaveis = catalog().filter(
    (m) => !excluir.has(m.id) && providerOf(m.provider) &&
      atende(capacidadesDe(m.id, sobrescritas), {}),
  );
  const saude = await health(svc).catch(() => new Map<string, HealthRow>());
  const ordenados = ordenarPorSaude(conversaveis, saude);
  // Rede de segurança de OUTRO provedor dentro do alcance do fallback
  // (executarFallbackTexto tenta no máximo 6): se a NVIDIA inteira cair,
  // os 6 primeiros seriam todos dela (reserva inclusa) e o provedor
  // secundário — que existe exatamente para esse dia — nunca seria chamado.
  // O melhor modelo de outro provedor garante a última vaga da janela.
  const JANELA = 6;
  if (ordenados.length > JANELA) {
    const idxOutro = ordenados.findIndex((m, i) => i >= JANELA && m.provider !== "primary");
    const jaTemOutro = ordenados.slice(0, JANELA).some((m) => m.provider !== "primary");
    if (idxOutro >= JANELA && !jaTemOutro) {
      const [outro] = ordenados.splice(idxOutro, 1);
      ordenados.splice(JANELA - 1, 0, outro);
    }
  }
  return ordenados;
}
