// gmail.ts — acesso ao Gmail do DONO com refresh automático (OAuth2).
//
// Estado real (2026-12-31): em produção só existe o secret
// GMAIL_ACCESS_TOKEN (expira em ~1h). Refresh de verdade exige três
// secrets que só o dono gera no Google Cloud e põe no painel do
// Supabase (nunca em código/chat):
//   GMAIL_REFRESH_TOKEN, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET
// Passo a passo do dono: docs/GMAIL-REFRESH.md.
//
// Comportamento:
// - trio de refresh presente: access token é obtido/renovado via
//   POST https://oauth2.googleapis.com/token (grant_type=refresh_token),
//   com cache em memória do isolate até ~60s antes do expiry e uma
//   única renovação concorrente (dedupe). Em 401 do Gmail, renova uma
//   vez e repete a chamada uma vez.
// - só GMAIL_ACCESS_TOKEN (estado atual): usa ele como antes; em 401
//   devolve token_expirado dizendo quais secrets faltam (só nomes).
// - nenhum token / trio parcial sem access token: pendente_configuracao
//   listando os nomes que faltam. Nunca finge envio/leitura.
// - refresh recusado pelo Google (ex.: invalid_grant): estado
//   refresh_falhou com o código de erro do Google, sem segredo nenhum.

export const GMAIL_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const TIMEOUT_MS = 15_000;
const MARGEM_EXPIRY_MS = 60_000;

export interface GmailConfig {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  clientSecret: string;
}

type EnvGet = (nome: string) => string | undefined;

export function configGmail(env: EnvGet = (n) => Deno.env.get(n)): GmailConfig {
  return {
    accessToken: (env("GMAIL_ACCESS_TOKEN") || "").trim(),
    refreshToken: (env("GMAIL_REFRESH_TOKEN") || "").trim(),
    clientId: (env("GMAIL_CLIENT_ID") || "").trim(),
    clientSecret: (env("GMAIL_CLIENT_SECRET") || "").trim(),
  };
}

/** Nomes dos secrets do trio de refresh que ainda faltam (só nomes). */
export function faltandoRefresh(cfg: GmailConfig): string[] {
  const faltam: string[] = [];
  if (!cfg.refreshToken) faltam.push("GMAIL_REFRESH_TOKEN");
  if (!cfg.clientId) faltam.push("GMAIL_CLIENT_ID");
  if (!cfg.clientSecret) faltam.push("GMAIL_CLIENT_SECRET");
  return faltam;
}

export function temRefresh(cfg: GmailConfig): boolean {
  return faltandoRefresh(cfg).length === 0;
}

export interface GmailResultado {
  is401: boolean;
  data: any;
  response: Response | null;
  /** Presente quando a falha é de configuração/refresh/limite/rede. */
  estado?: "pendente_configuracao" | "token_expirado" | "refresh_falhou" | "limite_excedido" | "indisponivel";
  error?: string;
  faltando?: string[];
  statusUpstream?: number;
  retryAfterSegundos?: number;
}

/** Retry-After (segundos ou data HTTP) -> segundos, com teto saneado. */
export function retryAfterSegundos(res: Response | null, agoraMs = Date.now()): number | undefined {
  const bruto = res?.headers?.get?.("retry-after")?.trim();
  if (!bruto) return undefined;
  const n = Number(bruto);
  if (Number.isFinite(n) && n >= 0) return Math.min(Math.ceil(n), 3600);
  const quando = Date.parse(bruto);
  if (Number.isFinite(quando)) return Math.min(Math.max(Math.ceil((quando - agoraMs) / 1000), 0), 3600);
  return undefined;
}

export interface GmailDeps {
  fetchFn?: typeof fetch;
  agora?: () => number;
}

/**
 * Cliente Gmail com cache de access token. Um por isolate (o módulo
 * exporta `clienteGmailPadrao`); testes criam instâncias próprias com
 * fetch mockado — nenhuma chamada real ao Google nos testes.
 */
export function criarClienteGmail(cfg: GmailConfig, deps: GmailDeps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const agora = deps.agora ?? (() => Date.now());
  let tokenCache = "";
  let tokenExpiraEm = 0;
  let renovando: Promise<{ ok: boolean; token?: string; erro?: string; status?: number; retryAfterSegundos?: number }> | null = null;
  // Cooldown pós-falha de refresh: sem isso cada request martela o
  // endpoint de token do Google (invalid_grant/429 viram tempestade).
  let refreshFalhouEm = 0;
  let refreshErro = "";
  const COOLDOWN_REFRESH_MS = 60_000;

  async function renovar(): Promise<{ ok: boolean; token?: string; erro?: string; status?: number; retryAfterSegundos?: number }> {
    if (renovando) return renovando;
    if (refreshErro && agora() - refreshFalhouEm < COOLDOWN_REFRESH_MS) {
      return { ok: false, erro: refreshErro };
    }
    renovando = (async () => {
      try {
        const corpo = new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          refresh_token: cfg.refreshToken,
          grant_type: "refresh_token",
        });
        const res = await fetchFn(GMAIL_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: corpo.toString(),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        let data: any = null;
        try { data = await res.json(); } catch { data = null; }
        if (!res.ok || !data?.access_token) {
          // Só o código de erro do Google (ex.: invalid_grant); nunca segredo.
          const codigo = typeof data?.error === "string" ? data.error.slice(0, 80) : `http_${res.status}`;
          refreshErro = codigo; refreshFalhouEm = agora();
          return { ok: false, erro: codigo, status: res.status, retryAfterSegundos: retryAfterSegundos(res, agora()) };
        }
        refreshErro = ""; refreshFalhouEm = 0;
        tokenCache = String(data.access_token);
        const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
        tokenExpiraEm = agora() + expiresIn * 1000;
        return { ok: true, token: tokenCache };
      } catch (err: any) {
        refreshErro = `rede: ${String(err?.name || "erro").slice(0, 40)}`; refreshFalhouEm = agora();
        return { ok: false, erro: refreshErro };
      } finally {
        renovando = null;
      }
    })();
    return renovando;
  }

  /** Access token válido: cache > refresh > secret fixo (legado). */
  async function obterToken(
    forcarRefresh = false,
  ): Promise<{ ok: boolean; token?: string; estado?: GmailResultado["estado"]; error?: string; faltando?: string[] }> {
    if (!forcarRefresh && tokenCache && agora() < tokenExpiraEm - MARGEM_EXPIRY_MS) {
      return { ok: true, token: tokenCache };
    }
    if (temRefresh(cfg)) {
      const r = await renovar();
      if (r.ok) return { ok: true, token: r.token };
      // Trio quebrado mas access token fixo presente: tenta o legado
      // antes de desistir (se ele também expirou, o 401 final é honesto).
      if (!forcarRefresh && cfg.accessToken) return { ok: true, token: cfg.accessToken };
      return {
        ok: false,
        estado: r.status === 429 ? "limite_excedido" : "refresh_falhou",
        error: `Refresh do Gmail recusado (${r.erro}). Gere um novo GMAIL_REFRESH_TOKEN (docs/GMAIL-REFRESH.md).`,
      };
    }
    if (!forcarRefresh && cfg.accessToken) return { ok: true, token: cfg.accessToken };
    const faltam = faltandoRefresh(cfg);
    if (forcarRefresh && cfg.accessToken) {
      return {
        ok: false,
        estado: "token_expirado",
        error: `Token do Gmail expirado e refresh nao configurado (faltam: ${faltam.join(", ")}). Ver docs/GMAIL-REFRESH.md.`,
        faltando: faltam,
      };
    }
    return {
      ok: false,
      estado: "pendente_configuracao",
      error: `Gmail nao configurado: faltam ${[...(cfg.accessToken ? [] : ["GMAIL_ACCESS_TOKEN"]), ...faltam].join(", ")} (secrets no painel do Supabase; docs/GMAIL-REFRESH.md).`,
      faltando: faltam,
    };
  }

  async function chamar(token: string, endpoint: string, options: RequestInit): Promise<Response> {
    return fetchFn(`${GMAIL_API_BASE}${endpoint}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...((options.headers as Record<string, string>) || {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  /** fetchGmail compatível com o uso antigo em email/index.ts. */
  async function fetchGmail(endpoint: string, options: RequestInit = {}): Promise<GmailResultado> {
    const t = await obterToken();
    if (!t.ok || !t.token) {
      return { is401: true, data: null, response: null, estado: t.estado, error: t.error, faltando: t.faltando };
    }
    let response: Response;
    try {
      response = await chamar(t.token, endpoint, options);
    } catch (err: any) {
      return { is401: false, data: null, response: null, estado: "indisponivel",
        error: `Gmail inacessivel (rede/timeout: ${String(err?.name || "erro").slice(0, 40)}). Tente de novo.` };
    }
    if (response.status === 401 && temRefresh(cfg)) {
      // Token revogado/expirado antes do cache: renova e repete UMA vez.
      tokenCache = "";
      tokenExpiraEm = 0;
      const t2 = await obterToken(true);
      if (!t2.ok || !t2.token) {
        return { is401: true, data: null, response: null, estado: t2.estado, error: t2.error, faltando: t2.faltando };
      }
      try {
        response = await chamar(t2.token, endpoint, options);
      } catch (err: any) {
        return { is401: false, data: null, response: null, estado: "indisponivel",
          error: `Gmail inacessivel (rede/timeout: ${String(err?.name || "erro").slice(0, 40)}). Tente de novo.` };
      }
    }
    if (response.status === 401) {
      const faltam = faltandoRefresh(cfg);
      return {
        is401: true,
        data: null,
        response,
        estado: "token_expirado",
        error: faltam.length
          ? `Token do Gmail expirado e refresh nao configurado (faltam: ${faltam.join(", ")}). Ver docs/GMAIL-REFRESH.md.`
          : "Token do Gmail expirado mesmo apos refresh.",
        faltando: faltam,
      };
    }
    let data: any = null;
    try { data = await response.json(); } catch { data = null; }
    if (response.status === 429 || (response.status === 403 &&
        /rateLimitExceeded|userRateLimitExceeded|quota/i.test(JSON.stringify(data?.error ?? "")))) {
      return { is401: false, data, response, estado: "limite_excedido", statusUpstream: response.status,
        retryAfterSegundos: retryAfterSegundos(response, agora()),
        error: "Limite de uso da Gmail API atingido. Espere e tente de novo." };
    }
    return { is401: false, data, response, ...(response.ok ? {} : { statusUpstream: response.status }) };
  }

  return { fetchGmail, obterToken, config: cfg };
}

let padrao: ReturnType<typeof criarClienteGmail> | null = null;
/** Cliente do isolate, lendo os secrets do ambiente uma vez. */
export function clienteGmailPadrao() {
  if (!padrao) padrao = criarClienteGmail(configGmail());
  return padrao;
}

// ---------------------------------------------------------------- envio
// Fallback legítimo do Resend (domínio remetente não verificado bloqueia
// o envio): a MESMA conta Gmail do dono já configurada por secrets
// GMAIL_* (refresh trio) envia via Gmail API. Sem secret novo, sem
// expor valor nenhum. Se o escopo OAuth for só leitura, o Google
// recusa com 403 e quem chama registra o erro honesto dos dois
// provedores — nunca finge envio.

const b64url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const semCrlf = (v: string): string => String(v ?? "").replace(/[\r\n]+/g, " ").trim();

/** Assunto RFC 2047 quando tem acento; ASCII puro vai como está. */
export function assuntoMime(assunto: string): string {
  const limpo = semCrlf(assunto).slice(0, 200);
  // deno-lint-ignore no-control-regex
  if (/^[\x00-\x7F]*$/.test(limpo)) return limpo;
  return `=?UTF-8?B?${b64(new TextEncoder().encode(limpo))}?=`;
}

/** Mensagem RFC 822 em base64url, formato do messages.send do Gmail.
 *  Sem From: o Gmail usa a conta dona do token. */
export function montarRawGmail(opts: { to: string; subject: string; body: string }): string {
  const corpoB64 = b64(new TextEncoder().encode(String(opts.body ?? "")))
    .replace(/(.{76})/g, "$1\r\n");
  const raw = [
    `To: ${semCrlf(opts.to)}`,
    `Subject: ${assuntoMime(opts.subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    corpoB64,
  ].join("\r\n");
  return b64url(new TextEncoder().encode(raw));
}

/** Gmail configurado para tentar enviar? (trio de refresh ou access token) */
export function gmailConfigurado(cfg: GmailConfig = configGmail()): boolean {
  return temRefresh(cfg) || Boolean(cfg.accessToken);
}

export interface EnvioGmailResultado {
  enviado: boolean;
  id?: string;
  motivo?: string;
}

/** Envia pela Gmail API com o cliente dado (testável com fetch mockado). */
export async function enviarGmail(
  cliente: ReturnType<typeof criarClienteGmail>,
  opts: { to: string; subject: string; body: string },
): Promise<EnvioGmailResultado> {
  const r = await cliente.fetchGmail("/messages/send", {
    method: "POST",
    body: JSON.stringify({ raw: montarRawGmail(opts) }),
  });
  if (r.is401 || !r.response || r.estado === "limite_excedido") {
    return { enviado: false, motivo: r.error || "Gmail nao configurado/expirado" };
  }
  if (!r.response.ok) {
    const detalhe = r.data?.error?.message || r.data?.error?.status || `HTTP ${r.response.status}`;
    return { enviado: false, motivo: `Gmail recusou o envio: ${String(detalhe).slice(0, 200)}` };
  }
  return { enviado: true, id: r.data?.id ? String(r.data.id) : undefined };
}
