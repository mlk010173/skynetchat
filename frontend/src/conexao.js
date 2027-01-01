import { gravarLocal } from "./consentimento.js";
// Conexão resiliente: timeout, retry com backoff e cache stale-while-revalidate.
// Módulo puro (sem Supabase) para poder ser testado isolado e reusado em
// lib.js, Sidebar, media e Home sem mudar os contratos de resposta.

const STATUS_RETRY = new Set([408, 429, 502, 503, 504]);
const METODOS_IDEMPOTENTES = new Set(["GET", "HEAD", "OPTIONS"]);

function erroTimeout(ms) {
  const e = new Error(`Tempo esgotado (${Math.round(ms / 1000)}s) esperando o servidor.`);
  e.name = "TimeoutError";
  e.code = "timeout";
  return e;
}

function dormirPadrao(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Espera de reconexão: backoff exponencial com teto + jitter.
 * tentativa 0 = primeira repetição. Pura (aleatorio injetável p/ teste);
 * usada pelo retry HTTP e pela reconexão do stream do chat (lib.js).
 */
export function esperaBackoff(tentativa, { baseMs = 600, tetoMs = 8000, jitterMs = 250, aleatorio = Math.random } = {}) {
  const expoente = Math.max(0, Math.floor(tentativa) || 0);
  const base = Math.min(baseMs * 2 ** expoente, tetoMs);
  return base + aleatorio() * jitterMs;
}

/** Erro de cancelamento com nome estável (AbortError, como o fetch). */
export function erroCancelamento(motivo = "execução cancelada") {
  const e = new Error(motivo);
  e.name = "AbortError";
  return e;
}

/** true se o erro é cancelamento de quem chamou (não falha/timeout). */
export function ehCancelamento(erro, sinal) {
  if (sinal?.aborted) return true;
  return erro?.name === "AbortError";
}

/** Checkpoint entre etapas: lança AbortError se já cancelou. */
export function lancarSeCancelado(sinal) {
  if (sinal?.aborted) throw sinal.reason instanceof Error ? sinal.reason : erroCancelamento();
}

/** Combina sinais (cancelamento + timeout) com fallback sem AbortSignal.any. */
export function combinarSinais(...sinais) {
  const validos = sinais.filter(Boolean);
  if (!validos.length) return new AbortController().signal;
  if (validos.length === 1) return validos[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(validos);
  const ctl = new AbortController();
  for (const sinal of validos) {
    if (sinal.aborted) { ctl.abort(sinal.reason); break; }
    sinal.addEventListener("abort", () => ctl.abort(sinal.reason), { once: true });
  }
  return ctl.signal;
}

/** Sinal da operação: cancelamento de quem chamou OU timeout próprio. */
export function sinalComTimeout(sinal, timeoutMs) {
  return combinarSinais(sinal, AbortSignal.timeout(Math.max(timeoutMs, 1)));
}

/** Espera que acorda na hora se cancelar (retry/backoff não segura o cancelamento). */
export function dormirCancelavel(ms, sinal, dormir = dormirPadrao) {
  lancarSeCancelado(sinal);
  if (!sinal) return dormir(ms);
  return new Promise((resolve, reject) => {
    const aoAbortar = () => reject(sinal.reason instanceof Error ? sinal.reason : erroCancelamento());
    sinal.addEventListener("abort", aoAbortar, { once: true });
    Promise.resolve(dormir(ms)).then(
      () => { sinal.removeEventListener("abort", aoAbortar); resolve(); },
      (e) => { sinal.removeEventListener("abort", aoAbortar); reject(e); },
    );
  });
}

/** Liga um sinal externo a um AbortController próprio (fallback sem AbortSignal.any). */
function ligarSinal(ctl, sinalExterno) {
  if (!sinalExterno) return () => {};
  if (sinalExterno.aborted) {
    ctl.abort(sinalExterno.reason);
    return () => {};
  }
  const aoAbortar = () => ctl.abort(sinalExterno.reason);
  sinalExterno.addEventListener("abort", aoAbortar, { once: true });
  return () => sinalExterno.removeEventListener("abort", aoAbortar);
}

/**
 * fetch com timeout por tentativa e retry com backoff exponencial + jitter.
 *
 * Retry só acontece quando é seguro repetir:
 * - método idempotente (GET/HEAD/OPTIONS), ou
 * - `opcoes.retry === true` / `opcoes.retries > 0` explícito de quem chama
 *   (ex.: busca de mídia, que é POST mas não tem efeito colateral).
 * POST de escrita (auth, ferramenta do agente, chat) ganha timeout, sem retry,
 * para nunca duplicar uma ação que o servidor pode já ter executado.
 *
 * Erros: abort de quem chamou propaga como AbortError (sem retry);
 * timeout vira erro com name "TimeoutError".
 */
export async function fetchComTimeout(url, init = {}, opcoes = {}) {
  const {
    timeoutMs = 20000,
    backoffMs = 600,
    fetchImpl = globalThis.fetch,
    dormir = dormirPadrao,
    aleatorio = Math.random,
  } = opcoes;
  const metodo = String(init.method ?? "GET").toUpperCase();
  const retries = opcoes.retries ?? (opcoes.retry ? 2 : METODOS_IDEMPOTENTES.has(metodo) ? 2 : 0);
  const sinalExterno = init.signal ?? null;

  let ultimoErro = null;
  for (let tentativa = 0; tentativa <= retries; tentativa++) {
    if (sinalExterno?.aborted) throw sinalExterno.reason ?? new DOMException("Abortado", "AbortError");
    const ctl = new AbortController();
    const desligar = ligarSinal(ctl, sinalExterno);
    let estourou = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => { estourou = true; ctl.abort(erroTimeout(timeoutMs)); }, timeoutMs)
      : null;
    try {
      const res = await fetchImpl(url, { ...init, signal: ctl.signal });
      if (STATUS_RETRY.has(res.status) && tentativa < retries) {
        // libera a conexão antes de repetir; respeita Retry-After (teto de 5s)
        try { await res.body?.cancel(); } catch { /* corpo já fechado */ }
        const retryAfter = Number(res.headers?.get?.("retry-after"));
        const espera = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : esperaBackoff(tentativa, { baseMs: backoffMs, aleatorio });
        await dormirCancelavel(espera, sinalExterno, dormir);
        continue;
      }
      return res;
    } catch (erro) {
      if (sinalExterno?.aborted) throw erro; // cancelamento de quem chamou: não repete
      ultimoErro = estourou ? erroTimeout(timeoutMs) : erro;
      if (tentativa >= retries) throw ultimoErro;
      await dormirCancelavel(esperaBackoff(tentativa, { baseMs: backoffMs, aleatorio }), sinalExterno, dormir);
    } finally {
      if (timer) clearTimeout(timer);
      desligar();
    }
  }
  throw ultimoErro ?? new Error("Falha de conexão.");
}

/**
 * Lê o próximo chunk de um stream com timeout de ociosidade: se nada chegar
 * em `ociosidadeMs`, chama `aoExpirar` (abortar o fetch) e lança TimeoutError.
 * Usado no SSE do chat para não ficar pendurado numa conexão morta.
 */
export async function lerChunkComOciosidade(reader, ociosidadeMs, aoExpirar) {
  if (!ociosidadeMs || ociosidadeMs <= 0) return reader.read();
  let timer = null;
  const expirou = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { aoExpirar?.(); } catch { /* já abortado */ }
      try { reader.cancel(); } catch { /* já fechado */ }
      reject(erroTimeout(ociosidadeMs));
    }, ociosidadeMs);
  });
  try {
    return await Promise.race([reader.read(), expirou]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------- cache stale-while-revalidate (/tools, /models) ----------
// Mostra o que já tem (memória ou localStorage) na hora e revalida em segundo
// plano; a abertura da Home nunca espera o Render acordar.

const PREFIXO_CACHE = "skynet-cache:";
const cacheMemoria = new Map();
const revalidando = new Map();

function lerCache(chave) {
  if (cacheMemoria.has(chave)) return cacheMemoria.get(chave);
  try {
    const bruto = globalThis.localStorage?.getItem(PREFIXO_CACHE + chave);
    if (!bruto) return null;
    const entrada = JSON.parse(bruto);
    if (!entrada || typeof entrada.em !== "number" || !("valor" in entrada)) return null;
    cacheMemoria.set(chave, entrada);
    return entrada;
  } catch {
    return null;
  }
}

function gravarCache(chave, valor) {
  const entrada = { em: Date.now(), valor };
  cacheMemoria.set(chave, entrada);
  try {
    gravarLocal(PREFIXO_CACHE + chave, JSON.stringify(entrada));
  } catch { /* quota ou storage indisponível: fica só em memória */ }
  return entrada;
}

/** Só para testes e para forçar revalidação. */
export function limparCacheSWR() {
  cacheMemoria.clear();
  revalidando.clear();
}

/**
 * stale-while-revalidate:
 * - com cache vencido: devolve o cache já e revalida em segundo plano,
 *   chamando `aoAtualizar(fresco)` quando a resposta nova é válida;
 * - com cache fresco (dentro do ttl): devolve sem ir à rede;
 * - sem cache: espera a rede (e guarda o resultado válido).
 * Resposta inválida nunca sobrescreve um cache bom.
 */
export async function cacheSWR(chave, buscar, opcoes = {}) {
  const { ttlMs = 5 * 60 * 1000, aoAtualizar = null, validar = (v) => v != null && v.ok !== false } = opcoes;
  const entrada = lerCache(chave);

  const revalidar = () => {
    if (!revalidando.has(chave)) {
      const p = (async () => {
        try {
          const fresco = await buscar();
          if (validar(fresco)) {
            gravarCache(chave, fresco);
            return fresco;
          }
        } catch { /* mantém o cache antigo */ }
        return null;
      })().finally(() => revalidando.delete(chave));
      revalidando.set(chave, p);
    }
    return revalidando.get(chave);
  };

  if (entrada) {
    if (Date.now() - entrada.em >= ttlMs) {
      revalidar().then((fresco) => { if (fresco && aoAtualizar) aoAtualizar(fresco); });
    }
    return entrada.valor;
  }
  const fresco = await revalidar();
  if (fresco) return fresco;
  // sem cache e a rede falhou: devolve o que buscar() der na 2ª leitura não faz
  // sentido; quem chama trata o null como "indisponível".
  return null;
}

/**
 * URL da imagem gerada aceitando os dois formatos reais:
 * função `imagem` devolve { data_url } no topo; a ponte `agent` devolve
 * { resultado: { data_url } } (Render) — e há variantes com url/imagem.
 */
export function imagemDeResposta(d) {
  const candidatos = [
    d?.data_url,
    d?.resultado?.data_url,
    d?.url,
    d?.resultado?.url,
    d?.imagem,
    d?.resultado?.imagem,
    d?.image,
    d?.resultado?.image,
  ];
  for (const c of candidatos) {
    if (typeof c === "string" && c) return c;
  }
  return "";
}

export function estaOnline() {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

/**
 * Quais Edge Functions aceitam o header de correlação `x-execucao-id` no
 * CORS (preflight). Mandar o header para uma função que não o libera faz o
 * NAVEGADOR barrar a requisição inteira antes de ela sair — o fetch só
 * devolve TypeError genérico e a tela mostrava "Sem conexão com o
 * servidor" com o servidor no ar (foi o bug do cartão "Autorizar e
 * executar": api("permissoes…") nunca chegava ao backend).
 * Conferido ao vivo em 2027-01-01 (OPTIONS): chat/conversations/memorias
 * liberam; permissoes/imagem/models/agent/skills/status NÃO liberavam.
 * permissoes/imagem já foram corrigidas no código, mas só entram aqui
 * depois do deploy delas — até lá, não mandar é o que faz funcionar.
 */
const FUNCOES_COM_EXECUCAO_ID = new Set(["chat", "conversations", "memorias"]);

export function funcaoAceitaExecucaoId(path) {
  const nome = String(path ?? "").split(/[/?#]/)[0].trim().toLowerCase();
  return FUNCOES_COM_EXECUCAO_ID.has(nome);
}

/**
 * Erro honesto de uma chamada api(): distingue timeout, rede/bloqueio do
 * navegador e recusa HTTP com status — sem mascarar tudo como
 * "Sem conexão". O fetch do navegador não separa CORS de queda de rede
 * (ambos TypeError), então a mensagem diz exatamente isso.
 */
export function erroDeChamadaApi(path, { status = null, timeout = false, detalhe = "" } = {}) {
  const funcao = String(path ?? "").split(/[/?#]/)[0] || "servidor";
  if (timeout) {
    const msg = `O servidor demorou demais para responder (${funcao}). Tente de novo.`;
    return { ok: false, codigo: "timeout", error: msg, erro: msg };
  }
  if (status) {
    const msg = detalhe
      ? `${detalhe} (HTTP ${status})`
      : `O servidor recusou o pedido em ${funcao} (HTTP ${status}).`;
    return { ok: false, codigo: "http", status, error: msg, erro: msg };
  }
  const msg = `Não consegui falar com o servidor (${funcao}): sem rede ou o navegador bloqueou a chamada. Verifique a conexão e tente de novo.`;
  return { ok: false, codigo: "sem_conexao", error: msg, erro: msg };
}
