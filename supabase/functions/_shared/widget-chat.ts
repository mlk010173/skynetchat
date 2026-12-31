// SKYNET · widgets estruturados dentro da conversa (núcleo puro, sem rede).
//
// A função chat já entregava o quadro "clima" (dado real do Open-Meteo) e o
// frontend desenhava o cartão na bolha. Este módulo estende o MESMO contrato
// para conversor de moeda e relógio: a ferramenta real (moeda/hora do agente)
// roda como sempre, e o resultado estruturado vira quadro persistido no
// payload da mensagem — nada é inventado aqui: campo inválido/ausente devolve
// null e a resposta segue pelo caminho de texto de sempre (erro honesto do
// modelo/ferramenta, sem cartão fingido).

export type QuadroConversor = {
  tipo: "conversor";
  dados: {
    de: string;
    para: string;
    valor: number;
    taxa: number;
    resultado: number;
    atualizado: string | null;
    fonte: string;
  };
};

export type QuadroRelogio = {
  tipo: "relogio";
  dados: {
    isoUtc: string;
    saoPaulo: string;
    timestamp: number;
    fuso: "America/Sao_Paulo";
    fonte: string;
  };
};

const CODIGO = /^[A-Z]{3}$/;
const numero = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const codigo = (v: unknown): string | null => {
  const c = String(v ?? "").trim().toUpperCase();
  return CODIGO.test(c) ? c : null;
};

/**
 * Quadro do conversor a partir do resultado REAL da ferramenta moeda
 * ({ ok, de, para, valor, taxa, resultado, atualizado } do agente).
 * Sem taxa válida não há cartão: null.
 */
export function quadroConversor(resultado: unknown, payload: Record<string, unknown> = {}): QuadroConversor | null {
  const r = (resultado ?? {}) as Record<string, unknown>;
  if (r.ok !== true) return null;
  const de = codigo(r.de ?? payload.de);
  const para = codigo(r.para ?? payload.para);
  const taxa = numero(r.taxa);
  if (!de || !para || de === para || taxa === null || taxa <= 0) return null;
  const valorBruto = numero(r.valor ?? payload.valor);
  const valor = valorBruto !== null && valorBruto > 0 ? valorBruto : 1;
  const resultadoBruto = numero(r.resultado);
  const convertido = resultadoBruto !== null && resultadoBruto >= 0
    ? resultadoBruto
    : Math.round(valor * taxa * 10000) / 10000;
  return {
    tipo: "conversor",
    dados: {
      de,
      para,
      valor,
      taxa,
      resultado: convertido,
      atualizado: typeof r.atualizado === "string" && r.atualizado ? r.atualizado : null,
      fonte: "open.er-api.com",
    },
  };
}

const fmtMoeda = (v: number) =>
  v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: v < 1 ? 6 : 4 });

export function textoConversor(quadro: QuadroConversor): string {
  const d = quadro.dados;
  return `**${fmtMoeda(d.valor)} ${d.de} = ${fmtMoeda(d.resultado)} ${d.para}** ` +
    `(1 ${d.de} = ${fmtMoeda(d.taxa)} ${d.para}, cotação ao vivo). ` +
    "O conversor está na conversa: dá para trocar o valor e atualizar a taxa.";
}

/**
 * Quadro do relógio a partir do resultado REAL da ferramenta hora
 * ({ ok, iso_utc, sao_paulo, timestamp } do servidor). O frontend anda o
 * relógio a partir deste instante do servidor — rotulado como tal.
 */
export function quadroRelogio(resultado: unknown): QuadroRelogio | null {
  const r = (resultado ?? {}) as Record<string, unknown>;
  if (r.ok !== true) return null;
  const iso = typeof r.iso_utc === "string" ? r.iso_utc : "";
  const instante = Date.parse(iso);
  if (!iso || Number.isNaN(instante)) return null;
  const ts = numero(r.timestamp);
  return {
    tipo: "relogio",
    dados: {
      isoUtc: new Date(instante).toISOString(),
      saoPaulo: typeof r.sao_paulo === "string" ? r.sao_paulo : "",
      timestamp: ts !== null && ts > 0 ? ts : instante,
      fuso: "America/Sao_Paulo",
      fonte: "servidor SKYNET",
    },
  };
}

export function textoRelogio(quadro: QuadroRelogio): string {
  const d = quadro.dados;
  const quando = d.saoPaulo || new Date(d.timestamp).toLocaleString("pt-BR", {
    timeZone: d.fuso, dateStyle: "full", timeStyle: "short",
  });
  return `Agora é **${quando}** (horário de Brasília). O relógio ao vivo está na conversa.`;
}

// ---- pedido de conversão em linguagem natural ----

const MOEDAS: [RegExp, string][] = [
  [/\b(d[óo]lar(?:es)?|usd|us\$)\b/i, "USD"],
  [/\b(euros?|eur|€)\b/i, "EUR"],
  [/\b(reais|real|brl|r\$)\b/i, "BRL"],
  [/\b(libras?|gbp|£)\b/i, "GBP"],
  [/\b(bitcoin|btc)\b/i, "BTC"],
  [/\b(pesos?|ars)\b/i, "ARS"],
  [/\b(iens?|yen|jpy)\b/i, "JPY"],
];

function moedasNoTexto(texto: string): { codigo: string; indice: number }[] {
  const achadas: { codigo: string; indice: number }[] = [];
  for (const [re, cod] of MOEDAS) {
    const m = texto.match(re);
    if (m && m.index !== undefined) achadas.push({ codigo: cod, indice: m.index });
  }
  return achadas.sort((a, b) => a.indice - b.indice);
}

/** Valor em pt-BR: "1.234,56" | "100" | "2,5" (milhar com ponto só com vírgula). */
function valorNoTexto(texto: string): number | null {
  const m = texto.match(/\b(\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?)\b/);
  if (!m) return null;
  const bruto = m[1];
  const normalizado = bruto.includes(",")
    ? bruto.replace(/\./g, "").replace(",", ".")
    : bruto;
  const v = Number(normalizado);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * "converter 100 dólares para reais" / "quanto é 50 euros em reais" /
 * "100 USD em BRL" / "cotação do dólar" -> { de, para, valor }.
 * Sem moeda reconhecida: null (a detecção antiga continua valendo fora daqui).
 * Uma moeda só = cotação dela em BRL (ou USD se ela já for BRL).
 */
export function pedidoConversao(textoBruto: string): { de: string; para: string; valor: number } | null {
  const texto = String(textoBruto ?? "");
  const moedas = moedasNoTexto(texto);
  if (!moedas.length) return null;
  const valor = valorNoTexto(texto) ?? 1;
  if (moedas.length >= 2 && moedas[0].codigo !== moedas[1].codigo) {
    return { de: moedas[0].codigo, para: moedas[1].codigo, valor };
  }
  const de = moedas[0].codigo;
  return { de, para: de === "BRL" ? "USD" : "BRL", valor };
}
