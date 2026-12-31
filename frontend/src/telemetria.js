// Telemetria real do cliente (sem libs): Web Vitals via PerformanceObserver,
// FPS amostrado via rAF, memória (quando o navegador expõe), long tasks,
// recursos lentos, Network Information, online/offline e probes HTTP reais
// de ping/download/upload.
//
// Honestidade: o que o navegador não expõe ou o que não foi medido volta
// como null + mensagem "Não medido ..." — nunca um número inventado.
// Histórico local guarda só métricas numéricas agregadas (sem dados
// pessoais, sem URLs com query, sem conteúdo), com teto e expiração.

import { gravarLocal } from "./consentimento.js";

export const NAO_MEDIDO = "Não medido";
export const CHAVE_HISTORICO = "skynet-telemetria-v1";

const HISTORICO_MAX_PADRAO = 100;
const HISTORICO_IDADE_PADRAO_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias
const UPLOAD_TETO_BYTES = 1024 * 1024; // 1 MB
const DOWNLOAD_TETO_BYTES = 5 * 1024 * 1024; // 5 MB

const numeroFinito = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const amostrasValidas = (amostras) =>
  (Array.isArray(amostras) ? amostras : []).filter((v) => numeroFinito(v) !== null);

/** Percentil com interpolação linear. p em 0..100. Sem amostras -> null. */
export function percentil(amostras, p) {
  const valores = amostrasValidas(amostras).slice().sort((a, b) => a - b);
  if (!valores.length) return null;
  const fracao = Math.min(100, Math.max(0, Number(p) || 0)) / 100;
  const posicao = fracao * (valores.length - 1);
  const base = Math.floor(posicao);
  const resto = posicao - base;
  const proximo = valores[Math.min(base + 1, valores.length - 1)];
  return valores[base] + resto * (proximo - valores[base]);
}

/** Jitter: variação média absoluta entre amostras consecutivas (na ordem). */
export function calcularJitter(amostras) {
  const valores = amostrasValidas(amostras);
  if (valores.length < 2) return null;
  let soma = 0;
  for (let i = 1; i < valores.length; i++) soma += Math.abs(valores[i] - valores[i - 1]);
  return soma / (valores.length - 1);
}

/**
 * Perda estimada a partir de probes HTTP (falhas de rede + timeouts).
 * NÃO é perda de pacotes ICMP: é a fração de probes que não obtiveram
 * resposta. Sem tentativas -> null (não medido).
 */
export function estimarPerda({ tentativas = 0, falhas = 0, timeouts = 0 } = {}) {
  const total = Math.max(0, Math.floor(Number(tentativas) || 0));
  if (!total) return null;
  const perdidas = Math.min(total, Math.max(0, Math.floor(Number(falhas) || 0)) + Math.max(0, Math.floor(Number(timeouts) || 0)));
  return (perdidas / total) * 100;
}

/** Resumo estatístico de amostras. Vazio -> medido:false e campos null. */
export function resumirAmostras(amostras) {
  const valores = amostrasValidas(amostras);
  if (!valores.length) {
    return {
      medido: false, n: 0, min: null, max: null, media: null, mediana: null,
      p50: null, p75: null, p90: null, p95: null, p99: null,
      desvioPadrao: null, jitterMs: null, mensagem: `${NAO_MEDIDO}: nenhuma amostra coletada.`,
    };
  }
  const media = valores.reduce((s, v) => s + v, 0) / valores.length;
  const variancia = valores.reduce((s, v) => s + (v - media) ** 2, 0) / valores.length;
  const p50 = percentil(valores, 50);
  return {
    medido: true,
    n: valores.length,
    min: Math.min(...valores),
    max: Math.max(...valores),
    media,
    mediana: p50,
    p50,
    p75: percentil(valores, 75),
    p90: percentil(valores, 90),
    p95: percentil(valores, 95),
    p99: percentil(valores, 99),
    desvioPadrao: Math.sqrt(variancia),
    jitterMs: calcularJitter(valores),
    mensagem: null,
  };
}

// ---------------------------------------------------------------- probes HTTP

function comCacheBust(url, agoraMs) {
  const separador = url.includes("?") ? "&" : "?";
  return `${url}${separador}_telemetria=${Math.round(agoraMs)}`;
}

function comAcaoPing(url) {
  if (/[?&]acao=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}acao=ping`;
}

const dormirPadrao = (ms) => new Promise((r) => setTimeout(r, ms));
const agoraPadrao = () =>
  (typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now());

/** fetch com timeout próprio; classifica timeout vs erro de rede vs abort. */
async function fetchProbe(url, init, { fetchImpl, timeoutMs, signal }) {
  const ctl = new AbortController();
  let estourou = false;
  const aoAbortar = () => ctl.abort(signal?.reason);
  if (signal?.aborted) ctl.abort(signal.reason);
  else signal?.addEventListener?.("abort", aoAbortar, { once: true });
  const timer = timeoutMs > 0
    ? setTimeout(() => { estourou = true; ctl.abort(); }, timeoutMs)
    : null;
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal });
    return { res, erro: null, timeout: false };
  } catch (erro) {
    return { res: null, erro, timeout: estourou };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener?.("abort", aoAbortar);
  }
}

const naoMedidoProbe = (motivo) => ({
  medido: false, mensagem: `${NAO_MEDIDO}: ${motivo}`,
});

/**
 * Ping HTTP real contra um ou mais alvos (sequencial, para não distorcer).
 * alvos: "https://..." | [{ nome, url }] | ["https://...", ...]
 * Resposta HTTP (mesmo erro 4xx/5xx) conta como alcançável e entra na
 * latência; falha de rede/timeout conta na perda estimada.
 */
export async function medirPing(alvos, opcoes = {}) {
  const {
    tentativas = 5, timeoutMs = 5000, intervaloMs = 200,
    fetchImpl = globalThis.fetch, agora = agoraPadrao,
    dormir = dormirPadrao, signal = null, modo = undefined, headers = undefined,
  } = opcoes;
  const lista = (Array.isArray(alvos) ? alvos : [alvos])
    .map((a) => (typeof a === "string" ? { nome: a, url: a } : a))
    .filter((a) => a && typeof a.url === "string" && a.url);
  if (!lista.length) return { ...naoMedidoProbe("nenhum alvo informado."), alvos: [] };
  if (typeof fetchImpl !== "function") {
    return { ...naoMedidoProbe("fetch indisponível neste ambiente."), alvos: [] };
  }
  const totalTentativas = Math.max(1, Math.min(20, Math.floor(tentativas) || 1));
  const resultados = [];
  for (const alvo of lista) {
    const amostrasMs = [];
    let falhas = 0;
    let timeouts = 0;
    let errosHttp = 0;
    let statusHttp = null;
    const tiposErro = [];
    for (let i = 0; i < totalTentativas; i++) {
      if (signal?.aborted) break;
      if (i > 0 && intervaloMs > 0) await dormir(intervaloMs);
      const inicio = agora();
      const { res, erro, timeout } = await fetchProbe(
        comCacheBust(alvo.url, Date.now()),
        { method: "GET", cache: "no-store", ...(headers ? { headers } : {}), ...(modo ? { mode: modo } : {}) },
        { fetchImpl, timeoutMs, signal },
      );
      if (res) {
        amostrasMs.push(Math.max(0, agora() - inicio));
        statusHttp = typeof res.status === "number" && res.status > 0 ? res.status : null;
        if (statusHttp !== null && statusHttp >= 400) errosHttp += 1;
        try { await res.body?.cancel?.(); } catch { /* corpo já fechado */ }
      } else if (timeout) {
        timeouts += 1;
        tiposErro.push("timeout");
      } else {
        falhas += 1;
        tiposErro.push(erro?.name || "erro-rede");
      }
    }
    const feitas = amostrasMs.length + falhas + timeouts;
    resultados.push({
      nome: alvo.nome || alvo.url,
      url: alvo.url,
      medido: feitas > 0,
      tentativas: feitas,
      sucessos: amostrasMs.length,
      falhas,
      timeouts,
      errosHttp,
      statusHttp,
      amostrasMs,
      resumo: resumirAmostras(amostrasMs),
      jitterMs: calcularJitter(amostrasMs),
      perdaPercentual: estimarPerda({ tentativas: feitas, falhas, timeouts }),
      tiposErro,
      mensagem: amostrasMs.length
        ? null
        : `${NAO_MEDIDO}: nenhuma resposta do alvo (${feitas} tentativa(s), ${timeouts} timeout(s)).`,
    });
  }
  const primeiro = resultados[0];
  return {
    medido: resultados.some((r) => r.medido),
    alvos: resultados,
    // Atalhos do primeiro alvo p/ o painel não precisar escavar:
    resumo: primeiro?.resumo ?? resumirAmostras([]),
    jitterMs: primeiro?.jitterMs ?? null,
    perdaPercentual: primeiro?.perdaPercentual ?? null,
    statusHttp: primeiro?.statusHttp ?? null,
    mensagem: resultados.some((r) => r.sucessos > 0)
      ? null
      : `${NAO_MEDIDO}: nenhum alvo respondeu.`,
  };
}

/**
 * Download real de um recurso (com cache-bust), contando os bytes lidos.
 * Para no teto de bytes para não gastar dados do usuário sem necessidade.
 */
export async function medirDownload(url, opcoes = {}) {
  const {
    timeoutMs = 30000, maxBytes = DOWNLOAD_TETO_BYTES,
    fetchImpl = globalThis.fetch, agora = agoraPadrao, signal = null, headers = undefined,
  } = opcoes;
  if (!url || typeof url !== "string") return naoMedidoProbe("nenhuma URL de recurso informada.");
  if (typeof fetchImpl !== "function") return naoMedidoProbe("fetch indisponível neste ambiente.");
  const teto = Math.max(1024, Math.min(DOWNLOAD_TETO_BYTES, Math.floor(maxBytes) || DOWNLOAD_TETO_BYTES));
  const inicio = agora();
  const { res, erro, timeout } = await fetchProbe(
    comCacheBust(url, Date.now()),
    { method: "GET", cache: "no-store", ...(headers ? { headers } : {}) },
    { fetchImpl, timeoutMs, signal },
  );
  if (!res) {
    return {
      ...naoMedidoProbe(timeout ? "tempo esgotado esperando o recurso." : "falha de rede ao buscar o recurso."),
      url, timeout, erro: erro?.name || null, statusHttp: null, bytes: 0,
    };
  }
  const primeiroByteMs = Math.max(0, agora() - inicio);
  const statusHttp = typeof res.status === "number" && res.status > 0 ? res.status : null;
  if (statusHttp !== null && statusHttp >= 400) {
    try { await res.body?.cancel?.(); } catch { /* idem */ }
    return {
      ...naoMedidoProbe(`o recurso respondeu HTTP ${statusHttp}.`),
      url, statusHttp, bytes: 0, primeiroByteMs,
    };
  }
  let bytes = 0;
  let truncado = false;
  try {
    const leitor = res.body?.getReader?.();
    if (leitor) {
      for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        bytes += value?.byteLength ?? value?.length ?? 0;
        if (bytes >= teto) {
          truncado = true;
          try { await leitor.cancel(); } catch { /* idem */ }
          break;
        }
      }
    } else if (typeof res.arrayBuffer === "function") {
      const buf = await res.arrayBuffer();
      bytes = buf.byteLength;
      if (bytes > teto) { bytes = teto; truncado = true; }
    }
  } catch (e) {
    return {
      ...naoMedidoProbe("a leitura do recurso foi interrompida."),
      url, statusHttp, bytes, primeiroByteMs, erro: e?.name || null,
    };
  }
  const duracaoMs = Math.max(0, agora() - inicio);
  if (!bytes || duracaoMs <= 0) {
    return {
      ...naoMedidoProbe("o recurso não trouxe bytes mensuráveis (resposta opaca ou vazia)."),
      url, statusHttp, bytes, duracaoMs, primeiroByteMs,
    };
  }
  const mbps = (bytes * 8) / (duracaoMs / 1000) / 1e6;
  return {
    medido: true,
    url,
    statusHttp,
    bytes,
    duracaoMs,
    primeiroByteMs,
    mbps,
    kbps: mbps * 1000,
    truncado,
    confianca: bytes < 10 * 1024 ? "baixa" : bytes < 100 * 1024 ? "media" : "alta",
    mensagem: bytes < 10 * 1024
      ? "Amostra pequena: a velocidade é só uma estimativa grosseira."
      : null,
  };
}

/** Payload pseudo-aleatório determinístico (não comprime bem em gzip). */
function gerarPayload(bytes) {
  const dados = new Uint8Array(bytes);
  let semente = 0x9e3779b9;
  for (let i = 0; i < bytes; i++) {
    semente ^= semente << 13; semente >>>= 0;
    semente ^= semente >> 17;
    semente ^= semente << 5; semente >>>= 0;
    dados[i] = semente & 0xff;
  }
  return dados;
}

/**
 * Upload real: POST para `<url>?acao=ping` com payload gerado (teto 1 MB).
 * Mede até a resposta chegar — inclui o processamento do servidor, então
 * é um piso da velocidade de subida, não a velocidade pura do enlace.
 */
export async function medirUpload(url, opcoes = {}) {
  const {
    bytes = 256 * 1024, timeoutMs = 30000,
    fetchImpl = globalThis.fetch, agora = agoraPadrao, signal = null, headers = undefined,
  } = opcoes;
  if (!url || typeof url !== "string") return naoMedidoProbe("nenhuma URL informada.");
  if (typeof fetchImpl !== "function") return naoMedidoProbe("fetch indisponível neste ambiente.");
  const tamanho = Math.max(1024, Math.min(UPLOAD_TETO_BYTES, Math.floor(bytes) || 256 * 1024));
  const destino = comAcaoPing(url);
  const inicio = agora();
  const { res, erro, timeout } = await fetchProbe(
    destino,
    {
      method: "POST",
      cache: "no-store",
      // text/plain evita preflight CORS; o corpo é binário gerado localmente.
      headers: { ...(headers ?? {}), "content-type": "text/plain" },
      body: gerarPayload(tamanho),
    },
    { fetchImpl, timeoutMs, signal },
  );
  const duracaoMs = Math.max(0, agora() - inicio);
  if (!res) {
    return {
      ...naoMedidoProbe(timeout ? "tempo esgotado enviando o payload." : "falha de rede no envio."),
      url: destino, bytes: tamanho, duracaoMs, timeout, erro: erro?.name || null, statusHttp: null,
    };
  }
  const statusHttp = typeof res.status === "number" && res.status > 0 ? res.status : null;
  try { await res.body?.cancel?.(); } catch { /* idem */ }
  if (statusHttp !== null && statusHttp >= 400) {
    return {
      ...naoMedidoProbe(`o servidor respondeu HTTP ${statusHttp} ao ping de upload.`),
      url: destino, bytes: tamanho, duracaoMs, statusHttp,
    };
  }
  if (duracaoMs <= 0) return { ...naoMedidoProbe("duração zero, sem como calcular."), url: destino, bytes: tamanho };
  const mbps = (tamanho * 8) / (duracaoMs / 1000) / 1e6;
  return {
    medido: true,
    url: destino,
    statusHttp,
    bytes: tamanho,
    duracaoMs,
    mbps,
    kbps: mbps * 1000,
    confianca: tamanho < 64 * 1024 ? "baixa" : "media",
    mensagem: "Inclui o tempo de processamento do servidor: é um piso da velocidade de subida.",
  };
}

// ---------------------------------------------------------------- diagnóstico

/**
 * Diagnóstico local honesto: só diferencia offline/cliente/servidor/rede
 * quando a evidência permite; sem evidência, "inconclusivo".
 * Entrada flexível (snapshot do coletor e/ou resultados dos probes).
 */
export function diagnosticarLocal(entrada = {}) {
  const evidencias = [];
  const recomendacoes = [];
  const online = entrada.online ?? entrada.rede?.online ?? null;
  const ping = entrada.ping ?? null;
  const pingResumo = ping?.resumo ?? entrada.latencia?.resumo ?? null;
  const perda = ping?.perdaPercentual ?? entrada.latencia?.perdaPercentual ?? null;
  const tentativas = ping?.alvos?.[0]?.tentativas ?? ping?.tentativas ?? entrada.latencia?.tentativas ?? 0;
  const sucessos = ping?.alvos?.[0]?.sucessos ?? ping?.sucessos ?? entrada.latencia?.sucessos ?? null;
  const statusHttp = ping?.statusHttp ?? entrada.statusHttp ?? entrada.servidorStatusHttp ?? null;
  const fps = numeroFinito(entrada.fps?.media ?? entrada.fps);
  const longTasks = entrada.longTasks?.quantidade ?? null;
  const inp = numeroFinito(entrada.vitals?.inpMs ?? entrada.inpMs);
  const downlink = numeroFinito(entrada.rede?.downlinkMbps ?? entrada.downlinkMbps);
  const tipoRede = entrada.rede?.effectiveType ?? null;
  const downloadMbps = numeroFinito(entrada.download?.mbps);
  const temEvidenciaRede = tentativas > 0 || pingResumo?.medido || downloadMbps !== null;
  // 0 long tasks sem observer suportado não é evidência de nada.
  const temEvidenciaCliente = fps !== null || (longTasks !== null && longTasks > 0) || inp !== null;

  const concluir = (estado, rotulo, confianca, mensagem) => ({
    estado, rotulo, confianca, evidencias, recomendacoes, mensagem,
  });

  if (online === false) {
    evidencias.push("O navegador reporta offline (navigator.onLine = false).");
    recomendacoes.push("Verifique Wi-Fi/dados móveis e tente de novo ao reconectar.");
    return concluir("offline", "Sem conexão (offline)", "alta",
      "O aparelho está offline; nada aqui depende do servidor agora.");
  }

  if (statusHttp !== null && statusHttp >= 500) {
    evidencias.push(`O servidor respondeu HTTP ${statusHttp} ao probe.`);
    if (perda !== null && perda > 0) evidencias.push(`Perda estimada nos probes: ${Math.round(perda)}%.`);
    recomendacoes.push("Aguardar e tentar de novo; se persistir, é problema do lado do servidor.");
    return concluir("servidor", "Servidor com erro", "alta",
      "O servidor respondeu, mas com erro: a rede até ele funciona.");
  }

  if (tentativas > 0 && sucessos === 0) {
    evidencias.push(`${tentativas} probe(s) sem nenhuma resposta.`);
    if (online === true) evidencias.push("O navegador diz estar online, mas nada respondeu.");
    recomendacoes.push("Testar outro site/app: se nada abre, é a rede local; se só este serviço falha, pode ser o servidor inacessível.");
    return concluir("inconclusivo", "Sem resposta (causa não isolada)", "baixa",
      "Não dá para diferenciar rede local, DNS ou servidor inacessível só com estes probes.");
  }

  const redeLenta =
    (pingResumo?.p95 !== null && pingResumo?.p95 !== undefined && pingResumo.p95 > 300) ||
    (perda !== null && perda >= 20) ||
    (downlink !== null && downlink > 0 && downlink < 1) ||
    tipoRede === "2g" || tipoRede === "slow-2g" ||
    (downloadMbps !== null && downloadMbps < 1);
  if (redeLenta && temEvidenciaRede) {
    if (pingResumo?.p95 > 300) evidencias.push(`Ping p95 de ${Math.round(pingResumo.p95)} ms.`);
    if (perda !== null && perda >= 20) evidencias.push(`Perda estimada de ${Math.round(perda)}% nos probes.`);
    if (downlink !== null && downlink < 1) evidencias.push(`Downlink estimado pelo navegador: ${downlink} Mbps.`);
    if (tipoRede === "2g" || tipoRede === "slow-2g") evidencias.push(`Tipo de rede reportado: ${tipoRede}.`);
    if (downloadMbps !== null && downloadMbps < 1) evidencias.push(`Download medido: ${downloadMbps.toFixed(2)} Mbps.`);
    recomendacoes.push("Aproximar-se do roteador ou trocar de rede tende a ajudar mais que recarregar.");
    return concluir("rede-lenta", "Rede lenta/instável", "media",
      "O servidor responde, mas a conexão está lenta ou perdendo probes.");
  }

  const clientePesado =
    (fps !== null && fps < 20) ||
    (inp !== null && inp > 500) ||
    (longTasks !== null && longTasks >= 10);
  if (clientePesado && temEvidenciaCliente) {
    if (fps !== null && fps < 20) evidencias.push(`FPS médio amostrado: ${Math.round(fps)}.`);
    if (inp !== null && inp > 500) evidencias.push(`INP aproximado de ${Math.round(inp)} ms.`);
    if (longTasks !== null && longTasks >= 10) evidencias.push(`${longTasks} long tasks (>50 ms) nesta sessão.`);
    if (temEvidenciaRede) evidencias.push("A rede respondeu dentro do esperado nos probes.");
    recomendacoes.push("Fechar abas/apps pesados ou recarregar a página pode aliviar o aparelho.");
    return concluir("cliente", "Aparelho/navegador sobrecarregado", temEvidenciaRede ? "media" : "baixa",
      "Os sinais apontam para o cliente (renderização/interação), não para a rede.");
  }

  if (temEvidenciaRede || temEvidenciaCliente) {
    if (pingResumo?.medido) evidencias.push(`Ping p50 de ${Math.round(pingResumo.p50)} ms em ${pingResumo.n} amostra(s).`);
    if (fps !== null) evidencias.push(`FPS médio amostrado: ${Math.round(fps)}.`);
    return concluir("ok", "Sem problema evidente", "media",
      "Nada fora do esperado nas medições disponíveis.");
  }

  return concluir("inconclusivo", "Sem medições ainda", "baixa",
    `${NAO_MEDIDO}: rode os probes ou aguarde a coleta para diagnosticar.`);
}

// ---------------------------------------------------------------- coletor

function sanitizarRecurso(nome) {
  // Só o caminho, sem query (query pode carregar token) e sem host.
  try {
    return new URL(nome).pathname;
  } catch {
    return String(nome || "").split("?")[0].slice(0, 120);
  }
}

export function criarColetorTelemetria(opcoes = {}) {
  const janela = opcoes.janela ?? globalThis;
  const navegador = opcoes.navegador ?? janela.navigator ?? globalThis.navigator ?? {};
  const perf = opcoes.performanceImpl ?? janela.performance ?? globalThis.performance ?? null;
  const ObserverImpl = opcoes.PerformanceObserverImpl ?? janela.PerformanceObserver ?? globalThis.PerformanceObserver ?? null;
  const raf = opcoes.raf ?? (typeof janela.requestAnimationFrame === "function"
    ? janela.requestAnimationFrame.bind(janela) : null);
  const cancelRaf = opcoes.cancelRaf ?? (typeof janela.cancelAnimationFrame === "function"
    ? janela.cancelAnimationFrame.bind(janela) : null);
  const onUpdate = typeof opcoes.onUpdate === "function" ? opcoes.onUpdate : null;
  const intervaloMs = opcoes.intervaloMs ?? 5000;
  const fpsJanelaMs = opcoes.fpsJanelaMs ?? 3000;
  const recursoLentoMs = opcoes.recursoLentoMs ?? 1000;

  const histCfg = opcoes.historico ?? {};
  const histHabilitado = histCfg.habilitado === true; // opt-in: painel passa consentimento analiticos
  const histChave = histCfg.chave ?? CHAVE_HISTORICO;
  const histMax = Math.max(1, histCfg.maxRegistros ?? HISTORICO_MAX_PADRAO);
  const histIdadeMs = histCfg.maxIdadeMs ?? HISTORICO_IDADE_PADRAO_MS;
  let storage = opcoes.storage ?? null;
  if (!storage && histHabilitado) {
    try { storage = janela.localStorage ?? null; } catch { storage = null; }
  }

  let iniciado = false;
  let observers = [];
  let timerIntervalo = null;
  let rafId = null;
  let fpsAmostrando = false;

  const vitals = { lcpMs: null, inpMs: null, cls: null, fcpMs: null, ttfbMs: null };
  const suporte = {
    performanceObserver: typeof ObserverImpl === "function",
    memoria: Boolean(perf?.memory),
    networkInformation: Boolean(navegador?.connection),
    longTask: false, layoutShift: false, lcp: false, evento: false, recurso: false,
  };
  // CLS por janela de sessão (regra web-vitals simplificada)
  let clsSessao = 0;
  let clsUltimoEm = 0;
  let clsInicioSessao = 0;

  const fpsEstado = { media: null, minimo: null, atual: null, quadros: 0, duracaoMs: null };
  const longTasks = { quantidade: 0, totalMs: 0, maiorMs: null, recentes: [] };
  const recursos = { quantidade: 0, lentos: [], maiorMs: null };
  const redeEstado = {
    quedas: 0, reconexoes: 0, ultimoEventoEm: null, offlineDesde: null, tempoOfflineMs: 0,
  };
  const latencias = []; // { ms, ok, rotulo, em }
  let historico = carregarHistorico();

  function podarHistorico(registros) {
    const limite = Date.now() - histIdadeMs;
    return registros
      .filter((r) => r && typeof r.t === "number" && r.t >= limite)
      .slice(-histMax);
  }
  function carregarHistorico() {
    if (!histHabilitado || !storage) return [];
    try {
      const bruto = storage.getItem(histChave);
      const parsed = bruto ? JSON.parse(bruto) : [];
      return podarHistorico(Array.isArray(parsed) ? parsed : []);
    } catch {
      return [];
    }
  }
  function salvarHistorico() {
    if (!histHabilitado || !storage) return;
    historico = podarHistorico(historico);
    try {
      gravarLocal(histChave, JSON.stringify(historico), storage); // enforcement: só com analíticos
    } catch { /* quota/modo privado: histórico é opcional */ }
  }
  function registrarNoHistorico() {
    if (!histHabilitado) return;
    const lat = resumirAmostras(latencias.filter((l) => l.ok).map((l) => l.ms));
    historico.push({
      t: Date.now(),
      lcpMs: vitals.lcpMs, inpMs: vitals.inpMs, cls: vitals.cls,
      fcpMs: vitals.fcpMs, ttfbMs: vitals.ttfbMs,
      fps: fpsEstado.media,
      pingP50Ms: lat.p50,
      perdaPercentual: estimarPerda({
        tentativas: latencias.length,
        falhas: latencias.filter((l) => !l.ok).length,
      }),
      downlinkMbps: numeroFinito(navegador?.connection?.downlink),
      online: typeof navegador?.onLine === "boolean" ? navegador.onLine : null,
    });
    salvarHistorico();
  }

  function lerMemoria() {
    const m = perf?.memory;
    if (!m || typeof m.usedJSHeapSize !== "number") return null;
    return {
      usadoBytes: m.usedJSHeapSize,
      totalBytes: numeroFinito(m.totalJSHeapSize),
      limiteBytes: numeroFinito(m.jsHeapSizeLimit),
      percentualDoLimite: m.jsHeapSizeLimit
        ? (m.usedJSHeapSize / m.jsHeapSizeLimit) * 100
        : null,
    };
  }
  function lerRede() {
    const c = navegador?.connection ?? null;
    return {
      online: typeof navegador?.onLine === "boolean" ? navegador.onLine : null,
      effectiveType: c?.effectiveType ?? null,
      downlinkMbps: numeroFinito(c?.downlink),
      rttMs: numeroFinito(c?.rtt),
      saveData: typeof c?.saveData === "boolean" ? c.saveData : null,
      tipo: c?.type ?? null,
      quedas: redeEstado.quedas,
      reconexoes: redeEstado.reconexoes,
      ultimoEventoEm: redeEstado.ultimoEventoEm,
      tempoOfflineMs: redeEstado.tempoOfflineMs +
        (redeEstado.offlineDesde ? Date.now() - redeEstado.offlineDesde : 0),
      mensagem: c ? null : `${NAO_MEDIDO}: Network Information API indisponível neste navegador.`,
    };
  }
  function lerNavegacaoEPaint() {
    try {
      const nav = perf?.getEntriesByType?.("navigation")?.[0];
      if (nav && typeof nav.responseStart === "number" && nav.responseStart > 0) {
        vitals.ttfbMs = nav.responseStart;
      }
      const paint = perf?.getEntriesByType?.("paint") ?? [];
      const fcp = paint.find((e) => e.name === "first-contentful-paint");
      if (fcp) vitals.fcpMs = fcp.startTime;
    } catch { /* ambiente sem timeline */ }
  }

  function snapshot() {
    lerNavegacaoEPaint();
    const memoria = lerMemoria();
    const rede = lerRede();
    const okMs = latencias.filter((l) => l.ok).map((l) => l.ms);
    const falhas = latencias.filter((l) => !l.ok).length;
    const latencia = {
      tentativas: latencias.length,
      sucessos: okMs.length,
      falhas,
      amostrasMs: okMs.slice(),
      resumo: resumirAmostras(okMs),
      jitterMs: calcularJitter(okMs),
      perdaPercentual: estimarPerda({ tentativas: latencias.length, falhas }),
    };
    const fps = {
      ...fpsEstado,
      amostrando: fpsAmostrando,
      medido: fpsEstado.media !== null,
      mensagem: fpsEstado.media !== null
        ? null
        : `${NAO_MEDIDO}: amostragem de FPS ainda não concluída.`,
    };
    const naoMedidos = [];
    if (vitals.lcpMs === null) naoMedidos.push(`LCP — ${NAO_MEDIDO} (sem entrada de largest-contentful-paint).`);
    if (vitals.inpMs === null) naoMedidos.push(`INP — ${NAO_MEDIDO} (nenhuma interação medida ainda).`);
    if (vitals.cls === null) naoMedidos.push(`CLS — ${NAO_MEDIDO} (sem entradas de layout-shift).`);
    if (!memoria) naoMedidos.push(`Memória JS — ${NAO_MEDIDO} neste navegador (performance.memory ausente).`);
    if (!rede.effectiveType) naoMedidos.push(`Tipo de rede — ${NAO_MEDIDO} neste navegador.`);
    if (!fps.medido) naoMedidos.push(`FPS — ${NAO_MEDIDO} ainda.`);
    if (!latencia.resumo.medido) naoMedidos.push(`Latência — ${NAO_MEDIDO} (nenhum probe registrado).`);

    const base = {
      geradoEm: new Date().toISOString(),
      iniciado,
      suporte: { ...suporte, memoria: Boolean(memoria) },
      vitals: { ...vitals },
      fps,
      memoria,
      memoriaMensagem: memoria ? null : `${NAO_MEDIDO}: performance.memory indisponível neste navegador.`,
      longTasks: { ...longTasks, recentes: longTasks.recentes.slice() },
      recursos: { ...recursos, lentos: recursos.lentos.slice() },
      rede,
      latencia,
      historico: {
        habilitado: histHabilitado && Boolean(storage),
        registros: historico.slice(),
        total: historico.length,
        maxRegistros: histMax,
        maxIdadeMs: histIdadeMs,
        resumo: {
          lcpMs: resumirAmostras(historico.map((r) => r.lcpMs)),
          inpMs: resumirAmostras(historico.map((r) => r.inpMs)),
          cls: resumirAmostras(historico.map((r) => r.cls)),
          pingP50Ms: resumirAmostras(historico.map((r) => r.pingP50Ms)),
          fps: resumirAmostras(historico.map((r) => r.fps)),
        },
      },
      naoMedidos,
    };
    base.diagnostico = diagnosticarLocal({
      online: rede.online, rede, vitals, fps, longTasks, latencia,
    });
    return base;
  }

  function notificar() {
    if (!onUpdate) return;
    try { onUpdate(snapshot()); } catch { /* painel não pode derrubar a coleta */ }
  }

  function observar(tipo, aoReceber, extras = {}) {
    if (typeof ObserverImpl !== "function") return false;
    const suportados = ObserverImpl.supportedEntryTypes;
    if (Array.isArray(suportados) && !suportados.includes(tipo)) return false;
    try {
      const obs = new ObserverImpl((lista) => {
        for (const entrada of lista.getEntries()) aoReceber(entrada);
      });
      obs.observe({ type: tipo, buffered: true, ...extras });
      observers.push(obs);
      return true;
    } catch {
      return false;
    }
  }

  function amostrarFps(duracaoMs = fpsJanelaMs) {
    if (!raf || fpsAmostrando) return false;
    fpsAmostrando = true;
    let inicio = null;
    let ultimo = null;
    let quadros = 0;
    let baldeInicio = null;
    let baldeQuadros = 0;
    const baldes = []; // fps por janela de ~500 ms
    const passo = (t) => {
      if (!fpsAmostrando) return;
      if (inicio === null) { inicio = t; baldeInicio = t; }
      if (ultimo !== null) {
        quadros += 1;
        baldeQuadros += 1;
        const decorridoBalde = t - baldeInicio;
        if (decorridoBalde >= 500) {
          baldes.push((baldeQuadros * 1000) / decorridoBalde);
          baldeInicio = t;
          baldeQuadros = 0;
        }
      }
      ultimo = t;
      const decorrido = t - inicio;
      if (decorrido >= duracaoMs) {
        fpsAmostrando = false;
        rafId = null;
        fpsEstado.quadros = quadros;
        fpsEstado.duracaoMs = decorrido;
        fpsEstado.media = decorrido > 0 ? (quadros * 1000) / decorrido : null;
        fpsEstado.atual = baldes.length ? baldes[baldes.length - 1] : fpsEstado.media;
        fpsEstado.minimo = baldes.length ? Math.min(...baldes) : fpsEstado.media;
        notificar();
        return;
      }
      rafId = raf(passo);
    };
    rafId = raf(passo);
    return true;
  }

  const aoFicarOffline = () => {
    redeEstado.quedas += 1;
    redeEstado.offlineDesde = Date.now();
    redeEstado.ultimoEventoEm = new Date().toISOString();
    notificar();
  };
  const aoFicarOnline = () => {
    redeEstado.reconexoes += 1;
    if (redeEstado.offlineDesde) {
      redeEstado.tempoOfflineMs += Date.now() - redeEstado.offlineDesde;
      redeEstado.offlineDesde = null;
    }
    redeEstado.ultimoEventoEm = new Date().toISOString();
    notificar();
  };
  const aoMudarRede = () => notificar();

  function iniciar() {
    if (iniciado) return snapshot();
    iniciado = true;
    lerNavegacaoEPaint();
    suporte.lcp = observar("largest-contentful-paint", (e) => {
      vitals.lcpMs = e.startTime;
      notificar();
    });
    suporte.layoutShift = observar("layout-shift", (e) => {
      if (e.hadRecentInput) return;
      const agoraMs = e.startTime;
      if (clsUltimoEm && agoraMs - clsUltimoEm > 1000) { clsSessao = 0; clsInicioSessao = agoraMs; }
      if (!clsInicioSessao) clsInicioSessao = agoraMs;
      if (agoraMs - clsInicioSessao > 5000) { clsSessao = 0; clsInicioSessao = agoraMs; }
      clsSessao += e.value || 0;
      clsUltimoEm = agoraMs;
      vitals.cls = Math.max(vitals.cls ?? 0, clsSessao);
      notificar();
    });
    // INP aproximado: maior duração de evento com interactionId.
    suporte.evento = observar("event", (e) => {
      if (!e.interactionId) return;
      if (vitals.inpMs === null || e.duration > vitals.inpMs) {
        vitals.inpMs = e.duration;
        notificar();
      }
    }, { durationThreshold: 40 });
    observar("paint", (e) => {
      if (e.name === "first-contentful-paint") { vitals.fcpMs = e.startTime; notificar(); }
    });
    suporte.longTask = observar("longtask", (e) => {
      longTasks.quantidade += 1;
      longTasks.totalMs += e.duration || 0;
      longTasks.maiorMs = Math.max(longTasks.maiorMs ?? 0, e.duration || 0);
      longTasks.recentes.push({ duracaoMs: e.duration, inicioMs: e.startTime });
      if (longTasks.recentes.length > 50) longTasks.recentes.splice(0, longTasks.recentes.length - 50);
      notificar();
    });
    suporte.recurso = observar("resource", (e) => {
      recursos.quantidade += 1;
      recursos.maiorMs = Math.max(recursos.maiorMs ?? 0, e.duration || 0);
      if ((e.duration || 0) >= recursoLentoMs) {
        recursos.lentos.push({
          caminho: sanitizarRecurso(e.name),
          duracaoMs: e.duration,
          tipo: e.initiatorType ?? null,
          transferBytes: numeroFinito(e.transferSize),
        });
        if (recursos.lentos.length > 20) recursos.lentos.splice(0, recursos.lentos.length - 20);
        notificar();
      }
    });
    janela.addEventListener?.("offline", aoFicarOffline);
    janela.addEventListener?.("online", aoFicarOnline);
    navegador?.connection?.addEventListener?.("change", aoMudarRede);
    amostrarFps();
    if (intervaloMs > 0) {
      timerIntervalo = setInterval(notificar, intervaloMs);
      timerIntervalo?.unref?.();
    }
    notificar();
    return snapshot();
  }

  function parar() {
    if (!iniciado) return snapshot();
    iniciado = false;
    for (const obs of observers) {
      try { obs.disconnect(); } catch { /* já desconectado */ }
    }
    observers = [];
    janela.removeEventListener?.("offline", aoFicarOffline);
    janela.removeEventListener?.("online", aoFicarOnline);
    navegador?.connection?.removeEventListener?.("change", aoMudarRede);
    if (timerIntervalo) { clearInterval(timerIntervalo); timerIntervalo = null; }
    if (fpsAmostrando && rafId !== null && cancelRaf) cancelRaf(rafId);
    fpsAmostrando = false;
    rafId = null;
    registrarNoHistorico();
    notificar();
    return snapshot();
  }

  /**
   * Registra uma latência medida fora (ex.: resultado de medirPing ou de
   * uma chamada real da API). Aceita número, null (falha) ou
   * { ms, ok, rotulo }. Retorna o snapshot atualizado.
   */
  function registrarLatencia(entrada, rotulo) {
    let ms = null;
    let ok = false;
    let nome = rotulo ?? null;
    if (typeof entrada === "number" && Number.isFinite(entrada) && entrada >= 0) {
      ms = entrada; ok = true;
    } else if (entrada && typeof entrada === "object") {
      nome = entrada.rotulo ?? nome;
      if (entrada.ok === false || entrada.ms === null || entrada.ms === undefined) {
        ok = false;
      } else if (Number.isFinite(entrada.ms) && entrada.ms >= 0) {
        ms = entrada.ms; ok = true;
      }
    }
    latencias.push({ ms, ok, rotulo: nome, em: Date.now() });
    if (latencias.length > 200) latencias.splice(0, latencias.length - 200);
    notificar();
    return snapshot();
  }

  return {
    snapshot,
    iniciar,
    parar,
    registrarLatencia,
    // Extras úteis ao painel (além do contrato mínimo):
    medirFps: (duracaoMs) => { amostrarFps(duracaoMs); return snapshot(); },
    limparHistorico: () => {
      historico = [];
      try { storage?.removeItem?.(histChave); } catch { /* opcional */ }
      notificar();
      return snapshot();
    },
  };
}
