// SKYNET · widgets dentro da conversa (lógica pura + buscas reais sem chave).
//
// Contrato: o backend entrega quadros estruturados no stream
// ({ tipo:"clima"|"conversor"|"relogio", dados }) e persiste o mesmo quadro
// no payload da mensagem; aqui normalizamos/validamos antes de desenhar e
// buscamos dado novo só em fontes reais sem chave já usadas pelo projeto:
// câmbio open.er-api.com (a mesma da ferramenta moeda do agente) e clima
// Open-Meteo (a mesma do _shared/clima.ts). Falha de rede/fonte = erro
// honesto na tela com "Tentar de novo" — nunca um número inventado.

const CODIGO = /^[A-Z]{3}$/;
const numero = (v) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const codigo = (v) => {
  const c = String(v ?? "").trim().toUpperCase();
  return CODIGO.test(c) ? c : null;
};

/** Moedas oferecidas no conversor (códigos que a fonte cobre). */
export const MOEDAS_CONVERSOR = ["BRL", "USD", "EUR", "GBP", "ARS", "JPY", "CHF", "CAD", "AUD", "CNY"];

/** Valida o quadro conversor vindo do backend/histórico; inválido = null. */
export function normalizarConversor(dados) {
  const d = dados ?? {};
  const de = codigo(d.de);
  const para = codigo(d.para);
  const taxa = numero(d.taxa);
  if (!de || !para || de === para || taxa === null || taxa <= 0) return null;
  const valorBruto = numero(d.valor);
  const valor = valorBruto !== null && valorBruto > 0 ? valorBruto : 1;
  return {
    de,
    para,
    valor,
    taxa,
    resultado: Math.round(valor * taxa * 10000) / 10000,
    atualizado: typeof d.atualizado === "string" && d.atualizado ? d.atualizado : null,
    fonte: typeof d.fonte === "string" && d.fonte ? d.fonte : "open.er-api.com",
  };
}

export function converterValor(valor, taxa) {
  const v = numero(valor);
  const t = numero(taxa);
  if (v === null || t === null || t <= 0) return null;
  return Math.round(v * t * 10000) / 10000;
}

export function formatarMoeda(valor, cod) {
  const v = numero(valor);
  if (v === null) return "—";
  const texto = v.toLocaleString("pt-BR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: Math.abs(v) < 1 && v !== 0 ? 6 : 4,
  });
  return cod ? `${texto} ${cod}` : texto;
}

/**
 * Taxa real de câmbio (open.er-api.com, sem chave — mesma fonte da
 * ferramenta moeda do agente). Lança Error com mensagem honesta em falha.
 */
export async function buscarTaxa(deBruto, paraBruto, fetchImpl = globalThis.fetch) {
  const de = codigo(deBruto);
  const para = codigo(paraBruto);
  if (!de || !para) throw new Error("moeda inválida para converter");
  if (de === para) return { de, para, taxa: 1, atualizado: null, fonte: "open.er-api.com" };
  let resposta;
  try {
    resposta = await fetchImpl(`https://open.er-api.com/v6/latest/${de}`, {
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new Error("não consegui consultar a cotação agora (rede). Tente de novo.");
  }
  const corpo = await resposta?.json().catch(() => null);
  const taxa = numero(corpo?.rates?.[para]);
  if (!resposta?.ok || taxa === null || taxa <= 0) {
    throw new Error(`a fonte de câmbio não devolveu a taxa ${de}/${para} agora.`);
  }
  return {
    de,
    para,
    taxa,
    atualizado: typeof corpo?.time_last_update_utc === "string" ? corpo.time_last_update_utc : null,
    fonte: "open.er-api.com",
  };
}

// ---- relógio ----

/** Valida o quadro relógio; devolve o instante do servidor em ms ou null. */
export function normalizarRelogio(dados) {
  const d = dados ?? {};
  const ts = numero(d.timestamp);
  const isoMs = typeof d.isoUtc === "string" ? Date.parse(d.isoUtc) : NaN;
  const instante = ts !== null && ts > 0 ? ts : (Number.isNaN(isoMs) ? null : isoMs);
  if (instante === null) return null;
  return {
    timestamp: instante,
    saoPaulo: typeof d.saoPaulo === "string" ? d.saoPaulo : "",
    fuso: typeof d.fuso === "string" && d.fuso ? d.fuso : "America/Sao_Paulo",
    fonte: typeof d.fonte === "string" && d.fonte ? d.fonte : "servidor SKYNET",
  };
}

/**
 * Hora "agora" do widget: anda a partir do instante que o SERVIDOR informou
 * (offset medido na chegada), não do relógio local puro — se o aparelho
 * estiver com a hora errada, o cartão continua no horário do servidor.
 */
export function agoraDoServidor(relogio, chegadaLocalMs, agoraLocalMs) {
  if (!relogio) return null;
  return relogio.timestamp + Math.max(0, agoraLocalMs - chegadaLocalMs);
}

export function formatarRelogio(timestamp, fuso = "America/Sao_Paulo") {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return { hora: "—", data: "" };
  return {
    hora: d.toLocaleTimeString("pt-BR", { timeZone: fuso, hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    data: d.toLocaleDateString("pt-BR", { timeZone: fuso, weekday: "long", day: "numeric", month: "long", year: "numeric" }),
  };
}

// ---- clima (atualizar o cartão já na conversa) ----

const TEMPO = {
  0: "céu limpo", 1: "quase limpo", 2: "parcialmente nublado", 3: "nublado",
  45: "névoa", 48: "névoa com geada", 51: "garoa fraca", 53: "garoa", 55: "garoa forte",
  61: "chuva fraca", 63: "chuva", 65: "chuva forte", 71: "neve fraca", 73: "neve", 75: "neve forte",
  80: "pancadas fracas", 81: "pancadas", 82: "pancadas fortes", 95: "trovoada", 96: "trovoada com granizo", 99: "trovoada forte",
};

/**
 * Clima atual da cidade no MESMO formato que o backend entrega ao ClimaCard
 * (Open-Meteo sem chave, igual ao _shared/clima.ts). Lança em falha.
 */
export async function buscarClimaCidade(cidadeBruta, fetchImpl = globalThis.fetch) {
  const cidade = String(cidadeBruta ?? "").trim();
  if (!cidade) throw new Error("sem cidade para atualizar o clima");
  let geo;
  try {
    geo = await fetchImpl(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cidade)}&count=1&language=pt&format=json`,
      { signal: AbortSignal.timeout(12000) },
    ).then((r) => r.json());
  } catch {
    throw new Error("não consegui consultar o clima agora (rede). Tente de novo.");
  }
  const lugar = geo?.results?.[0];
  if (!lugar) throw new Error(`não encontrei a cidade "${cidade}" no Open-Meteo.`);
  let d;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lugar.latitude}&longitude=${lugar.longitude}`
      + "&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m"
      + "&hourly=temperature_2m,precipitation_probability,wind_speed_10m"
      + "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset"
      + "&timezone=auto&forecast_days=5";
    d = await fetchImpl(url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  } catch {
    throw new Error("o serviço de clima não respondeu agora. Tente de novo.");
  }
  if (!d?.current) throw new Error("o serviço de clima não respondeu com dados agora.");
  const agora = d.current;
  const tempos = d.hourly?.time ?? [];
  const inicio = Math.max(0, tempos.findIndex((h) => h >= `${String(agora.time).slice(0, 13)}:00`));
  const horas = [];
  for (let i = inicio; i < Math.min(inicio + 24, tempos.length); i++) {
    horas.push({
      hora: String(tempos[i]).slice(11, 16),
      temp: Math.round(Number(d.hourly.temperature_2m?.[i] ?? 0)),
      chuva: Number(d.hourly.precipitation_probability?.[i] ?? 0),
      vento: Math.round(Number(d.hourly.wind_speed_10m?.[i] ?? 0)),
    });
  }
  const dias = (d.daily?.time ?? []).map((data, i) => ({
    data,
    min: Math.round(Number(d.daily.temperature_2m_min?.[i] ?? 0)),
    max: Math.round(Number(d.daily.temperature_2m_max?.[i] ?? 0)),
    chuva: Number(d.daily.precipitation_probability_max?.[i] ?? 0),
  }));
  return {
    ok: true,
    cidade: lugar.name,
    pais: lugar.country_code ?? lugar.country ?? "",
    agora: {
      temp: Math.round(Number(agora.temperature_2m)),
      sensacao: Math.round(Number(agora.apparent_temperature)),
      umidade: Math.round(Number(agora.relative_humidity_2m)),
      vento: Math.round(Number(agora.wind_speed_10m)),
      codigo: Number(agora.weather_code ?? 0),
      descricao: TEMPO[Number(agora.weather_code ?? 0)] ?? "tempo estável",
    },
    horas,
    hoje: dias[0] ? {
      min: dias[0].min,
      max: dias[0].max,
      chuva_max: dias[0].chuva,
      nascer: String(d.daily.sunrise?.[0] ?? "").slice(11, 16),
      por: String(d.daily.sunset?.[0] ?? "").slice(11, 16),
    } : undefined,
    dias,
    fonte: "Open-Meteo",
  };
}

/**
 * Resumo copiável do clima: só campos reais presentes no quadro.
 * Sem cidade/temperatura válidas devolve null (nada para copiar).
 */
export function resumoClimaTexto(dados) {
  const cidade = typeof dados?.cidade === "string" && dados.cidade.trim() ? dados.cidade.trim() : null;
  const temp = numero(dados?.agora?.temp);
  if (!cidade || temp === null) return null;
  const partes = [`Clima em ${cidade}: ${Math.round(temp)}°C`];
  const descricao = typeof dados.agora.descricao === "string" && dados.agora.descricao.trim()
    ? dados.agora.descricao.trim() : null;
  if (descricao) partes[0] += ` (${descricao})`;
  const sensacao = numero(dados.agora.sensacao);
  if (sensacao !== null) partes.push(`sensação ${Math.round(sensacao)}°C`);
  const umidade = numero(dados.agora.umidade);
  if (umidade !== null) partes.push(`umidade ${Math.round(umidade)}%`);
  const vento = numero(dados.agora.vento);
  if (vento !== null) partes.push(`vento ${Math.round(vento)} km/h`);
  const min = numero(dados?.hoje?.min);
  const max = numero(dados?.hoje?.max);
  if (min !== null && max !== null) partes.push(`hoje mín ${Math.round(min)}° / máx ${Math.round(max)}°`);
  partes.push(`fonte ${typeof dados.fonte === "string" && dados.fonte ? dados.fonte : "Open-Meteo"}`);
  return partes.join(" · ");
}
