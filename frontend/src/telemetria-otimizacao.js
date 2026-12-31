// SKYNET · otimização automática da telemetria (utilitários reutilizáveis).
//
// Peças independentes, sem integração forçada — quem chama decide onde usar:
//   1. criarCacheSWR          cache em memória TTL + stale-while-revalidate,
//                              single-flight/dedup, teto LRU, estatísticas.
//   2. criarPollingAdaptativo  polling sem sobreposição, backoff exponencial
//                              com jitter, pausa em aba oculta, adaptação por
//                              latência/intervalo sugerido pela tarefa.
//   3. criarOrcamentoProbes    orçamento de probes: teto por janela deslizante,
//                              concorrência máxima e teto de bytes por janela.
//   4. decidirOtimizacao       decisão pura a partir de métricas REAIS medidas
//                              (campo ausente/null = não medido, nunca inventado).
//   5. criarOtimizadorTelemetria  fachada que junta 1–4 com um único cleanup.
//
// Honestidade: nenhuma peça fabrica número. Sem métrica, a decisão volta
// "sem-dados" com ações conservadoras rotuladas como política padrão, não
// como medição. Relógio, timers e aleatório são injetáveis para teste.

const numeroFinito = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const positivo = (v, padrao) => {
  const n = numeroFinito(v);
  return n !== null && n > 0 ? n : padrao;
};
const naoNegativo = (v, padrao) => {
  const n = numeroFinito(v);
  return n !== null && n >= 0 ? n : padrao;
};
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// ------------------------------------------------------------ 1. cache SWR

/**
 * Cache em memória com TTL + stale-while-revalidate e single-flight.
 *
 * obter(chave, buscador) resolve { valor, origem, idadeMs, revalidando, erro }:
 *   - idade < ttlMs              -> "cache-fresco", buscador NÃO é chamado;
 *   - ttlMs <= idade < ttl+swrMs -> "cache-stale" imediato + revalidação em
 *     segundo plano (revalidando: Promise<{ok, valor?, erro?}> que nunca
 *     rejeita; erro mantém o valor stale e entra nas estatísticas);
 *   - sem entrada ou idade >= ttl+swrMs (ou forcar) -> aguarda o buscador
 *     ("rede"); chamadas concorrentes da mesma chave compartilham UMA busca
 *     (dedup). Se a busca falhar e houver entrada stale e
 *     servirStaleEmErro (padrão true), devolve "cache-stale-erro" com o erro
 *     em vez de lançar; sem entrada, o erro é lançado.
 * Teto de entradas com despejo LRU (acesso renova a posição).
 */
export function criarCacheSWR(opcoes = {}) {
  const ttlPadrao = naoNegativo(opcoes.ttlMs, 30_000);
  const swrPadrao = naoNegativo(opcoes.swrMs, 60_000);
  const maxEntradas = Math.max(1, Math.floor(positivo(opcoes.maxEntradas, 100)));
  const servirStaleEmErro = opcoes.servirStaleEmErro !== false;
  const agora = typeof opcoes.agora === "function" ? opcoes.agora : () => Date.now();
  const aoErro = typeof opcoes.aoErro === "function" ? opcoes.aoErro : null;

  const entradas = new Map(); // chave -> { valor, gravadoEm } (ordem = LRU)
  const emVoo = new Map(); // chave -> { promessa, geracao }
  let geracao = 0;
  let descartado = false;
  const stats = {
    acertosFrescos: 0, acertosStale: 0, buscas: 0, dedups: 0,
    erros: 0, despejos: 0, ultimoErro: null,
  };

  const tocar = (chave, entrada) => { entradas.delete(chave); entradas.set(chave, entrada); };

  const gravar = (chave, valor) => {
    entradas.delete(chave);
    entradas.set(chave, { valor, gravadoEm: agora() });
    while (entradas.size > maxEntradas) {
      const maisAntiga = entradas.keys().next().value;
      entradas.delete(maisAntiga);
      stats.despejos += 1;
    }
  };

  // Uma busca por chave por vez; quem chega junto recebe a mesma promessa.
  function buscar(chave, buscador) {
    const existente = emVoo.get(chave);
    if (existente) { stats.dedups += 1; return existente.promessa; }
    stats.buscas += 1;
    const minhaGeracao = geracao;
    const promessa = (async () => {
      try {
        const valor = await buscador();
        // invalidar/limpar/descartar durante o voo impede ressuscitar a entrada
        if (!descartado && minhaGeracao === geracao) gravar(chave, valor);
        return { ok: true, valor, erro: null };
      } catch (erro) {
        stats.erros += 1;
        stats.ultimoErro = erro instanceof Error ? erro.message : String(erro);
        aoErro?.(erro, chave);
        return { ok: false, valor: undefined, erro };
      } finally {
        if (emVoo.get(chave)?.promessa === promessa) emVoo.delete(chave);
      }
    })();
    emVoo.set(chave, { promessa, geracao: minhaGeracao });
    return promessa;
  }

  async function obter(chave, buscador, opts = {}) {
    if (descartado) throw new Error("cache SWR já descartado");
    if (typeof chave !== "string" || !chave) throw new TypeError("chave deve ser string não vazia");
    if (typeof buscador !== "function") throw new TypeError("buscador deve ser função");
    const ttlMs = naoNegativo(opts.ttlMs, ttlPadrao);
    const swrMs = naoNegativo(opts.swrMs, swrPadrao);
    const entrada = entradas.get(chave);
    const idadeMs = entrada ? Math.max(0, agora() - entrada.gravadoEm) : null;

    if (entrada && !opts.forcar && idadeMs < ttlMs) {
      tocar(chave, entrada);
      stats.acertosFrescos += 1;
      return { valor: entrada.valor, origem: "cache-fresco", idadeMs, revalidando: null, erro: null };
    }
    if (entrada && !opts.forcar && idadeMs < ttlMs + swrMs) {
      tocar(chave, entrada);
      stats.acertosStale += 1;
      return {
        valor: entrada.valor, origem: "cache-stale", idadeMs,
        revalidando: buscar(chave, buscador), erro: null,
      };
    }
    const resultado = await buscar(chave, buscador);
    if (resultado.ok) {
      return { valor: resultado.valor, origem: "rede", idadeMs: 0, revalidando: null, erro: null };
    }
    if (entrada && servirStaleEmErro) {
      tocar(chave, entrada);
      stats.acertosStale += 1;
      return {
        valor: entrada.valor, origem: "cache-stale-erro",
        idadeMs: Math.max(0, agora() - entrada.gravadoEm),
        revalidando: null, erro: resultado.erro,
      };
    }
    throw resultado.erro;
  }

  return {
    obter,
    /** Aquece o cache sem lançar (erro fica nas estatísticas). */
    precarregar(chave, buscador, opts) {
      return obter(chave, buscador, opts).catch(() => null);
    },
    /** Grava valor já obtido por outro caminho (renova o TTL). */
    definir(chave, valor) {
      if (descartado) return;
      if (typeof chave !== "string" || !chave) throw new TypeError("chave deve ser string não vazia");
      gravar(chave, valor);
    },
    /** Leitura sem buscar: { valor, idadeMs, fresco } ou null. */
    espiar(chave, opts = {}) {
      const entrada = entradas.get(chave);
      if (!entrada) return null;
      const idadeMs = Math.max(0, agora() - entrada.gravadoEm);
      return { valor: entrada.valor, idadeMs, fresco: idadeMs < naoNegativo(opts.ttlMs, ttlPadrao) };
    },
    invalidar(chave) {
      geracao += 1;
      return entradas.delete(chave);
    },
    invalidarPrefixo(prefixo) {
      geracao += 1;
      let removidas = 0;
      for (const chave of [...entradas.keys()]) {
        if (chave.startsWith(prefixo)) { entradas.delete(chave); removidas += 1; }
      }
      return removidas;
    },
    limpar() { geracao += 1; entradas.clear(); },
    estatisticas() {
      return { ...stats, entradas: entradas.size, emVoo: emVoo.size, maxEntradas, descartado };
    },
    /** Cleanup: solta entradas e impede gravação de buscas em voo. */
    descartar() {
      descartado = true;
      geracao += 1;
      entradas.clear();
      emVoo.clear();
    },
  };
}

// ------------------------------------------------- 2. polling adaptativo

/**
 * Polling adaptativo sem sobreposição (próxima rodada só agenda depois que a
 * atual termina).
 *
 * tarefa({ signal, execucao }) pode devolver número ou
 * { intervaloSugeridoMs } para sugerir o próximo intervalo (limitado a
 * [intervaloMinMs, intervaloMaxMs]). Sucesso volta ao intervalo base (ou, com
 * adaptarLatencia, a max(base, duração da tarefa) — tarefa lenta espaça o
 * polling em vez de empilhar). Erro aplica backoff exponencial
 * base * fatorBackoff^falhasConsecutivas (teto intervaloMaxMs) com jitter
 * simétrico ±jitterFracao via `aleatorio` injetável.
 *
 * Com pausarOculto (padrão) e um `documento` com visibilityState, aba oculta
 * cancela o timer e não executa; ao voltar, executa já se ficou oculta por
 * >= intervalo atual, senão agenda o restante. parar()/descartar() cancela
 * timer, remove o listener e aborta a execução em curso (signal).
 */
export function criarPollingAdaptativo(opcoes = {}) {
  if (typeof opcoes.tarefa !== "function") throw new TypeError("tarefa deve ser função");
  const tarefa = opcoes.tarefa;
  const baseMs = positivo(opcoes.intervaloBaseMs, 15_000);
  const minMs = positivo(opcoes.intervaloMinMs, Math.min(1_000, baseMs));
  const maxMs = Math.max(minMs, positivo(opcoes.intervaloMaxMs, 300_000));
  const fatorBackoff = Math.max(1, positivo(opcoes.fatorBackoff, 2));
  const jitterFracao = clamp(naoNegativo(opcoes.jitterFracao, 0.2), 0, 1);
  const aleatorio = typeof opcoes.aleatorio === "function" ? opcoes.aleatorio : Math.random;
  const agendar = typeof opcoes.agendar === "function" ? opcoes.agendar : (fn, ms) => setTimeout(fn, ms);
  const cancelar = typeof opcoes.cancelar === "function" ? opcoes.cancelar : (id) => clearTimeout(id);
  const agora = typeof opcoes.agora === "function" ? opcoes.agora : () => Date.now();
  const documento = opcoes.documento !== undefined
    ? opcoes.documento
    : (typeof document !== "undefined" ? document : null);
  const pausarOculto = opcoes.pausarOculto !== false && !!documento;
  const adaptarLatencia = opcoes.adaptarLatencia !== false;
  const aoResultado = typeof opcoes.aoResultado === "function" ? opcoes.aoResultado : null;
  const aoErro = typeof opcoes.aoErro === "function" ? opcoes.aoErro : null;

  let rodando = false;
  let pausadoManual = false;
  let timer = null;
  let proximoDisparoEm = null;
  let proximoDelayMs = null;
  let emExecucao = null; // Promise da rodada atual (dedup de executarAgora)
  let controlador = null;
  let ocultoDesde = null;
  let restanteAoOcultarMs = null;
  let intervaloAtualMs = clamp(baseMs, minMs, maxMs);
  const stats = {
    execucoes: 0, sucessos: 0, falhas: 0, falhasConsecutivas: 0,
    ultimoInicioEm: null, ultimaDuracaoMs: null, ultimoErro: null,
  };

  const estaOculto = () => pausarOculto && documento.visibilityState === "hidden";
  const comJitter = (ms) => {
    if (!jitterFracao) return Math.round(ms);
    const fator = 1 - jitterFracao + 2 * jitterFracao * clamp(aleatorio(), 0, 1);
    return Math.round(clamp(ms * fator, minMs, maxMs));
  };

  function limparTimer() {
    if (timer !== null) { cancelar(timer); timer = null; }
    proximoDisparoEm = null;
    proximoDelayMs = null;
  }

  function agendarProxima(delayMs) {
    limparTimer();
    if (!rodando || pausadoManual || estaOculto()) return;
    proximoDelayMs = delayMs;
    proximoDisparoEm = agora() + delayMs;
    timer = agendar(() => { timer = null; void executar(); }, delayMs);
  }

  function delayAposSucesso(resultado, duracaoMs) {
    const sugerido = numeroFinito(resultado)
      ?? numeroFinito(resultado?.intervaloSugeridoMs);
    if (sugerido !== null) return clamp(Math.round(sugerido), minMs, maxMs);
    const alvo = adaptarLatencia ? Math.max(baseMs, duracaoMs) : baseMs;
    return clamp(Math.round(alvo), minMs, maxMs);
  }

  function delayAposErro() {
    const bruto = baseMs * fatorBackoff ** stats.falhasConsecutivas;
    return comJitter(clamp(bruto, minMs, maxMs));
  }

  function executar() { // não-async: dedup devolve a MESMA promessa
    if (emExecucao) return emExecucao;
    limparTimer();
    controlador = new AbortController();
    const inicio = agora();
    stats.execucoes += 1;
    stats.ultimoInicioEm = inicio;
    emExecucao = (async () => {
      try {
        const resultado = await tarefa({ signal: controlador.signal, execucao: stats.execucoes });
        const duracaoMs = Math.max(0, agora() - inicio);
        stats.sucessos += 1;
        stats.falhasConsecutivas = 0;
        stats.ultimaDuracaoMs = duracaoMs;
        intervaloAtualMs = delayAposSucesso(resultado, duracaoMs);
        aoResultado?.(resultado, { duracaoMs, proximoDelayMs: intervaloAtualMs });
        return { ok: true, resultado, duracaoMs };
      } catch (erro) {
        const duracaoMs = Math.max(0, agora() - inicio);
        stats.falhas += 1;
        stats.falhasConsecutivas += 1;
        stats.ultimaDuracaoMs = duracaoMs;
        stats.ultimoErro = erro instanceof Error ? erro.message : String(erro);
        intervaloAtualMs = delayAposErro();
        aoErro?.(erro, { duracaoMs, proximoDelayMs: intervaloAtualMs, falhasConsecutivas: stats.falhasConsecutivas });
        return { ok: false, erro, duracaoMs };
      } finally {
        emExecucao = null;
        controlador = null;
        if (rodando && !pausadoManual) agendarProxima(intervaloAtualMs);
      }
    })();
    return emExecucao;
  }

  const aoMudarVisibilidade = () => {
    if (!rodando || pausadoManual) return;
    if (estaOculto()) {
      ocultoDesde = agora();
      restanteAoOcultarMs = proximoDisparoEm !== null
        ? Math.max(0, proximoDisparoEm - agora())
        : null;
      limparTimer();
      return;
    }
    const tempoOculto = ocultoDesde !== null ? agora() - ocultoDesde : 0;
    ocultoDesde = null;
    if (emExecucao) return; // o finally agenda a próxima
    if (tempoOculto >= intervaloAtualMs || restanteAoOcultarMs === null) {
      restanteAoOcultarMs = null;
      void executar();
    } else {
      const restante = restanteAoOcultarMs;
      restanteAoOcultarMs = null;
      agendarProxima(restante);
    }
  };

  function iniciar() {
    if (rodando) return api;
    rodando = true;
    pausadoManual = false;
    if (pausarOculto) documento.addEventListener?.("visibilitychange", aoMudarVisibilidade);
    if (estaOculto()) { ocultoDesde = agora(); return api; }
    if (opcoes.iniciarImediatamente === false) agendarProxima(intervaloAtualMs);
    else void executar();
    return api;
  }

  function parar() {
    rodando = false;
    pausadoManual = false;
    limparTimer();
    ocultoDesde = null;
    restanteAoOcultarMs = null;
    if (pausarOculto) documento.removeEventListener?.("visibilitychange", aoMudarVisibilidade);
    controlador?.abort();
    return api;
  }

  const api = {
    iniciar,
    parar,
    descartar: parar,
    pausar() { pausadoManual = true; limparTimer(); return api; },
    retomar() {
      if (!rodando) return iniciar();
      pausadoManual = false;
      if (!emExecucao && !estaOculto()) agendarProxima(intervaloAtualMs);
      return api;
    },
    /** Roda já (mesmo oculta: pedido explícito); dedup se já estiver rodando. */
    executarAgora() {
      if (!rodando) rodando = true;
      return executar();
    },
    estado() {
      return {
        rodando, pausado: pausadoManual, oculto: estaOculto(),
        executando: emExecucao !== null,
        intervaloAtualMs, proximoDelayMs,
        proximoEmMs: proximoDisparoEm !== null ? Math.max(0, proximoDisparoEm - agora()) : null,
        ...stats,
      };
    },
  };
  return api;
}

// ------------------------------------------------- 3. orçamento de probes

export class ErroOrcamentoProbes extends Error {
  constructor(motivo, estado) {
    super(`orçamento de probes esgotado: ${motivo}`);
    this.name = "ErroOrcamentoProbes";
    this.motivo = motivo; // "janela" | "concorrencia" | "bytes" | "descartado"
    this.estado = estado;
  }
}

/**
 * Orçamento de probes: no máximo `maxPorJanela` custos numa janela deslizante
 * de `janelaMs`, no máximo `maxConcorrentes` em execução ao mesmo tempo e,
 * se `maxBytesPorJanela` for dado, teto de bytes reservados na janela.
 * Reservar consome da janela na hora (probe que falhou também custou rede);
 * o slot de concorrência é devolvido com liberar() (idempotente).
 */
export function criarOrcamentoProbes(opcoes = {}) {
  const maxPorJanela = Math.max(1, Math.floor(positivo(opcoes.maxPorJanela, 60)));
  const janelaMs = positivo(opcoes.janelaMs, 60_000);
  const maxConcorrentes = Math.max(1, Math.floor(positivo(opcoes.maxConcorrentes, 2)));
  const maxBytesPorJanela = numeroFinito(opcoes.maxBytesPorJanela) !== null && opcoes.maxBytesPorJanela > 0
    ? opcoes.maxBytesPorJanela : null;
  const agora = typeof opcoes.agora === "function" ? opcoes.agora : () => Date.now();

  let reservas = []; // { em, custo, bytes } dentro da janela
  let emExecucao = 0;
  let descartado = false;
  const stats = { permitidas: 0, negadas: 0, negadasPorMotivo: {} };

  function podar() {
    const corte = agora() - janelaMs;
    reservas = reservas.filter((r) => r.em > corte);
  }
  const usados = () => reservas.reduce((s, r) => s + r.custo, 0);
  const bytesUsados = () => reservas.reduce((s, r) => s + r.bytes, 0);

  function estado() {
    podar();
    const maisAntiga = reservas[0];
    return {
      usadosNaJanela: usados(),
      restantesNaJanela: Math.max(0, maxPorJanela - usados()),
      maxPorJanela, janelaMs,
      emExecucao, maxConcorrentes,
      bytesNaJanela: bytesUsados(), maxBytesPorJanela,
      proximaLiberacaoEmMs: maisAntiga
        ? Math.max(0, maisAntiga.em + janelaMs - agora()) : null,
      descartado, ...stats,
    };
  }

  function motivoNegacao(custo, bytes) {
    if (descartado) return "descartado";
    podar();
    if (emExecucao >= maxConcorrentes) return "concorrencia";
    if (usados() + custo > maxPorJanela) return "janela";
    if (maxBytesPorJanela !== null && bytesUsados() + bytes > maxBytesPorJanela) return "bytes";
    return null;
  }

  function tentarReservar({ custo = 1, bytes = 0 } = {}) {
    const custoReal = Math.max(1, Math.floor(positivo(custo, 1)));
    const bytesReais = Math.max(0, Math.floor(naoNegativo(bytes, 0)));
    const motivo = motivoNegacao(custoReal, bytesReais);
    if (motivo) {
      stats.negadas += 1;
      stats.negadasPorMotivo[motivo] = (stats.negadasPorMotivo[motivo] ?? 0) + 1;
      return { permitido: false, motivo, liberar: () => {}, estado: estado() };
    }
    reservas.push({ em: agora(), custo: custoReal, bytes: bytesReais });
    emExecucao += 1;
    stats.permitidas += 1;
    let liberado = false;
    return {
      permitido: true, motivo: null, estado: estado(),
      liberar() { if (!liberado) { liberado = true; emExecucao = Math.max(0, emExecucao - 1); } },
    };
  }

  return {
    tentarReservar,
    /** Espia sem consumir: true se uma reserva igual passaria agora. */
    podeExecutar({ custo = 1, bytes = 0 } = {}) {
      return motivoNegacao(
        Math.max(1, Math.floor(positivo(custo, 1))),
        Math.max(0, Math.floor(naoNegativo(bytes, 0))),
      ) === null;
    },
    /** Executa fn dentro do orçamento; lança ErroOrcamentoProbes se negado. */
    async executar(fn, opts = {}) {
      const reserva = tentarReservar(opts);
      if (!reserva.permitido) throw new ErroOrcamentoProbes(reserva.motivo, reserva.estado);
      try { return await fn(); } finally { reserva.liberar(); }
    },
    estado,
    reiniciar() { reservas = []; stats.permitidas = 0; stats.negadas = 0; stats.negadasPorMotivo = {}; },
    descartar() { descartado = true; reservas = []; },
  };
}

// ------------------------------------------- 4. decisão de otimização

export const LIMIARES_PADRAO_OTIMIZACAO = Object.freeze({
  pingP95Ms: { alerta: 300, critico: 800 },
  jitterMs: { alerta: 50, critico: 150 },
  perdaPct: { alerta: 2, critico: 10 },
  downloadMbps: { alerta: 1.5, critico: 0.4 }, // abaixo = pior
  fps: { alerta: 30, critico: 15 }, // abaixo = pior
  longTasksPorMin: { alerta: 10, critico: 30 },
  memoriaUsoPct: { alerta: 85, critico: 95 },
  lcpMs: { alerta: 2500, critico: 4000 },
  inpMs: { alerta: 200, critico: 500 },
  cls: { alerta: 0.1, critico: 0.25 },
});

const ACOES_POR_NIVEL = Object.freeze({
  normal: Object.freeze({
    pollingIntervaloMs: 15_000, probesAtivos: true, qualidadeMidia: "alta",
    animacoesReduzidas: false, prefetchAtivo: true, cacheTtlMs: 30_000,
  }),
  reduzido: Object.freeze({
    pollingIntervaloMs: 30_000, probesAtivos: true, qualidadeMidia: "media",
    animacoesReduzidas: false, prefetchAtivo: false, cacheTtlMs: 60_000,
  }),
  minimo: Object.freeze({
    pollingIntervaloMs: 120_000, probesAtivos: false, qualidadeMidia: "baixa",
    animacoesReduzidas: true, prefetchAtivo: false, cacheTtlMs: 300_000,
  }),
  // Sem medição: política conservadora padrão, rotulada como tal.
  "sem-dados": Object.freeze({
    pollingIntervaloMs: 30_000, probesAtivos: true, qualidadeMidia: "media",
    animacoesReduzidas: false, prefetchAtivo: false, cacheTtlMs: 60_000,
  }),
});

const ROTULOS = {
  pingP95Ms: ["ping p95", "ms"], jitterMs: ["jitter", "ms"],
  perdaPct: ["perda estimada", "%"], downloadMbps: ["download", "Mbps"],
  fps: ["FPS", ""], longTasksPorMin: ["long tasks/min", ""],
  memoriaUsoPct: ["memória", "%"], lcpMs: ["LCP", "ms"],
  inpMs: ["INP", "ms"], cls: ["CLS", ""],
};
const ABAIXO_E_PIOR = new Set(["downloadMbps", "fps"]);

/**
 * Decisão pura de otimização a partir de métricas reais já medidas.
 * metricas: { pingP95Ms, jitterMs, perdaPct, downloadMbps, fps,
 *   longTasksPorMin, memoriaUsoPct, lcpMs, inpMs, cls, saveData,
 *   tipoConexao: "slow-2g"|"2g"|"3g"|"4g", online } — campo ausente/null/
 *   não-finito entra em naoMedidos e NÃO pontua (nada é inventado).
 * Retorna { nivel, baseadoEmDados, confianca, pontuacao, acoes, motivos,
 *   naoMedidos } com motivos citando os valores medidos que pesaram.
 */
export function decidirOtimizacao(metricas = {}, limiares = LIMIARES_PADRAO_OTIMIZACAO) {
  const motivos = [];
  const naoMedidos = [];
  let pontuacao = 0;
  let criticos = 0;
  let medidos = 0;

  for (const campo of Object.keys(LIMIARES_PADRAO_OTIMIZACAO)) {
    const valor = numeroFinito(metricas?.[campo]);
    if (valor === null) { naoMedidos.push(campo); continue; }
    medidos += 1;
    const lim = { ...LIMIARES_PADRAO_OTIMIZACAO[campo], ...(limiares?.[campo] ?? {}) };
    const [rotulo, unidade] = ROTULOS[campo];
    const texto = `${rotulo} ${Number(valor.toFixed(2))}${unidade}`;
    const abaixo = ABAIXO_E_PIOR.has(campo);
    const nivelCampo = abaixo
      ? (valor < lim.critico ? 2 : valor < lim.alerta ? 1 : 0)
      : (valor > lim.critico ? 2 : valor > lim.alerta ? 1 : 0);
    if (nivelCampo === 2) { pontuacao += 3; criticos += 1; motivos.push(`${texto} (crítico)`); }
    else if (nivelCampo === 1) { pontuacao += 1; motivos.push(`${texto} (alerta)`); }
  }

  if (typeof metricas?.saveData === "boolean") {
    medidos += 1;
    if (metricas.saveData) { pontuacao += 2; motivos.push("economia de dados ativa (saveData)"); }
  } else naoMedidos.push("saveData");

  const tipo = metricas?.tipoConexao;
  if (typeof tipo === "string" && tipo) {
    medidos += 1;
    if (tipo === "slow-2g" || tipo === "2g") { pontuacao += 3; criticos += 1; motivos.push(`conexão ${tipo} (crítico)`); }
    else if (tipo === "3g") { pontuacao += 1; motivos.push("conexão 3g (alerta)"); }
  } else naoMedidos.push("tipoConexao");

  const offline = metricas?.online === false;
  if (typeof metricas?.online === "boolean") {
    medidos += 1;
    if (offline) motivos.push("offline");
  } else naoMedidos.push("online");

  let nivel;
  if (medidos === 0) {
    nivel = "sem-dados";
    motivos.push("nenhuma métrica medida: ações conservadoras padrão, sem base em dados");
  } else if (offline || pontuacao >= 6 || criticos >= 2) nivel = "minimo";
  else if (pontuacao >= 2) nivel = "reduzido";
  else nivel = "normal";
  if (nivel === "normal" && !motivos.length) motivos.push("métricas medidas dentro dos limiares");

  const acoes = { ...ACOES_POR_NIVEL[nivel] };
  // FPS/long tasks críticos pedem menos animação mesmo fora do nível mínimo.
  const fps = numeroFinito(metricas?.fps);
  const longTasks = numeroFinito(metricas?.longTasksPorMin);
  if ((fps !== null && fps < LIMIARES_PADRAO_OTIMIZACAO.fps.critico)
    || (longTasks !== null && longTasks > LIMIARES_PADRAO_OTIMIZACAO.longTasksPorMin.critico)) {
    acoes.animacoesReduzidas = true;
  }

  return {
    nivel,
    baseadoEmDados: medidos > 0,
    confianca: medidos >= 5 ? "alta" : medidos >= 2 ? "media" : medidos === 1 ? "baixa" : "nenhuma",
    pontuacao, criticos, medidos,
    acoes, motivos, naoMedidos,
  };
}

// ------------------------------------------------- 5. fachada com cleanup

/**
 * Junta cache + orçamento + polling + decisão num objeto só, com descartar()
 * único (para timer/listener, limpa cache e fecha o orçamento).
 * opcoes: { cache, orcamento, polling } repassadas às fábricas acima;
 * polling.tarefa pode ser dada aqui ou depois em iniciarPolling(tarefa).
 */
export function criarOtimizadorTelemetria(opcoes = {}) {
  const cache = criarCacheSWR(opcoes.cache);
  const orcamento = criarOrcamentoProbes(opcoes.orcamento);
  let polling = null;
  let descartado = false;

  const api = {
    cache,
    orcamento,
    get polling() { return polling; },
    /** Cache SWR cuja busca real passa pelo orçamento de probes. */
    obterComCache(chave, buscador, { custo = 1, bytes = 0, ...optsCache } = {}) {
      return cache.obter(chave, () => orcamento.executar(buscador, { custo, bytes }), optsCache);
    },
    /** Probe avulso dentro do orçamento (lança ErroOrcamentoProbes). */
    executarProbe(fn, opts) { return orcamento.executar(fn, opts); },
    iniciarPolling(tarefa, optsPolling = {}) {
      polling?.descartar();
      polling = criarPollingAdaptativo({ ...(opcoes.polling ?? {}), ...optsPolling, tarefa });
      polling.iniciar();
      return polling;
    },
    decidir(metricas, limiares) { return decidirOtimizacao(metricas, limiares); },
    estado() {
      return {
        descartado,
        cache: cache.estatisticas(),
        orcamento: orcamento.estado(),
        polling: polling ? polling.estado() : null,
      };
    },
    descartar() {
      descartado = true;
      polling?.descartar();
      polling = null;
      cache.descartar();
      orcamento.descartar();
    },
  };
  return api;
}
