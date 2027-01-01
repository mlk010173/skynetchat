// Sessão do novo login por código secreto (tabela acc_sessions).
// Usada pelas funções que precisam saber quem é a conta sem depender do Supabase Auth.
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  iatDoJwt,
  jwtAnteriorAInvalidacao,
  sessaoOpacaAnteriorAInvalidacao,
  sessaoOpacaExpirada,
} from "./sessao-invalidacao.ts";
import { ehHashTokenSessao, hashTokenSessao, valoresTokenSessao } from "./sessao-token.ts";

export { hashTokenSessao };

export { iatDoJwt, jwtAnteriorAInvalidacao };

export type Conta = {
  id: string;
  tier: string;
  role: string;
  nickname: string | null;
  recovery_email: string | null;
  recovery_email_verified?: boolean;
  auth_user_id?: string | null;
  created_at?: string;
  last_seen?: string | null;
  visits?: number;
};

export const svc = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

/** Devolve a conta dona do token de sessão, ou null. */
export async function contaDaSessao(req: Request): Promise<Conta | null> {
  const token =
    req.headers.get("x-session") ??
    (req.headers.get("authorization")?.match(/^Bearer\s+([0-9a-f]{64})$/i)?.[1]) ??
    "";
  if (!token || token.length < 32) return null;
  const db = svc();
  const valores = await valoresTokenSessao(token);
  const { data: sess } = await db
    .from("acc_sessions")
    .select("token, account_id, revoked, created_at, last_used")
    .in("token", valores)
    .maybeSingle();
  // Migração legada: linha em texto puro vira hash no primeiro uso.
  const tokenGravado = (sess as any)?.token as string | undefined;
  if (sess && tokenGravado && !ehHashTokenSessao(tokenGravado)) {
    await db.from("acc_sessions").update({ token: valores[0] }).eq("token", tokenGravado)
      .then(() => {}, () => {});
  }
  if (!sess || sess.revoked) return null;
  // Mesma expiração por inatividade (30d) de functions/auth: sem isto a
  // sessão opaca valia para sempre nas funções que usam este resolvedor.
  if (sessaoOpacaExpirada((sess as any).last_used)) {
    await db.from("acc_sessions").update({ revoked: true }).in("token", valores)
      .then(() => {}, () => {});
    return null;
  }
  let { data: conta, error: erroConta } = await db
    .from("accounts")
    .select("id, tier, role, nickname, recovery_email, recovery_email_verified, created_at, last_seen, visits, blocked, sessions_invalidated_at, auth_user_id")
    .eq("id", sess.account_id)
    .maybeSingle();
  if (erroConta && /sessions_invalidated_at/.test(erroConta.message)) {
    // Migration 20261231080000 ainda não aplicada: segue sem a coluna
    // (o revoked acima continua valendo).
    ({ data: conta } = await db
      .from("accounts")
      .select("id, tier, role, nickname, recovery_email, recovery_email_verified, created_at, last_seen, visits, blocked, auth_user_id")
      .eq("id", sess.account_id)
      .maybeSingle());
  }
  if (!conta || (conta as any).blocked) return null;
  // Rotação mata também a sessão opaca criada antes dela, mesmo se o
  // revoked não tiver sido gravado (defesa em profundidade, item 4).
  if (sessaoOpacaAnteriorAInvalidacao((sess as any).created_at, (conta as any).sessions_invalidated_at)) {
    await db.from("acc_sessions").update({ revoked: true }).in("token", valores)
      .then(() => {}, () => {});
    return null;
  }
  // Renova last_used no máximo 1x/hora: uso ativo não expira, sem virar
  // uma escrita por requisição.
  const ultimoUsoMs = Date.parse(String((sess as any).last_used ?? ""));
  if (!Number.isFinite(ultimoUsoMs) || Date.now() - ultimoUsoMs > 60 * 60 * 1000) {
    await db.from("acc_sessions")
      .update({ last_used: new Date().toISOString() }).in("token", valores)
      .then(() => {}, () => {});
  }
  return (conta as Conta) ?? null;
}

/** Limite diário de mensagens por plano. */
export const limiteDiario = (tier: string) =>
  tier === "pro" ? 400 : tier === "admin" ? 2000 : 40;

/** Conta dona de um usuário do Supabase Auth (login por e-mail/senha). */
export async function contaPorAuthUserId(
  authUserId: string,
): Promise<{
  id: string;
  tier: string;
  role: string | null;
  bloqueada: boolean;
  sessionsInvalidatedAt: string | null;
} | null> {
  const db = svc();
  let { data, error } = await db
    .from("accounts")
    .select("id, tier, role, blocked, sessions_invalidated_at")
    .eq("auth_user_id", authUserId)
    .maybeSingle();
  if (error && /sessions_invalidated_at/.test(error.message)) {
    ({ data, error } = await db
      .from("accounts")
      .select("id, tier, role, blocked")
      .eq("auth_user_id", authUserId)
      .maybeSingle());
  }
  // Erro de banco NÃO é "sem conta": quem decide acesso precisa saber a
  // diferença para falhar fechado (blocked/invalidação) em vez de liberar
  // como usuário free sem conta. Chamadores de conveniência usam .catch.
  if (error) throw new Error(`contaPorAuthUserId: ${error.message}`);
  if (!data) return null;
  return {
    id: data.id as string,
    tier: (data.tier as string) ?? "free",
    role: (data.role as string) ?? null,
    bloqueada: data.blocked === true,
    sessionsInvalidatedAt: ((data as any).sessions_invalidated_at as string | null) ?? null,
  };
}

/**
 * JWT aceito para a conta? Recusa token emitido antes (ou no mesmo
 * segundo) da última rotação de código. Chamar só depois de o GoTrue
 * validar a assinatura (auth.getUser) — aqui só lemos o iat.
 */
export function jwtAceitoParaConta(
  token: string,
  sessionsInvalidatedAt: unknown,
): boolean {
  return !jwtAnteriorAInvalidacao(iatDoJwt(token), sessionsInvalidatedAt);
}

/**
 * O JWT deve ser recusado para este usuário? True quando a conta
 * rotacionou depois da emissão (iat), quando a conta está BLOQUEADA
 * (antes, conversations/crm/lembretes/permissoes/automations-run e o
 * get_code aceitavam JWT de conta bloqueada) ou quando o lookup falha
 * (fail-closed). Sem conta vinculada não há rotação nem bloqueio: false.
 */
export async function jwtInvalidadoParaAuthUser(
  token: string,
  authUserId: string,
): Promise<boolean> {
  let dono;
  try {
    dono = await contaPorAuthUserId(authUserId);
  } catch (e) {
    console.error("[sessao] jwtInvalidadoParaAuthUser", (e as Error).message);
    return true;
  }
  if (!dono) return false;
  if (dono.bloqueada) return true;
  return !jwtAceitoParaConta(token, dono.sessionsInvalidatedAt);
}

/**
 * Invalida TODAS as sessões da conta na rotação de código: marca
 * sessions_invalidated_at, revoga as opacas e apaga auth.sessions
 * (refresh token morre) numa transação só (RPC da migration
 * 20261231080000). Sem a migration, degrada para revogar as opacas —
 * comportamento antigo, nunca quebra a rotação. Devolve o instante da
 * invalidação (ISO) ou null.
 */
export async function invalidarSessoesDaConta(
  accountId: string,
  // deno-lint-ignore no-explicit-any
  db: any = svc(),
): Promise<string | null> {
  try {
    const { data, error } = await db.rpc("invalidar_sessoes_conta", {
      p_account_id: accountId,
    });
    if (!error && data) return String(data);
    if (error) console.error("[sessao] invalidar_sessoes_conta", error.message);
  } catch (e) {
    console.error("[sessao] invalidar_sessoes_conta", (e as Error).message);
  }
  await db.from("acc_sessions").update({ revoked: true })
    .eq("account_id", accountId).then(() => {}, () => {});
  return null;
}

/**
 * Soma 1 no uso do dia e diz se ainda pode conversar.
 * Atômico (RPC acc_consumir_mensagem) e fail-closed: se o banco não responder,
 * a mensagem é negada em vez de liberada de graça.
 */
export async function consumirMensagem(accountId: string, tier: string) {
  const db = svc();
  const dia = new Date().toISOString().slice(0, 10);
  const limite = limiteDiario(tier);
  const { data, error } = await db.rpc("acc_consumir_mensagem", {
    p_account_id: accountId,
    p_dia: dia,
    p_limite: limite,
  });
  if (error || typeof data !== "number") {
    console.error("[acc_uso] falha ao contabilizar", {
      account_id: accountId,
      dia,
      erro: error?.message ?? "resposta inesperada",
    });
    return { pode: false, usado: limite, limite };
  }
  return { pode: data <= limite, usado: data, limite };
}

/** Memórias da conta formatadas para entrar no prompt do sistema. */
export async function memoriasDaConta(accountId: string, limite = 20): Promise<string[]> {
  const db = svc();
  const { data } = await db
    .from("acc_memory")
    .select("chave, valor, tipo")
    .eq("account_id", accountId)
    .order("updated_at", { ascending: false })
    .limit(limite);
  return (data ?? []).map((m: { chave: string; valor: string; tipo: string }) =>
    `${m.chave}: ${m.valor}`.slice(0, 300)
  );
}
