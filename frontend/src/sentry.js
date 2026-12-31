// Sentry — monitoramento de erros do SKYNETchat (frontend).
// O DSN é público por design (chave de cliente do Sentry). Sem VITE_SENTRY_DSN
// no build nada é iniciado nem enviado: o app segue exatamente como antes.
import * as Sentry from "@sentry/react";

/** DSN do build (frontend/.env.production) ou string vazia. */
export const SENTRY_DSN = import.meta.env?.VITE_SENTRY_DSN ?? "";

/** DSN só vale no formato https://<chave>@<host>/<id>. */
export function dsnValido(dsn) {
  return typeof dsn === "string" && /^https:\/\/[0-9a-f]{32}@[^/\s]+\/\d+$/.test(dsn.trim());
}

let iniciado = false;

/** Inicia o Sentry uma única vez. Sem DSN válido devolve false e não faz nada. */
export function iniciarSentry(opcoes = {}) {
  const dsn = opcoes.dsn ?? SENTRY_DSN;
  if (iniciado || !dsnValido(dsn)) return false;
  Sentry.init({
    dsn: dsn.trim(),
    environment: opcoes.environment ?? import.meta.env?.MODE ?? "production",
    tracesSampleRate: 0.1,
    sendDefaultPii: false,
  });
  iniciado = true;
  return true;
}

/** Captura um erro já tratado (ex.: falha de chamada de API). */
export function capturarErro(erro, contexto = {}) {
  if (!iniciado) return false;
  Sentry.captureException(erro, { extra: contexto });
  return true;
}

export function sentryIniciado() {
  return iniciado;
}
