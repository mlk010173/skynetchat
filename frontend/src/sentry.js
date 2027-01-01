// Sentry — monitoramento de erros, SOMENTE com consentimento "analiticos".
// Sem aceite: SDK não baixa, fila não acumula e nada sai do navegador.
// Revogar para a captura e fecha o cliente. URLs vão sem query/fragmento,
// breadcrumbs de console são descartados e contexto extra é allowlist.
import { aoMudarConsentimento, permitido } from "./consentimento.js";

export const SENTRY_DSN = import.meta.env?.VITE_SENTRY_DSN ?? "";

export function dsnValido(dsn) {
  return typeof dsn === "string" && /^https:\/\/[0-9a-f]{32}@[^/\s]+\/\d+$/.test(dsn.trim());
}

const CHAVES_CONTEXTO = new Set(["origem", "rota", "acao", "statusHttp", "codigo"]);
export function limparUrl(valor) {
  if (typeof valor !== "string") return valor;
  try { const u = new URL(valor); u.search = ""; u.hash = ""; return u.toString(); }
  catch { return valor.split(/[?#]/)[0].slice(0, 300); }
}
/** Mensagem de exceção pode embutir texto do usuário/e-mail/token: mascara e corta. */
export function limparMensagem(valor) {
  if (typeof valor !== "string") return valor;
  return valor
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/\b(?:nvapi-|sk-|sbp_|sb_secret_|re_|ghp_|github_pat_)[A-Za-z0-9_\-]{8,}/g, "[segredo]")
    .replace(/\b[A-Za-z0-9_\-]{40,}\b/g, "[token]")
    .slice(0, 300);
}
export function limparEvento(evento) {
  if (!evento || typeof evento !== "object") return evento;
  const e = { ...evento };
  if (e.request) e.request = { ...e.request, url: limparUrl(e.request.url), headers: undefined, cookies: undefined, data: undefined, query_string: undefined };
  if (Array.isArray(e.breadcrumbs)) e.breadcrumbs = e.breadcrumbs.filter((b) => b?.category !== "console").map((b) => {
    const data = {};
    for (const k of ["url", "from", "to"]) if (b?.data?.[k]) data[k] = limparUrl(b.data[k]);
    return { ...b, message: undefined, data: Object.keys(data).length ? data : undefined };
  });
  if (e.exception?.values) e.exception = { ...e.exception, values: e.exception.values.map((v) => ({ ...v, value: limparMensagem(v?.value) })) };
  if (typeof e.message === "string") e.message = limparMensagem(e.message);
  else if (e.message?.formatted) e.message = { ...e.message, formatted: limparMensagem(e.message.formatted) };
  if (e.extra) e.extra = Object.fromEntries(Object.entries(e.extra).filter(([k]) => CHAVES_CONTEXTO.has(k)));
  delete e.user;
  return e;
}
const contextoSeguro = (ctx = {}) => Object.fromEntries(Object.entries(ctx ?? {}).filter(([k]) => CHAVES_CONTEXTO.has(k)));

let iniciado = false, iniciando = false, sdk = null, assinado = false;
const fila = [];

export function iniciarSentry(opcoes = {}) {
  const dsn = opcoes.dsn ?? SENTRY_DSN;
  if (!assinado && typeof window !== "undefined") {
    assinado = true;
    aoMudarConsentimento(() => {
      if (permitido("analiticos")) iniciarSentry(opcoes);
      else pararSentry();
    });
  }
  if (opcoes.exigirConsentimento !== false && !permitido("analiticos")) return false;
  if (iniciado || iniciando || !dsnValido(dsn)) return false;
  iniciando = true;
  import("./sentry-sdk.js").then((Sentry) => {
    if (opcoes.exigirConsentimento !== false && !permitido("analiticos")) { iniciando = false; fila.length = 0; return; }
    Sentry.init({
      dsn: dsn.trim(),
      environment: opcoes.environment ?? import.meta.env?.MODE ?? "production",
      tracesSampleRate: 0,
      sendDefaultPii: false,
      beforeSend: (e)=>(permitido("analiticos")?limparEvento(e):null),
      beforeBreadcrumb: (b) => b?.category === "console" ? null : { ...b, message: undefined, data: b?.data?.url ? { url: limparUrl(b.data.url) } : undefined },
    });
    sdk = Sentry; iniciado = true; iniciando = false;
    for (const [erro, contexto] of fila.splice(0)) Sentry.captureException(erro, { extra: contextoSeguro(contexto) });
  }).catch(() => { iniciando = false; fila.length = 0; });
  return true;
}

export function pararSentry() {
  fila.length = 0;
  const atual = sdk; sdk = null; iniciado = false; iniciando = false;
  try { atual?.close?.(0); } catch { /* já fechado */ }
}

export function capturarErro(erro, contexto = {}) {
  if (!permitido("analiticos")) return false;
  if (sdk) { sdk.captureException(erro, { extra: contextoSeguro(contexto) }); return true; }
  if (iniciando) { fila.push([erro, contextoSeguro(contexto)]); return true; }
  return false;
}
export function sentryIniciado() { return iniciado; }
