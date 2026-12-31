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
  /** Presente quando a falha é de configuração/refresh (erro honesto). */
  estado?: "pendente_configuracao" | "token_expirado" | "refresh_falhou";
  error?: string;
  faltando?: string[];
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
  let renovando: Promise<{ ok: boolean; token?: string; erro?: string }> | null = null;

  async function renovar(): Promise<{ ok: boolean; token?: string; erro?: string }> {
    if (renovando) return renovando;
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
          const codigo = typeof data?.error === "string" ? data.error : `http_${res.status}`;
          return { ok: false, erro: codigo };
        }
        tokenCache = String(data.access_token);
        const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
        tokenExpiraEm = agora() + expiresIn * 1000;
        return { ok: true, token: tokenCache };
      } catch (err: any) {
        return { ok: false, erro: `rede: ${String(err?.message || err).slice(0, 120)}` };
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
      return {
        ok: false,
        estado: "refresh_falhou",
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
    let response = await chamar(t.token, endpoint, options);
    if (response.status === 401 && temRefresh(cfg)) {
      // Token revogado/expirado antes do cache: renova e repete UMA vez.
      tokenCache = "";
      tokenExpiraEm = 0;
      const t2 = await obterToken(true);
      if (!t2.ok || !t2.token) {
        return { is401: true, data: null, response: null, estado: t2.estado, error: t2.error, faltando: t2.faltando };
      }
      response = await chamar(t2.token, endpoint, options);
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
    return { is401: false, data, response };
  }

  return { fetchGmail, obterToken, config: cfg };
}

let padrao: ReturnType<typeof criarClienteGmail> | null = null;
/** Cliente do isolate, lendo os secrets do ambiente uma vez. */
export function clienteGmailPadrao() {
  if (!padrao) padrao = criarClienteGmail(configGmail());
  return padrao;
}
