// Diagnóstico honesto: classifica SOMENTE medições reais recebidas.
// Valor ausente/inválido vira "nao-medido" — nunca 0, nunca "ok", nunca
// estimativa. Limiares Web Vitals (web.dev): bom / precisa melhorar / ruim.
// Módulo puro e desacoplado da coleta (quem coleta injeta o snapshot):
// Reconciliado na fila E: quem exibe é o PainelTelemetria (painel único);
// o PainelDiagnostico paralelo não foi montado para não duplicar polling/UI.

export const NAO_MEDIDO = "Não medido";

export const LIMIARES = {
  lcpMs: { rotulo: "LCP", unidade: "ms", bom: 2500, ruim: 4000 },
  inpMs: { rotulo: "INP", unidade: "ms", bom: 200, ruim: 500 },
  cls: { rotulo: "CLS", unidade: "", bom: 0.1, ruim: 0.25 },
  fcpMs: { rotulo: "FCP", unidade: "ms", bom: 1800, ruim: 3000 },
  ttfbMs: { rotulo: "TTFB", unidade: "ms", bom: 800, ruim: 1800 },
  latenciaMs: { rotulo: "Latência", unidade: "ms", bom: 1000, ruim: 3000 },
  fps: { rotulo: "FPS", unidade: "fps", bom: 50, ruim: 24, maiorMelhor: true },
};

const finito = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** @returns {"bom"|"melhorar"|"ruim"|"nao-medido"} */
export function classificar(chave, valor) {
  const lim = LIMIARES[chave];
  const v = finito(valor);
  if (!lim || v === null) return "nao-medido";
  if (lim.maiorMelhor) return v >= lim.bom ? "bom" : v >= lim.ruim ? "melhorar" : "ruim";
  return v <= lim.bom ? "bom" : v <= lim.ruim ? "melhorar" : "ruim";
}

export function formatarValor(chave, valor) {
  const v = finito(valor);
  if (v === null) return NAO_MEDIDO;
  if (chave === "cls") return v.toFixed(3);
  if (chave === "memoriaMb") return `${v.toFixed(1)} MB`;
  const lim = LIMIARES[chave];
  return lim?.unidade === "ms" ? `${Math.round(v)} ms` : `${Math.round(v)}${lim?.unidade ? ` ${lim.unidade}` : ""}`;
}

/**
 * Cartões de performance a partir de um snapshot de medições reais.
 * Aceita os nomes do coletor de telemetria (vitals.lcpMs etc.) ou planos.
 */
export function cartoesPerformance(snapshot = {}) {
  const vitals = snapshot?.vitals ?? {};
  const fonte = {
    lcpMs: vitals.lcpMs ?? snapshot.lcpMs,
    inpMs: vitals.inpMs ?? snapshot.inpMs,
    cls: vitals.cls ?? snapshot.cls,
    fcpMs: vitals.fcpMs ?? snapshot.fcpMs,
    ttfbMs: vitals.ttfbMs ?? snapshot.ttfbMs,
    latenciaMs: snapshot.latenciaMs ?? snapshot.latencia?.mediaMs ?? snapshot.latencia?.atualMs,
    fps: snapshot.fps?.media ?? snapshot.fps,
    memoriaMb: snapshot.memoria?.usadaMb ?? snapshot.memoriaMb,
  };
  return Object.entries(fonte).map(([chave, valor]) => ({
    chave,
    rotulo: chave === "memoriaMb" ? "Memória JS" : LIMIARES[chave].rotulo,
    valor: finito(valor),
    texto: formatarValor(chave, valor),
    estado: chave === "memoriaMb" ? (finito(valor) === null ? "nao-medido" : "info") : classificar(chave, valor),
    limiar: LIMIARES[chave] ? `bom ${LIMIARES[chave].maiorMelhor ? "≥" : "≤"} ${formatarValor(chave, LIMIARES[chave].bom)}` : null,
  }));
}

/**
 * Pior estado entre os classificáveis medidos; sem nenhum => "sem-dados"
 * (nunca ok). Cartão "info" (memória, sem limiar) não classifica o geral:
 * só memória medida não pode virar "bom".
 */
export function estadoGeral(cartoes = []) {
  const medidos = cartoes.filter((c) => ["bom", "melhorar", "ruim"].includes(c.estado));
  if (!medidos.length) return "sem-dados";
  if (medidos.some((c) => c.estado === "ruim")) return "ruim";
  if (medidos.some((c) => c.estado === "melhorar")) return "melhorar";
  return "bom";
}

/** Alertas derivados só de evidência presente no snapshot/serviços. */
export function derivarAlertas(snapshot = {}, servicos = []) {
  const alertas = [];
  for (const c of cartoesPerformance(snapshot)) {
    if (c.estado === "ruim") alertas.push({ nivel: "critico", texto: `${c.rotulo} ruim: ${c.texto} (${c.limiar}).` });
    else if (c.estado === "melhorar") alertas.push({ nivel: "atencao", texto: `${c.rotulo} precisa melhorar: ${c.texto} (${c.limiar}).` });
  }
  if (snapshot.online === false) alertas.push({ nivel: "critico", texto: "Navegador offline (navigator.onLine = false)." });
  for (const s of Array.isArray(servicos) ? servicos : []) {
    if (s?.estado === "falha") alertas.push({ nivel: "critico", texto: `${s.nome ?? s.id ?? "Serviço"} em falha${s.detalhe ? `: ${s.detalhe}` : ""}.` });
    else if (s?.estado === "alerta") alertas.push({ nivel: "atencao", texto: `${s.nome ?? s.id ?? "Serviço"} em atenção${s.detalhe ? `: ${s.detalhe}` : ""}.` });
  }
  const naoMedidos = cartoesPerformance(snapshot).filter((c) => c.estado === "nao-medido").map((c) => c.rotulo);
  if (naoMedidos.length) alertas.push({ nivel: "info", texto: `Sem medição ainda: ${naoMedidos.join(", ")}.` });
  return alertas;
}

/** Resumo de histórico real: só amostras finitas; <1 amostra => nulls honestos. */
export function resumirHistorico(amostras = [], chave = "latenciaMs") {
  const valores = (Array.isArray(amostras) ? amostras : [])
    .map((a) => finito(typeof a === "number" ? a : a?.[chave]))
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  if (!valores.length) return { n: 0, min: null, p50: null, p95: null, max: null };
  const pct = (p) => valores[Math.min(valores.length - 1, Math.ceil((p / 100) * valores.length) - 1)];
  return { n: valores.length, min: valores[0], p50: pct(50), p95: pct(95), max: valores[valores.length - 1] };
}

/** Ring buffer de histórico com teto; rejeita amostra sem timestamp válido. */
export function adicionarAoHistorico(historico = [], amostra, teto = 120) {
  if (!amostra || !Number.isFinite(amostra.em)) return Array.isArray(historico) ? historico : [];
  const lista = [...(Array.isArray(historico) ? historico : []), amostra]
    .sort((a, b) => a.em - b.em);
  return lista.slice(-Math.max(1, teto));
}

/** Pontos de sparkline só com >=2 valores reais; senão null (não desenha nada). */
export function pontosSparkline(amostras = [], chave = "latenciaMs", largura = 100, altura = 28) {
  const valores = (Array.isArray(amostras) ? amostras : [])
    .map((a) => finito(typeof a === "number" ? a : a?.[chave]))
    .filter((v) => v !== null);
  if (valores.length < 2) return null;
  const min = Math.min(...valores);
  const max = Math.max(...valores);
  const faixa = max - min || 1;
  return valores
    .map((v, i) => `${((i / (valores.length - 1)) * largura).toFixed(1)},${(altura - ((v - min) / faixa) * (altura - 2) - 1).toFixed(1)}`)
    .join(" ");
}
