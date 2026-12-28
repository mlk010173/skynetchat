// ============================================================================
// SKYNET · segurança de entrada — NÚCLEO PURO (sem rede, sem Deno, sem imports)
// ----------------------------------------------------------------------------
// Validação dos pontos críticos (ação, id, texto, limite), limitador de taxa
// em memória (primeira camada por isolate; o limite persistido continua no
// Postgres via _shared/limite.ts) e detecção de segredo privado em código/
// bundle. A detecção devolve só o TIPO do achado — nunca o valor.
// ============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ehUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v.trim());

/** Id numérico (bigint do PostgREST) ou uuid — os dois formatos de memória. */
export function idValido(v: unknown): v is string | number {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0;
  if (typeof v !== "string") return false;
  const t = v.trim();
  return ehUuid(t) || /^[1-9]\d{0,18}$/.test(t);
}

export interface ResultadoTexto {
  ok: boolean;
  texto: string;
  erro?: string;
}

/** Texto obrigatório/opcional com teto. Não trunca calado: estouro é erro. */
export function validarTexto(
  v: unknown,
  { campo = "texto", min = 1, max = 4000, obrigatorio = true }: {
    campo?: string; min?: number; max?: number; obrigatorio?: boolean;
  } = {},
): ResultadoTexto {
  if (v === null || v === undefined || v === "") {
    return obrigatorio
      ? { ok: false, texto: "", erro: `${campo} é obrigatório` }
      : { ok: true, texto: "" };
  }
  if (typeof v !== "string") return { ok: false, texto: "", erro: `${campo} deve ser texto` };
  const texto = v.trim();
  if (texto.length < min) return { ok: false, texto, erro: `${campo} é curto demais (mín. ${min})` };
  if (texto.length > max) return { ok: false, texto, erro: `${campo} é longo demais (máx. ${max})` };
  // caracteres de controle (exceto \n \t) não têm uso legítimo nestes campos
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(texto)) {
    return { ok: false, texto, erro: `${campo} contém caracteres inválidos` };
  }
  return { ok: true, texto };
}

/** Ação de uma allowlist; fora dela, erro (nunca ecoa a ação recebida). */
export function validarAcao(v: unknown, permitidas: readonly string[], padrao?: string): ResultadoTexto {
  const acao = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!acao && padrao) return { ok: true, texto: padrao };
  if (permitidas.includes(acao)) return { ok: true, texto: acao };
  return { ok: false, texto: "", erro: "Ação não suportada" };
}

/** Inteiro dentro de [min, max]; entrada inválida cai no padrão. */
export function limitarInteiro(v: unknown, padrao: number, min: number, max: number): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  if (!Number.isFinite(n)) return padrao;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** Corpo JSON precisa ser objeto (não array, não primitivo). */
export const ehObjeto = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/* ------------------------------------------------------------- rate limit */

export interface DecisaoLimite {
  permitido: boolean;
  restantes: number;
  /** ms até liberar de novo (0 quando permitido) */
  esperaMs: number;
}

/**
 * Janela fixa em memória, por chave (identidade/IP). É a primeira camada:
 * protege o isolate de rajada sem ida ao banco. NÃO substitui o limite
 * persistido (rate_bater) onde ele já existe — instâncias diferentes não
 * compartilham este mapa, e o relatório da missão registra isso.
 */
export function criarLimitador({ limite, janelaMs, maxChaves = 2000 }: {
  limite: number; janelaMs: number; maxChaves?: number;
}) {
  const janelas = new Map<string, { inicio: number; n: number }>();
  return {
    tentar(chave: string, agora = Date.now()): DecisaoLimite {
      const k = String(chave ?? "").slice(0, 160) || "anonimo";
      let j = janelas.get(k);
      if (!j || agora - j.inicio >= janelaMs) {
        if (janelas.size >= maxChaves) {
          for (const [c, v] of janelas) if (agora - v.inicio >= janelaMs) janelas.delete(c);
          if (janelas.size >= maxChaves) {
            const primeira = janelas.keys().next().value;
            if (primeira !== undefined) janelas.delete(primeira);
          }
        }
        j = { inicio: agora, n: 0 };
        janelas.set(k, j);
      }
      if (j.n >= limite) {
        return { permitido: false, restantes: 0, esperaMs: Math.max(0, j.inicio + janelaMs - agora) };
      }
      j.n += 1;
      return { permitido: true, restantes: limite - j.n, esperaMs: 0 };
    },
    limpar(): void {
      janelas.clear();
    },
  };
}

/* ------------------------------------------------- segredo em código/bundle */

export type TipoSegredo =
  | "chave_privada_pem"
  | "jwt_service_role"
  | "chave_supabase_secret"
  | "token_supabase"
  | "chave_openai"
  | "chave_nvidia"
  | "chave_groq"
  | "token_github"
  | "chave_aws"
  | "chave_google"
  | "token_slack"
  | "atribuicao_segredo";

export interface AchadoSegredo {
  tipo: TipoSegredo;
  /** posição aproximada (índice de caractere), para o teste apontar o arquivo */
  indice: number;
}

/** Decodifica o payload de um JWT sem verificar assinatura (só lê o papel). */
function papelDoJwt(jwt: string): string | null {
  try {
    const parte = jwt.split(".")[1];
    if (!parte) return null;
    const b64 = parte.replace(/-/g, "+").replace(/_/g, "/");
    const json = typeof atob === "function"
      ? atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="))
      : Buffer.from(b64, "base64").toString("utf8");
    const dados = JSON.parse(json);
    return typeof dados?.role === "string" ? dados.role : null;
  } catch {
    return null;
  }
}

const PADROES: [TipoSegredo, RegExp][] = [
  ["chave_privada_pem", /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g],
  ["chave_supabase_secret", /\bsb_secret_[A-Za-z0-9_-]{10,}/g],
  ["token_supabase", /\bsbp_[A-Za-z0-9]{16,}/g],
  ["chave_openai", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g],
  ["chave_nvidia", /\bnvapi-[A-Za-z0-9_-]{16,}/g],
  ["chave_groq", /\bgsk_[A-Za-z0-9_-]{16,}/g],
  ["token_github", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ["chave_aws", /\bAKIA[0-9A-Z]{16}\b/g],
  ["chave_google", /\bAIza[0-9A-Za-z_-]{30,}/g],
  ["token_slack", /\bxox[baprs]-[A-Za-z0-9-]{10,}/g],
  // NOME_SECRETO = "valor-comprido" embutido (a anon key pública não entra:
  // ela é VITE_SUPABASE_ANON_KEY / papel anon, protegida por RLS por design)
  ["atribuicao_segredo",
    /\b(?:SUPABASE_SERVICE_ROLE_KEY|SERVICE_ROLE_KEY|OPENAI_API_KEY|AGENT_TOKEN|AUTH_CODE_PEPPER|CLIENT_SECRET)\b\s*[:=]\s*["'][A-Za-z0-9._\-+/=]{16,}["']/g],
];

/**
 * Varre um texto (código-fonte ou bundle) atrás de segredo PRIVADO.
 * JWT com papel `anon`/`authenticated` NÃO é achado (chave pública do
 * Supabase, protegida por RLS); JWT `service_role` é crítico. Valores de
 * exemplo óbvios (teste/exemplo/placeholder/xxxx) são ignorados para o
 * teste automatizado não gritar com fixture.
 */
export function detectarSegredos(texto: unknown): AchadoSegredo[] {
  const t = String(texto ?? "");
  const achados: AchadoSegredo[] = [];
  const ehExemplo = (trecho: string) =>
    /(teste|exemplo|example|placeholder|fake|dummy|xxxx|1234567890abcdef|abcdefghij)/i.test(trecho);

  for (const m of t.matchAll(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/g)) {
    if (papelDoJwt(m[0]) === "service_role" && !ehExemplo(m[0])) {
      achados.push({ tipo: "jwt_service_role", indice: m.index ?? 0 });
    }
  }
  for (const [tipo, re] of PADROES) {
    for (const m of t.matchAll(re)) {
      if (ehExemplo(m[0])) continue;
      achados.push({ tipo, indice: m.index ?? 0 });
    }
  }
  return achados.sort((a, b) => a.indice - b.indice);
}
