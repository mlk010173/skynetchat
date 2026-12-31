// sessao-invalidacao — regra pura do item 4 (rotação mata sessão antiga).
//
// Quando o código da conta rotaciona (new-code, admin-novo-codigo ou
// rotação pós-uso da recuperação), TODAS as sessões emitidas antes
// morrem: as opacas (acc_sessions.revoked) E os JWT do Supabase Auth.
// O JWT não é revogável no GoTrue (access token vale até expirar), então
// a defesa é: accounts.sessions_invalidated_at marca o instante da
// rotação e toda função que aceita JWT recusa token com iat anterior ou
// igual a esse instante. A RPC invalidar_sessoes_conta (migration
// 20261231080000) também apaga auth.sessions, então o refresh token
// antigo não cunha um access token novo com iat posterior.
//
// iat tem granularidade de segundo: token cunhado no MESMO segundo da
// rotação é recusado (<=). Quem rotaciona e cunha sessão nova na mesma
// requisição (login auth-code pós-recuperação) espera o segundo virar
// antes de cunhar — ver auth-code/index.ts.

/** iat (segundos) do payload do JWT, ou null se ilegível. Só deve ser
 *  usado DEPOIS de o GoTrue validar a assinatura (auth.getUser): aqui
 *  não verificamos assinatura nenhuma. */
export function iatDoJwt(token: string): number | null {
  try {
    const partes = String(token ?? "").split(".");
    if (partes.length !== 3) return null;
    const b64 = partes[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
    const payload = JSON.parse(json) as { iat?: unknown };
    const iat = Number(payload?.iat);
    return Number.isFinite(iat) && iat > 0 ? iat : null;
  } catch {
    return null;
  }
}

const msDe = (valor: unknown): number | null => {
  if (!valor) return null;
  const ms = Date.parse(String(valor));
  return Number.isFinite(ms) ? ms : null;
};

/**
 * O JWT foi emitido antes (ou no mesmo segundo) da invalidação?
 * Sem invalidação registrada: false (nada a recusar). Com invalidação
 * e iat ilegível: true (fail-closed — não dá para provar que é novo).
 */
export function jwtAnteriorAInvalidacao(
  iatSegundos: number | null,
  invalidadoEm: unknown,
): boolean {
  const invalidadoMs = msDe(invalidadoEm);
  if (invalidadoMs === null) return false;
  if (iatSegundos === null) return true;
  return iatSegundos * 1000 <= invalidadoMs;
}

/** Inatividade máxima da sessão opaca: 30 dias sem uso (mesma regra que
 *  functions/auth já aplicava em contaPorToken; as demais funções, via
 *  contaDaSessao, não expiravam nunca). last_used ilegível = expirada
 *  (fail-closed: não dá para provar uso recente). */
export const SESSAO_OPACA_INATIVIDADE_MS = 30 * 24 * 60 * 60 * 1000;

export function sessaoOpacaExpirada(
  ultimoUso: unknown,
  agoraMs: number = Date.now(),
  limiteMs: number = SESSAO_OPACA_INATIVIDADE_MS,
): boolean {
  const usadoMs = msDe(ultimoUso);
  if (usadoMs === null) return true;
  return agoraMs - usadoMs > limiteMs;
}

/** Sessão opaca criada antes (ou no instante) da invalidação morreu,
 *  mesmo se o revoked não tiver sido gravado (defesa em profundidade). */
export function sessaoOpacaAnteriorAInvalidacao(
  criadaEm: unknown,
  invalidadoEm: unknown,
): boolean {
  const invalidadoMs = msDe(invalidadoEm);
  if (invalidadoMs === null) return false;
  const criadaMs = msDe(criadaEm);
  if (criadaMs === null) return true;
  return criadaMs <= invalidadoMs;
}
