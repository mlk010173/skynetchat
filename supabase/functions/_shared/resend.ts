// resend.ts — provedor 1 do e-mail transacional (recuperação/código).
// Isolado de auth/index.ts para ser testável com fetch mockado.
// Regras: timeout curto (nunca pendura a function), Idempotency-Key
// estável por linha do email_outbox (retry não duplica), erro honesto
// com status HTTP e Retry-After, e NUNCA a chave no erro/log.
// Sem APIs do Deno: roda na Edge Function e nos testes Node.

export interface EnvioResendResultado {
  enviado: boolean;
  id?: string;
  motivo?: string;
  statusUpstream?: number;
  retryAfterSegundos?: number;
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;

/** Extrai o e-mail de "Nome <a@b.com>" ou "a@b.com"; null se inválido. */
function emailDe(valor: unknown): string | null {
  const s = String(valor ?? "").trim();
  if (!s) return null;
  const m = s.match(/<([^<>]+)>\s*$/);
  const email = (m ? m[1] : s).trim().toLowerCase();
  return EMAIL_RE.test(email) ? email : null;
}

/**
 * Remetente transacional SEM default de domínio de terceiro (P0
 * 2027-01-01): antes caía para um endereço de domínio
 * que não é do dono — quando MAIL_FROM/RESEND_FROM faltavam. Sem remetente
 * configurado e válido, devolve null e o chamador registra erro honesto
 * (e tenta o próximo provedor), nunca inventa remetente.
 */
export function resolverRemetente(env: {
  MAIL_FROM?: string | null;
  RESEND_FROM?: string | null;
}): string | null {
  for (const bruto of [env.MAIL_FROM, env.RESEND_FROM]) {
    const s = String(bruto ?? "").trim();
    if (s && emailDe(s)) return s;
  }
  return null;
}

/**
 * Destino do suporte SEM default (idem): sem MAIL_SUPPORT válido,
 * devolve null e a ação responde erro honesto — a mensagem do usuário
 * (com e-mail e conta) nunca vai para caixa de terceiro por omissão.
 */
export function resolverDestinoSuporte(env: {
  MAIL_SUPPORT?: string | null;
}): string | null {
  return emailDe(env.MAIL_SUPPORT);
}

export async function enviarResend(
  fetchFn: typeof fetch,
  opts: {
    apiKey: string;
    from: string;
    to: string;
    subject: string;
    body: string;
    idempotencyKey?: string;
    timeoutMs?: number;
  },
): Promise<EnvioResendResultado> {
  if (!opts.apiKey.trim()) return { enviado: false, motivo: "Resend: RESEND_API_KEY ausente" };
  let r: Response;
  try {
    r = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        "Content-Type": "application/json",
        ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey.slice(0, 256) } : {}),
      },
      body: JSON.stringify({ from: opts.from, to: [opts.to], subject: opts.subject, text: opts.body }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch (err: any) {
    return { enviado: false, motivo: `Resend: rede/timeout (${String(err?.name || "erro").slice(0, 40)})` };
  }
  const dados: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const detalhe = String(dados?.message ?? dados?.name ?? "").slice(0, 160);
    const ra = r.headers.get("retry-after")?.trim();
    const raN = ra ? Number(ra) : NaN;
    return {
      enviado: false,
      statusUpstream: r.status,
      ...(Number.isFinite(raN) && raN >= 0
        ? { retryAfterSegundos: Math.min(Math.ceil(raN), 3600) }
        : {}),
      motivo: `Resend: HTTP ${r.status}${detalhe ? ` ${detalhe}` : ""}` +
        (r.status === 429 ? " (limite de envio do provedor)" : ""),
    };
  }
  return { enviado: true, id: dados?.id ? String(dados.id) : undefined };
}
