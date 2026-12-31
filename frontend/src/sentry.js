// Sentry — monitoramento de erros do SKYNETchat (frontend).
// O DSN é público por design (chave de cliente do Sentry). Sem VITE_SENTRY_DSN
// no build nada é iniciado nem enviado: o app segue exatamente como antes.
// O SDK entra por import dinâmico: fora do caminho inicial da
// abertura, ele baixa em paralelo depois que o app já montou. Erros
// capturados enquanto o SDK ainda baixa ficam na fila e são enviados
// assim que ele inicia — nada se perde na janela de carregamento.

/** DSN do build (frontend/.env.production) ou string vazia. */
export const SENTRY_DSN = import.meta.env?.VITE_SENTRY_DSN ?? "";

/** DSN só vale no formato https://<chave>@<host>/<id>. */
export function dsnValido(dsn) {
  return typeof dsn === "string" && /^https:\/\/[0-9a-f]{32}@[^/\s]+\/\d+$/.test(dsn.trim());
}

let iniciado = false;
let iniciando = false;
let sdk = null;
const fila = [];

/**
 * Inicia o Sentry uma única vez, baixando o SDK em segundo plano.
 * Sem DSN válido devolve false e não faz nada (nem baixa o SDK).
 * Com DSN válido devolve true: a iniciação foi aceita e está em curso;
 * `sentryIniciado()` só vira true quando o SDK termina de carregar.
 */
export function iniciarSentry(opcoes = {}) {
  const dsn = opcoes.dsn ?? SENTRY_DSN;
  if (iniciado || iniciando) return false;
  if (!dsnValido(dsn)) return false;
  iniciando = true;
  import("./sentry-sdk.js")
    .then((Sentry) => {
      Sentry.init({
        dsn: dsn.trim(),
        environment: opcoes.environment ?? import.meta.env?.MODE ?? "production",
        tracesSampleRate: 0.1,
        sendDefaultPii: false,
      });
      sdk = Sentry;
      iniciado = true;
      iniciando = false;
      for (const [erro, contexto] of fila.splice(0)) {
        Sentry.captureException(erro, { extra: contexto });
      }
    })
    .catch(() => {
      // Sem rede/chunk: o app segue sem Sentry, como sem DSN.
      iniciando = false;
      fila.length = 0;
    });
  return true;
}

/** Captura um erro já tratado (ex.: falha de chamada de API). */
export function capturarErro(erro, contexto = {}) {
  if (sdk) {
    sdk.captureException(erro, { extra: contexto });
    return true;
  }
  if (iniciando) {
    fila.push([erro, contexto]);
    return true;
  }
  return false;
}

export function sentryIniciado() {
  return iniciado;
}
