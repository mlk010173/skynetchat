// Edge Function: auth — contas por código secreto + recuperação por e-mail.
// Tudo que o app chama de /api/access-code, /api/session, /api/recovery/*,
// /api/security/new-code e /api/support cai aqui (via ponte no frontend).
//
// Segurança:
//  - código de 12 dígitos guardado em AES-256-GCM (chave no secret CODE_ENC_KEY);
//  - sessão = token opaco de 32 bytes, revogável;
//  - e-mail sai por fila com limite de 5/dia POR CONTA e teto global de 200/dia;
//  - respostas de recuperação são sempre neutras (não revelam se o e-mail existe).
import { createClient } from "npm:@supabase/supabase-js@2";
import bcrypt from "npm:bcryptjs@2.4.3";
import { liberar, ipDe, respostaLimite } from "../_shared/limite.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import {
  firestoreAtivo,
  firestoreContar,
  firestoreGravar,
  turnstileAtivo,
  turnstileValidar,
} from "../_shared/firebase.ts";
import {
  decidirTrocaEmail,
  formatarCodigo12,
  respostaConfirmacaoEmail,
  respostaErroConfirmacaoEmail,
  respostaMudancaAdmin,
  rotacaoPendente,
  validarMudancaAdmin,
} from "../_shared/recuperacao-adm.ts";
import {
  hashTokenSessao,
  invalidarSessoesDaConta,
  jwtAceitoParaConta,
} from "../_shared/sessao.ts";
import { ehHashTokenSessao, valoresTokenSessao } from "../_shared/sessao-token.ts";
import { sessaoOpacaAnteriorAInvalidacao } from "../_shared/sessao-invalidacao.ts";
import {
  clienteGmailPadrao,
  enviarGmail,
  gmailConfigurado,
} from "../_shared/gmail.ts";
import { enviarResend, resolverDestinoSuporte, resolverRemetente } from "../_shared/resend.ts";
import { detectarSensivel } from "../_shared/memoria.ts";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-session",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", ...extra },
  });

const db = () =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

// ---------- AES-256-GCM ----------
let chaveCache: CryptoKey | null = null;
async function chave(): Promise<CryptoKey> {
  if (chaveCache) return chaveCache;
  const raw = Deno.env.get("CODE_ENC_KEY") ?? "";
  if (!raw) throw new Error("CODE_ENC_KEY ausente");
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  chaveCache = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  return chaveCache;
}
const b64 = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))));

async function cifrar(texto: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await chave(), new TextEncoder().encode(texto));
  return `v1:${b64(iv)}:${b64(ct)}`;
}
async function decifrar(pacote: string): Promise<string> {
  const [, ivB64, ctB64] = pacote.split(":");
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const ct = Uint8Array.from(atob(ctB64), (c) => c.charCodeAt(0));
  const claro = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await chave(), ct);
  return new TextDecoder().decode(claro);
}

// ---------- código e sessão ----------
function novoCodigo(): string {
  const d = crypto.getRandomValues(new Uint8Array(12)).slice(0, 12);
  const n = Array.from(d, (x) => (x % 10).toString()).join("");
  return `${n.slice(0, 4)}-${n.slice(4, 8)}-${n.slice(8, 12)}`;
}
const normaliza = (c: string) => String(c ?? "").replace(/\D/g, "");

function novoCodigoVerificacao(): string {
  const limite = Math.floor(0x100000000 / 100000000) * 100000000;
  const buf = new Uint32Array(1);
  do { crypto.getRandomValues(buf); } while (buf[0] >= limite);
  return String(buf[0] % 100000000).padStart(8, "0");
}

async function hashCodigoVerificacao(accountId: string, email: string, codigo: string): Promise<string> {
  const pepper = Deno.env.get("CODE_ENC_KEY") ?? "";
  if (!pepper) throw new Error("CODE_ENC_KEY ausente");
  const input = `${accountId}|${email.toLowerCase()}|${normaliza(codigo)}|${pepper}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function liberarVerificacaoEstrita(
  svc: ReturnType<typeof db>, chave: string, limite: number, janela: "minute" | "hour" | "day",
): Promise<boolean> {
  try {
    const { data, error } = await svc.rpc("rate_bater", { p_chave: chave, p_janela: janela });
    return !error && typeof data === "number" && data <= limite;
  } catch {
    return false;
  }
}
function novoToken(): string {
  return b64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, "").slice(0, 43);
}

async function contaPorToken(svc: ReturnType<typeof db>, token: string | null) {
  if (!token) return null;
  const valores = await valoresTokenSessao(token);
  const { data, error } = await svc.from("acc_sessions").select("token, account_id, revoked, last_used, created_at").in("token", valores).maybeSingle();
  if (data && !ehHashTokenSessao((data as any).token)) {
    await svc.from("acc_sessions").update({ token: valores[0] }).eq("token", (data as any).token).then(() => {}, () => {});
  }
  if (error || !data || data.revoked) return null;
  const lastUsedMs = Date.parse(String(data.last_used ?? ""));
  if (!Number.isFinite(lastUsedMs) || Date.now() - lastUsedMs > 30 * 24 * 60 * 60 * 1000) {
    await svc.from("acc_sessions").update({ revoked: true }).in("token", valores);
    return null;
  }
  const { data: conta } = await svc.from("accounts").select("*").eq("id", data.account_id).maybeSingle();
  if (!conta || conta.blocked) return null;
  // Item 4: sessão opaca emitida antes da rotação não vale, mesmo sem revoked.
  if (sessaoOpacaAnteriorAInvalidacao(data.created_at, conta.sessions_invalidated_at)) {
    await svc.from("acc_sessions").update({ revoked: true }).in("token", valores);
    return null;
  }
  await svc.from("acc_sessions").update({ last_used: new Date().toISOString() }).in("token", valores);
  return conta;
}

/** Resolve a conta aceitando a sessão opaca (x-session) ou o JWT do Supabase (Authorization). */
async function contaDaRequisicao(
  svc: ReturnType<typeof db>,
  req: Request,
): Promise<Record<string, any> | null> {
  const opaco = req.headers.get("x-session");
  if (opaco) return await contaPorToken(svc, opaco);
  const authz = req.headers.get("authorization") ?? "";
  const jwt = authz.replace(/^Bearer\s+/i, "").trim();
  if (jwt.split(".").length !== 3) return null;
  const base = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const r = await fetch(base + "/auth/v1/user", {
    headers: { apikey: chave, Authorization: "Bearer " + jwt },
  });
  if (!r.ok) return null;
  const user = await r.json().catch(() => null) as { id?: string } | null;
  if (!user?.id) return null;
  const { data: existente } = await svc.from("accounts").select("*").eq("auth_user_id", user.id).maybeSingle();
  if (existente) {
    if (existente.blocked) return null;
    // Item 4: JWT emitido antes da rotação de código não é mais sessão.
    if (!jwtAceitoParaConta(jwt, existente.sessions_invalidated_at)) return null;
    return existente;
  }
  // Conta nova vinculada ao JWT: adota o código que já entra pelo
  // auth-code (se houver) em vez de inventar outro — os dois cofres
  // (accounts/auth_codes) nascem sincronizados e nenhum login quebra.
  const codigoLogin = await decifrarCodigoLogin(svc, user.id);
  const codigoNovo = codigoLogin ?? normaliza(novoCodigo());
  const { data: criada, error: erroInsert } = await svc.from("accounts")
    .insert({
      auth_user_id: user.id,
      tier: "free",
      code_enc: await cifrar(codigoNovo),
      code_hint: codigoNovo.slice(-4),
      recovery_email_verified: false,
    })
    .select("*").single();
  if (erroInsert) {
    const { data: corrida } = await svc.from("accounts").select("*").eq("auth_user_id", user.id).maybeSingle();
    return corrida && !corrida.blocked ? corrida : null;
  }
  if (criada && !codigoLogin) {
    // Sem código prévio (ex.: cadastro e-mail/senha): espelha o novo em
    // auth_codes para ele também entrar pela tela de código. Fail-soft:
    // se falhar, a conta segue válida e a recuperação sincroniza depois.
    await sincronizarCodigoLogin(svc, criada, codigoNovo).catch(() => false);
  }
  return criada ?? null;
}

const publico = (c: Record<string, unknown>, pendingRecoveryEmail: string | null = null) => ({
  id: c.id,
  tier: c.tier,
  role: (c.role as string) ?? "user",
  nickname: (c.nickname as string) ?? null,
  recoveryEmail: c.recovery_email ?? null,
  recoveryEmailVerified: c.recovery_email_verified === true,
  // E-mail novo aguardando o código de 8 dígitos: o atual continua
  // valendo (verificado ou não) até a confirmação trocar de verdade.
  pendingRecoveryEmail,
  codeHint: c.code_hint ?? null,
  createdAt: c.created_at,
});

// ---------- e-mail (fila + limite diário) ----------
const LIMITE_DIA_CONTA = 5;   // por conta (ou por destinatário, quando não há conta)
const TETO_GLOBAL_DIA = 200;  // proteção do domínio: nunca mais que isso no dia inteiro

async function enviarEmail(
  svc: ReturnType<typeof db>,
  opts: { accountId?: string | null; to: string; subject: string; body: string; kind: string },
) {
  const inicioDia = new Date();
  inicioDia.setUTCHours(0, 0, 0, 0);

  // limite individual: conta a conta (antes era o projeto inteiro, o que travava todo mundo)
  let daConta = svc
    .from("email_outbox")
    .select("id", { count: "exact", head: true })
    .gte("created_at", inicioDia.toISOString());
  daConta = opts.accountId ? daConta.eq("account_id", opts.accountId) : daConta.eq("to_email", opts.to);
  const { count: usadosConta, error: erroConta } = await daConta;

  const { count: usadosGlobais, error: erroGlobal } = await svc
    .from("email_outbox")
    .select("id", { count: "exact", head: true })
    .gte("created_at", inicioDia.toISOString());

  // Contagem falhou = não dá p/ provar que está dentro da cota:
  // falha fechado (antes null virava 0 e a cota era furada em silêncio).
  if (erroConta || erroGlobal || usadosConta == null || usadosGlobais == null) {
    return { enviado: false, motivo: "fila de e-mail indisponivel (contagem de cota falhou); tente de novo" };
  }
  const estourouConta = usadosConta >= LIMITE_DIA_CONTA;
  const estourou = estourouConta || usadosGlobais >= TETO_GLOBAL_DIA;

  const { data: linha } = await svc.from("email_outbox").insert({
    account_id: opts.accountId ?? null,
    to_email: opts.to,
    subject: opts.subject,
    // Corpo NUNCA persiste: contém código de acesso/verificação ou texto
    // do usuário. Outbox guarda só metadado p/ cota/auditoria.
    body: "[corpo omitido: não persistimos código nem texto do e-mail]",
    kind: opts.kind,
    status: estourou ? "blocked_quota" : "queued",
  }).select("id").single();

  if (!linha?.id) return { enviado: false, motivo: "fila de e-mail indisponivel (outbox nao gravou); nada foi enviado" };
  if (estourou) return { enviado: false, motivo: estourouConta
    ? "limite diario de 5 e-mails atingido para esta conta"
    : "limite diario global de e-mails atingido; tente amanha", id: linha.id };

  // Provedor 1: Resend. Domínio remetente não verificado bloqueia aqui
  // (403 do Resend) — nesse caso, e também sem RESEND_API_KEY, cai para
  // o provedor 2: Gmail do dono pelos secrets GMAIL_* já existentes
  // (refresh trio; nenhum segredo novo nem exposto). Se os dois
  // recusarem, o erro dos dois fica gravado e volta no motivo — a
  // entrega nunca é fingida.
  const erros: string[] = [];
  // Sem default de domínio de terceiro: sem MAIL_FROM/RESEND_FROM válido
  // o Resend nem é tentado (erro honesto abaixo) e o Gmail assume.
  const remetente = resolverRemetente({
    MAIL_FROM: Deno.env.get("MAIL_FROM"),
    RESEND_FROM: Deno.env.get("RESEND_FROM"),
  });
  const viaResend = remetente
    ? await enviarResend(fetch, {
      apiKey: Deno.env.get("RESEND_API_KEY") ?? "",
      from: remetente,
      to: opts.to, subject: opts.subject, body: opts.body,
      idempotencyKey: `email_outbox:${linha.id}`,
    })
    : { enviado: false, motivo: "Resend: MAIL_FROM/RESEND_FROM ausente ou invalido (sem remetente padrao)" };
  if (viaResend.enviado) {
    await svc.from("email_outbox").update({
      status: "sent",
      provider_id: viaResend.id ? `resend:${viaResend.id}` : null,
      sent_at: new Date().toISOString(),
    }).eq("id", linha.id);
    return { enviado: true, id: linha.id, provedor: "resend" };
  }
  erros.push(viaResend.motivo ?? "Resend: envio recusado");

  if (gmailConfigurado()) {
    const viaGmail = await enviarGmail(clienteGmailPadrao(), {
      to: opts.to, subject: opts.subject, body: opts.body,
    }).catch((e) => ({ enviado: false, motivo: `Gmail: ${(e as Error).message}` }));
    if (viaGmail.enviado) {
      await svc.from("email_outbox").update({
        status: "sent",
        provider_id: viaGmail.id ? `gmail:${viaGmail.id}` : "gmail",
        sent_at: new Date().toISOString(),
        error: erros.length ? erros.join(" | ") : null,
      }).eq("id", linha.id);
      return { enviado: true, id: linha.id, provedor: "gmail" };
    }
    erros.push(viaGmail.motivo ?? "Gmail: envio recusado");
  } else {
    erros.push("Gmail: secrets GMAIL_* nao configurados");
  }

  const motivo = erros.join(" | ");
  await svc.from("email_outbox").update({ status: "failed", error: motivo.slice(0, 500) }).eq("id", linha.id);
  return { enviado: false, motivo, id: linha.id };
}

function corpoRecuperacao(codigo: string, email: string, recuperacao = false) {
  return [
    "Seu código de acesso ao SKYNETchat",
    "",
    codigo,
    "",
    `Use este código para entrar na conta ligada a ${email}.`,
    ...(recuperacao
      ? [
        "Atenção: este código vale para UMA entrada. Ao entrar com ele,",
        "ele deixa de valer e um código novo é gerado, mostrado na tela",
        "e enviado para este e-mail. Guarde o código novo.",
      ]
      : ["Guarde com cuidado: quem tiver o código entra na conta."]),
    "",
    "Se não foi você que pediu, ignore esta mensagem.",
    "",
    "SKYNETchat · E2E | AES-256 | ZERO-TRUST",
  ].join("\n");
}


// Sincroniza o código de accounts para auth_codes (cofre do login por código).
// Sem isso, código recuperado/gerado aqui não entrava no login (bug 2026-12-31).
async function sincronizarCodigoLogin(svc: ReturnType<typeof db>, conta: Record<string, any>, codigo12: string) {
  const uid = conta.auth_user_id; if (!uid) return true; // conta só-código entra por accounts
  const pepper = Deno.env.get("AUTH_CODE_PEPPER") ?? ""; if (!pepper) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(codigo12));
  const lookup = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await crypto.subtle.importKey("raw", enc.encode(pepper).slice(0, 32), "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, enc.encode(codigo12)));
  const out = new Uint8Array(iv.length + ct.length); out.set(iv); out.set(ct, iv.length);
  const codeEnc = btoa(String.fromCharCode(...out));
  const { data: existente } = await svc.from("auth_codes").select("id,email,recovery_email").eq("user_id", uid).maybeSingle();
  let email = existente?.email as string | undefined;
  if (!email) { const { data } = await svc.auth.admin.getUserById(uid); email = data?.user?.email ?? undefined; }
  if (!email) return false;
  const dados = { user_id: uid, email, code_hash: bcrypt.hashSync(codigo12, 10), code_lookup: lookup, code_enc: codeEnc, recovery_email: conta.recovery_email ?? existente?.recovery_email ?? null };
  const { error } = existente
    ? await svc.from("auth_codes").update(dados).eq("id", existente.id)
    : await svc.from("auth_codes").insert(dados);
  return !error;
}

/** Código que hoje entra pelo auth-code (cofre auth_codes), se houver. */
async function decifrarCodigoLogin(svc: ReturnType<typeof db>, authUserId: string): Promise<string | null> {
  const pepper = Deno.env.get("AUTH_CODE_PEPPER") ?? "";
  if (!pepper || !authUserId) return null;
  try {
    const { data: row } = await svc.from("auth_codes").select("code_enc").eq("user_id", authUserId).maybeSingle();
    if (!row?.code_enc) return null;
    const raw = Uint8Array.from(atob(String(row.code_enc)), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(pepper).slice(0, 32), "AES-GCM", false, ["decrypt"],
    );
    const claro = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, raw.slice(12));
    const codigo = normaliza(new TextDecoder().decode(claro));
    return codigo.length === 12 ? codigo : null;
  } catch {
    return null;
  }
}

/**
 * Troca o código da conta nos DOIS cofres (accounts + auth_codes).
 * Ordem: auth_codes primeiro (é o login da tela); se accounts falhar,
 * desfaz auth_codes de volta ao código antigo. Qualquer falha retorna
 * null com o código antigo ainda valendo — nunca deixa a conta trancada
 * nem os cofres divergindo em silêncio. Também limpa a rotação pendente
 * (código novo gerado por outro caminho supersede a recuperação).
 */
async function trocarCodigo(svc: ReturnType<typeof db>, conta: Record<string, any>): Promise<string | null> {
  let codigoAntigo: string | null = null;
  try { codigoAntigo = normaliza(await decifrar(String(conta.code_enc))); } catch { /* sem antigo legível */ }
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const novo = normaliza(novoCodigo());
    if (novo === codigoAntigo) continue;
    if (!(await sincronizarCodigoLogin(svc, conta, novo))) continue;
    const dadosConta: Record<string, unknown> = {
      code_enc: await cifrar(novo),
      code_hint: novo.slice(-4),
      code_recovery_pending_at: null,
      updated_at: new Date().toISOString(),
    };
    let { data: alt, error } = await svc.from("accounts").update(dadosConta).eq("id", conta.id).select("id");
    if (error && /code_recovery_pending_at/.test(error.message)) {
      // Migration 20261231060000 ainda não aplicada: troca sem a coluna
      // nova em vez de quebrar o new-code que já funcionava.
      delete dadosConta.code_recovery_pending_at;
      ({ data: alt, error } = await svc.from("accounts").update(dadosConta).eq("id", conta.id).select("id"));
    }
    if (!error && alt?.length) {
      // Item 4: código novo = sessões antigas mortas (opacas revogadas,
      // JWT pré-rotação recusado por iat, refresh apagado). Quem chamou
      // e vai cunhar sessão nova faz isso DEPOIS daqui.
      await invalidarSessoesDaConta(String(conta.id), svc);
      return formatarCodigo12(novo);
    }
    // accounts não trocou: volta auth_codes ao código antigo (se legível).
    if (codigoAntigo) await sincronizarCodigoLogin(svc, conta, codigoAntigo).catch(() => false);
    return null;
  }
  return null;
}

/**
 * Rotação pós-uso: se um e-mail de recuperação foi enviado e este é o
 * primeiro login desde então, reivindica a pendência (claim atômico —
 * só um login rotaciona) e troca o código. Retorna o código NOVO
 * formatado, ou null se não havia pendência / a troca falhou (nesse
 * caso a pendência é restaurada e o login segue com o código usado:
 * rotação nunca quebra o login).
 */
async function rotacionarSeRecuperacaoPendente(
  svc: ReturnType<typeof db>, conta: Record<string, any>,
): Promise<string | null> {
  if (!rotacaoPendente(conta.code_recovery_pending_at)) return null;
  let reivindicado: string | null = null;
  try {
    const { data, error } = await svc.rpc("reivindicar_rotacao_recuperacao", { p_account_id: conta.id });
    if (error || !data) return null; // sem migration/outro login já rotacionou
    reivindicado = String(data);
  } catch {
    return null;
  }
  const novo = await trocarCodigo(svc, conta).catch(() => null);
  if (novo) return novo;
  await svc.from("accounts")
    .update({ code_recovery_pending_at: reivindicado })
    .eq("id", conta.id).is("code_recovery_pending_at", null)
    .then(() => {}, () => {});
  return null;
}

/** Avisa o código novo no e-mail verificado (respaldo se a tela fechar). */
async function avisarCodigoNovo(svc: ReturnType<typeof db>, conta: Record<string, any>, codigoFormatado: string) {
  if (!conta.recovery_email || conta.recovery_email_verified !== true) return;
  await enviarEmail(svc, {
    accountId: conta.id,
    to: conta.recovery_email,
    subject: "Novo código de acesso ao SKYNETchat",
    body: [
      "Você entrou com o código de recuperação, então ele deixou de valer.",
      "",
      "Seu código novo de acesso ao SKYNETchat",
      "",
      codigoFormatado,
      "",
      "Guarde com cuidado: quem tiver o código entra na conta.",
      "",
      "SKYNETchat · E2E | AES-256 | ZERO-TRUST",
    ].join("\n"),
    kind: "new_code",
  }).catch(() => null);
}

// ---------- ações ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  const url = new URL(req.url);
  const acao = (url.searchParams.get("action") ?? "").trim();
  const svc = db();
  const token = req.headers.get("x-session");
  let corpo: Record<string, unknown> = {};
  if (req.method !== "GET") {
    try {
      corpo = await req.json();
    } catch { /* corpo vazio é válido */ }
  }

  const ESCRITAS = new Set(["logout","access-code","login","recovery-request","recovery-email","recovery-email-verify","new-code","support","memory-save","memory-forget","admin-set-tier","admin-set-role","admin-novo-codigo","apikey-new","apikey-revoke"]);
  if (ESCRITAS.has(acao) && req.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
  // Manutenção: cadastro/alterações de não-admin 503. login, logout e
  // recovery-request passam SEMPRE (admin nunca trancado fora: entra
  // e desliga a manutenção — break-glass). Ações admin-* passam pelo
  // bypass de admin calculado no guard.
  if (ESCRITAS.has(acao) && !["login", "logout", "recovery-request"].includes(acao)) {
    const bloqueioManut = await guardManutencao(req, { cors: CORS });
    if (bloqueioManut) return bloqueioManut;
  }
  try {
    // ---- sessão atual ----
    if (acao === "session" && req.method === "GET") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ error: "unauthorized" }, 401);
      const { data: pendente } = await svc.from("recovery_email_verifications")
        .select("email, expires_at").eq("account_id", conta.id).is("consumed_at", null)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      const pendingEmail = pendente && Date.parse(String(pendente.expires_at)) > Date.now()
        ? String(pendente.email) : null;
      return json({ ok: true, user: publico(conta, pendingEmail) });
    }

    // ---- sair ----
    if (acao === "logout") {
      if (token) await svc.from("acc_sessions").update({ revoked: true }).in("token", valores);
      return json({ ok: true });
    }

    // ---- cadastro: gera a conta e devolve o código uma única vez ----
    if (acao === "access-code") {
      if (!(await liberar("acesso:" + ipDe(req), 5, "hour"))) return respostaLimite(CORS);
      const ipCliente = ipDe(req);
      const captcha = await turnstileValidar(String(corpo.turnstileToken ?? corpo.cfToken ?? ""), ipCliente);
      if (!captcha.ok) return json({ ok: false, error: "Verificação de segurança falhou. Recarregue e tente de novo." }, 403);

      const codigo = novoCodigo();
      const enc = await cifrar(normaliza(codigo));
      const { data: conta, error } = await svc.from("accounts").insert({
        code_enc: enc,
        code_hint: normaliza(codigo).slice(-4),
        tier: "free",
      }).select("*").single();
      if (error) return json({ error: error.message }, 500);

      const sess = novoToken();
      const { error: erroSessao } = await svc.from("acc_sessions").insert({
        token: await hashTokenSessao(sess), // banco guarda só o hash
        account_id: conta.id,
        ua: (req.headers.get("user-agent") ?? "").slice(0, 200),
      });
      if (erroSessao) {
        // Código ainda não foi entregue: apaga a conta órfã em vez de
        // devolver código+sessão morta.
        await svc.from("accounts").delete().eq("id", conta.id).then(() => {}, () => {});
        return json({ ok: false, error: "Não foi possível criar a conta agora. Tente novamente." }, 500);
      }
      // espelho opcional no Firestore (silencioso se o Firebase não estiver configurado)
      await firestoreGravar("accounts", conta.id, {
        code_hint: normaliza(codigo).slice(-4),
        tier: String(conta.tier ?? "free"),
        created_at: String(conta.created_at ?? new Date().toISOString()),
        source: "skynetchat",
      });

      return json({
        ok: true,
        firestore: firestoreAtivo(),
        code: codigo,
        account: publico(conta),
        session: sess,
        termsAccepted: !!corpo.termsAccepted,
        ageConfirmed: !!corpo.ageConfirmed,
      });
    }

    // ---- login por código ----
    if (acao === "login") {
      if (!(await liberar("login:" + ipDe(req), 30, "hour"))) return respostaLimite(CORS);
      const digitado = normaliza(String(corpo.code ?? ""));
      if (digitado.length !== 12) return json({ ok: false, error: "Código incompleto: são 12 dígitos." }, 400);

      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "0.0.0.0";
      await svc.from("auth_attempts").insert({ ip, code: digitado.slice(-4), ok: false }).then(() => {}, () => {});

      // filtra pelo sufixo (code_hint) para não decifrar a base inteira a cada tentativa
      const sufixo = digitado.slice(-4);
      const { data: contas } = await svc.from("accounts").select("*").eq("blocked", false)
        .or(`code_hint.eq.${sufixo},code_hint.is.null`).limit(300);
      let alvo: Record<string, unknown> | null = null;
      for (const c of contas ?? []) {
        try {
          if ((await decifrar(String(c.code_enc))) === digitado) { alvo = c; break; }
        } catch { /* pacote inválido, segue */ }
      }
      if (!alvo) return json({ ok: false, error: "Código não encontrado. Confira os 12 dígitos." }, 404);

      // Código que veio por e-mail de recuperação morre neste uso: gera
      // um novo sincronizado (accounts+auth_codes) e devolve na resposta
      // (+ respaldo por e-mail). Falha na rotação NÃO bloqueia o login.
      const codigoRotacionado = await rotacionarSeRecuperacaoPendente(svc, alvo as Record<string, any>);
      if (codigoRotacionado) {
        await svc.from("acc_sessions").update({ revoked: true }).eq("account_id", alvo.id);
        await avisarCodigoNovo(svc, alvo as Record<string, any>, codigoRotacionado);
        alvo = { ...alvo, code_hint: normaliza(codigoRotacionado).slice(-4), code_recovery_pending_at: null };
      }

      const sess = novoToken();
      const { error: erroSessao } = await svc.from("acc_sessions").insert({
        token: await hashTokenSessao(sess), // banco guarda só o hash
        account_id: alvo.id,
        ua: (req.headers.get("user-agent") ?? "").slice(0, 200),
      });
      if (erroSessao) {
        return json({ ok: false, error: "Não foi possível iniciar a sessão agora. Tente novamente." }, 500);
      }
      await svc.from("accounts").update({
        last_seen: new Date().toISOString(),
        visits: Number(alvo.visits ?? 0) + 1,
      }).eq("id", alvo.id);
      await firestoreGravar("accounts", String(alvo.id), {
        last_seen: new Date().toISOString(),
        tier: String(alvo.tier ?? "free"),
      });
      let final = alvo;
      const emailsAdmin = (Deno.env.get("ADMIN_EMAILS") ?? "")
        .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
      const emailDaConta = String(alvo.recovery_email ?? "").toLowerCase();
      if (alvo.recovery_email_verified === true && emailsAdmin.includes(emailDaConta) && alvo.role !== "admin") {
        await svc.from("accounts").update({ role: "admin" }).eq("id", alvo.id);
        final = { ...alvo, role: "admin" };
      }
      return json({
        ok: true,
        user: publico(final),
        session: sess,
        ...(codigoRotacionado
          ? { codeRotated: true, newCode: codigoRotacionado, aviso: "O código de recuperação deixou de valer. Guarde o código novo." }
          : {}),
      });
    }

    // ---- recuperação: pede o código por e-mail ----
    if (acao === "recovery-request") {
      if (!(await liberar("recuperar:" + ipDe(req), 5, "hour"))) return respostaLimite(CORS);
      const email = String(corpo.email ?? "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) {
        return json({ ok: false, error: "Digite um e-mail válido." }, 400);
      }
      const { data: conta } = await svc.from("accounts")
        .select("*").eq("recovery_email", email).limit(1).maybeSingle();

      // resposta neutra: não conta se o e-mail existe
      if (!conta || conta.recovery_email_verified !== true) return json({ ok: true, aviso: "Se este e-mail estiver cadastrado e verificado, o código chega em instantes." });

      // Código a enviar = o que realmente entra hoje. Se auth_codes tem
      // um código (login da tela), ele manda e accounts é alinhado a ele;
      // senão vale o de accounts, espelhado em auth_codes. Pedir a
      // recuperação NÃO troca o código: ele só morre ao ser usado
      // (rotação pós-uso no login), então e-mail que não chega ou pedido
      // de terceiro não tranca nem derruba o dono.
      let codigo = conta.auth_user_id ? await decifrarCodigoLogin(svc, String(conta.auth_user_id)) : null;
      if (codigo) {
        const atualAccounts = normaliza(await decifrar(String(conta.code_enc)).catch(() => ""));
        if (atualAccounts !== codigo) {
          await svc.from("accounts").update({
            code_enc: await cifrar(codigo),
            code_hint: codigo.slice(-4),
            updated_at: new Date().toISOString(),
          }).eq("id", conta.id);
        }
      } else {
        codigo = normaliza(await decifrar(String(conta.code_enc)));
        if (!(await sincronizarCodigoLogin(svc, conta, codigo))) return json({ ok: true, aviso: "Se este e-mail estiver cadastrado e verificado, o código chega em instantes." });
      }
      const pendenteDesde = new Date().toISOString();
      const { error: erroPendente } = await svc.from("accounts")
        .update({ code_recovery_pending_at: pendenteDesde }).eq("id", conta.id);
      const envio = await enviarEmail(svc, {
        accountId: conta.id,
        to: email,
        subject: "Seu código de acesso ao SKYNETchat",
        body: corpoRecuperacao(formatarCodigo12(codigo), email, true),
        kind: "recovery",
      });
      if (!envio.enviado && !erroPendente) {
        // E-mail não saiu: desfaz a pendência para o próximo login normal
        // não rotacionar à toa. (Se o desfazer falhar, a rotação mostra o
        // código novo na tela + e-mail — inconveniente, nunca tranca.)
        await svc.from("accounts").update({ code_recovery_pending_at: null })
          .eq("id", conta.id).eq("code_recovery_pending_at", pendenteDesde)
          .then(() => {}, () => {});
      }
      return json({
        ok: true,
        aviso: "Se este e-mail estiver cadastrado e verificado, o código chega em instantes.",
      });
    }

    // ---- salvar e-mail de recuperação (logado) ----
    if (acao === "recovery-email") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      if (!(await liberarVerificacaoEstrita(svc, "recovery-email-send:" + conta.id, 3, "hour"))) {
        return respostaLimite(CORS);
      }
      const email = String(corpo.email ?? "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) {
        return json({ ok: false, error: "E-mail inválido." }, 400);
      }
      // Troca segura: o e-mail atual (verificado ou não) NÃO é tocado
      // aqui. O novo fica só como pendente até o código de 8 dígitos
      // confirmar — aí a RPC troca e verifica de uma vez. Erro de
      // digitação ou código nunca confirmado não derruba a recuperação.
      const decisao = decidirTrocaEmail({
        emailAtual: conta.recovery_email,
        emailAtualVerificado: conta.recovery_email_verified === true,
        emailNovo: email,
      });
      if (decisao.acao === "ja_verificado") {
        return json({
          ok: true,
          alreadyVerified: true,
          verificationRequired: false,
          currentEmail: email,
          currentVerified: true,
          aviso: "Este e-mail já é o seu e-mail de recuperação verificado.",
        });
      }
      // Só e-mail já VERIFICADO em outra conta impede o envio, e a
      // comparação é sem caixa (ilike escapado: _ e % do e-mail não são
      // curingas) — antes, outra conta com o e-mail gravado em caixa
      // mista passava aqui e só quebrava na confirmação. E-mail apenas
      // gravado (não verificado) em outra conta NÃO bloqueia: quem
      // provar a caixa com o código de 8 dígitos fica com ele (a RPC
      // libera a reivindicação não verificada na confirmação).
      //
      // Item 3 (enumeração): verificado em outra conta NÃO pode virar
      // resposta distinta de conflito revelando o cadastro — quem só
      // digitou o e-mail ainda não provou controle da caixa, então
      // revelar isso enumera e-mails cadastrados. O
      // caminho abaixo é o MESMO nos dois casos (pendência gravada,
      // mesma resposta neutra, rate limit já cobrado acima); a única
      // diferença é interna: na colisão nenhum código é enviado à
      // caixa alheia e a pendência gravada é uma isca — código
      // aleatório que ninguém recebe. Sem a isca, tentar confirmar
      // qualquer código devolveria not_found e denunciaria que nada
      // foi enviado; com ela, código errado/expirado/travado responde
      // igual ao fluxo legítimo, e mesmo um acerto improvável do
      // código-isca cai na recusa de e-mail-em-uso da RPC (proteção do
      // e-mail verificado intacta, revelada só após a "prova").
      const padraoEmail = email.replace(/[\\%_]/g, "\\$&");
      const { data: emUso } = await svc.from("accounts").select("id")
        .ilike("recovery_email", padraoEmail).eq("recovery_email_verified", true)
        .neq("id", conta.id).limit(1).maybeSingle();

      const codigo = novoCodigoVerificacao();
      const codeHash = await hashCodigoVerificacao(conta.id, email, codigo);
      await svc.from("recovery_email_verifications").delete()
        .eq("account_id", conta.id).is("consumed_at", null);
      const { error: insertError } = await svc.from("recovery_email_verifications").insert({
        account_id: conta.id,
        email,
        code_hash: codeHash,
        expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      });
      if (insertError) return json({ ok: false, error: "Não foi possível iniciar a verificação." }, 500);

      // Na colisão (emUso) nada sai para a caixa alheia. Fora dela o
      // envio é o de sempre; o resultado (sucesso/falha do provedor)
      // fica no email_outbox e NÃO entra na resposta — se entrasse,
      // provedor fora do ar distinguiria e-mail livre ("não saiu") de
      // e-mail verificado em outra conta ("enviado"), reabrindo a
      // enumeração. Por isso o aviso é neutro e idêntico nos dois
      // casos, como no recovery-request.
      if (!emUso) {
        await enviarEmail(svc, {
          accountId: conta.id,
          to: email,
          subject: "Verifique seu e-mail de recuperação do SKYNETchat",
          body: [
            "Código de verificação do SKYNETchat",
            "",
            codigo,
            "",
            "Digite este código nas configurações da sua conta.",
            "Ele expira em 15 minutos e permite no máximo 5 tentativas.",
            "Se você não solicitou esta verificação, ignore esta mensagem.",
          ].join("\n"),
          kind: "recovery_email_verification",
        });
      }
      return json({
        ok: true,
        verificationRequired: true,
        pendingEmail: email,
        currentEmail: conta.recovery_email ?? null,
        currentVerified: conta.recovery_email_verified === true,
        expiresInSeconds: 900,
        aviso: "Se este e-mail puder ser usado aqui, o código chega em instantes. O e-mail atual continua valendo até você confirmar.",
      });
    }

    if (acao === "recovery-email-verify") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      if (!(await liberarVerificacaoEstrita(svc, "recovery-email-confirm:" + conta.id, 10, "hour"))) {
        return respostaLimite(CORS);
      }
      // O e-mail a confirmar é o PENDENTE (corpo ou linha de verificação),
      // nunca o atual: accounts só muda dentro da RPC, após o código conferir.
      let email = String(corpo.email ?? "").trim().toLowerCase();
      if (!email) {
        const { data: pendente } = await svc.from("recovery_email_verifications")
          .select("email").eq("account_id", conta.id).is("consumed_at", null)
          .order("created_at", { ascending: false }).limit(1).maybeSingle();
        email = String(pendente?.email ?? "").trim().toLowerCase();
      }
      const codigo = normaliza(String(corpo.code ?? corpo.codigo ?? ""));
      if (!email || codigo.length !== 8) {
        return json({ ok: false, error: "Informe o código de 8 dígitos enviado ao e-mail." }, 400);
      }
      const codeHash = await hashCodigoVerificacao(conta.id, email, codigo);
      const { data: status, error } = await svc.rpc("confirm_recovery_email_verification", {
        p_account_id: conta.id,
        p_email: email,
        p_code_hash: codeHash,
      });
      if (error) {
        // Só o SQLSTATE no log: message/detail do banco podem conter o
        // e-mail. 23505 = colisão com o índice único de recovery_email
        // (outra conta detém o e-mail) e vira recusa honesta, não 500
        // genérico que faz redigitar o código certo em loop.
        console.error("recovery-email-verify rpc erro", error.code ?? "sem_codigo");
        const r = respostaErroConfirmacaoEmail(error);
        return json({ ok: false, codigo: r.codigo, error: r.erro }, r.http);
      }
      const r = respostaConfirmacaoEmail(String(status ?? ""));
      if (r.codigo === "verified") return json({ ok: true, verified: true, email, codigo: r.codigo });
      return json({ ok: false, codigo: r.codigo, error: r.erro }, r.http);
    }

    // ---- novo código de segurança ----
    if (acao === "new-code") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      if (!conta.recovery_email || conta.recovery_email_verified !== true) {
        return json({ ok: false, error: "Verifique seu e-mail de recuperação antes de gerar um novo código." }, 403);
      }
      const codigo = await trocarCodigo(svc, conta);
      if (!codigo) return json({ ok: false, error: "Não foi possível gerar um novo código agora. O código atual continua válido." }, 500);
      await svc.from("acc_sessions").update({ revoked: true }).eq("account_id", conta.id);
      const envio = await enviarEmail(svc, {
        accountId: conta.id,
        to: conta.recovery_email,
        subject: "Novo código de acesso ao SKYNETchat",
        body: corpoRecuperacao(codigo, conta.recovery_email),
        kind: "new_code",
      });
      return json({
        ok: true,
        newCode: codigo,
        sentToEmail: envio.enviado ? conta.recovery_email : null,
        entrega: envio.enviado ? `enviado via ${envio.provedor ?? "email"}` : envio.motivo,
        // Item 4: a rotação derrubou as sessões anteriores (inclusive esta).
        sessoesInvalidadas: true,
        aviso: "Código novo gerado. As sessões anteriores foram encerradas: entre de novo com o código novo.",
      });
    }

    // ---- suporte (abre pedido e avisa o e-mail de suporte) ----
    if (acao === "support") {
      const conta = await contaDaRequisicao(svc, req);
      const email = String(corpo.email ?? conta?.recovery_email ?? "").trim().toLowerCase();
      const mensagem = String(corpo.message ?? corpo.mensagem ?? "").slice(0, 4000);
      if (!mensagem) return json({ ok: false, error: "Escreva sua mensagem." }, 400);
      // Sem default: MAIL_SUPPORT ausente = suporte não configurado.
      // A mensagem (e-mail + conta + texto) nunca vai p/ caixa de
      // terceiro por omissão de secret; erro honesto, nada enfileirado.
      if (!(await liberar("suporte:" + ipDe(req), 5, "hour"))) return respostaLimite(CORS);
      const suporte = resolverDestinoSuporte({ MAIL_SUPPORT: Deno.env.get("MAIL_SUPPORT") });
      if (!suporte) {
        return json({
          ok: false,
          codigo: "suporte_nao_configurado",
          error: "Suporte nao configurado no servidor (MAIL_SUPPORT ausente). Sua mensagem nao foi enviada.",
        }, 503);
      }
      const envio = await enviarEmail(svc, {
        accountId: conta?.id ?? null,
        to: suporte,
        subject: `[suporte] ${email || "visitante"}`.slice(0, 120),
        body: `De: ${email || "visitante"}\nConta: ${conta?.id ?? "sem conta"}\n\n${mensagem}`,
        kind: "support",
      });
      return json({ ok: true, protocolo: envio.id ?? null, entrega: envio.enviado ? "enviado" : envio.motivo });
    }

    // ---- painel de saúde (monitoramento) ----

    // ---- memória por conta ----
    if (acao === "memory-save") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      const chave = String(corpo.chave ?? corpo.key ?? "").trim().slice(0, 80);
      const valor = String(corpo.valor ?? corpo.value ?? corpo.texto ?? corpo.conteudo ?? corpo.content ?? "").trim().slice(0, 2000);
      if (!chave || !valor) return json({ ok: false, error: "Informe o que guardar." }, 400);
      // Portão de escrita: segredo/dado sensível nunca vira memória
      // (acc_memory entra no prompt do chat). Motivos só, sem ecoar valor.
      const sensivel = detectarSensivel(`${chave} ${valor}`);
      if (sensivel.sensivel) {
        return json({
          ok: false,
          codigo: "memoria_sensivel",
          error: `Nao guardo conteudo sensivel em memoria (${sensivel.motivos.join(", ")}).`,
        }, 400);
      }
      await svc.from("acc_memory").upsert({
        account_id: conta.id,
        chave,
        valor,
        tipo: String(corpo.tipo ?? corpo.kind ?? "fato").slice(0, 20),
        updated_at: new Date().toISOString(),
      }, { onConflict: "account_id,chave" });
      return json({ ok: true });
    }

    if (acao === "memory-list" && req.method === "GET") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      const { data } = await svc.from("acc_memory")
        .select("id, chave, valor, tipo, updated_at")
        .eq("account_id", conta.id)
        .order("updated_at", { ascending: false })
        .limit(200);
      return json({ ok: true, memorias: data ?? [] });
    }

    if (acao === "memory-forget") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      const id = String(corpo.id ?? "");
      if (id) await svc.from("acc_memory").delete().eq("id", id).eq("account_id", conta.id);
      else if (corpo.chave) await svc.from("acc_memory").delete().eq("chave", String(corpo.chave)).eq("account_id", conta.id);
      return json({ ok: true });
    }

    // ---- painel admin (só role=admin) ----
    if (acao.startsWith("admin-")) {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta || conta.role !== "admin") return json({ ok: false, error: "Sem permissão de admin." }, 403);

      if (acao === "admin-contas" && req.method === "GET") {
        const { data: contas } = await svc.from("accounts")
          .select("id, tier, role, nickname, recovery_email, recovery_email_verified, created_at, last_seen, visits, code_hint")
          .order("created_at", { ascending: false }).limit(200);
        const dia = new Date().toISOString().slice(0, 10);
        const { data: uso } = await svc.from("acc_uso").select("account_id, mensagens").eq("dia", dia);
        const { count: emailsHoje } = await svc.from("email_outbox")
          .select("id", { count: "exact", head: true })
          .gte("created_at", new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString());
        const mapa = new Map((uso ?? []).map((u: { account_id: string; mensagens: number }) => [u.account_id, u.mensagens]));
        return json({
          ok: true,
          eu: conta.id,
          hoje: dia,
          emails_hoje: emailsHoje ?? 0,
          contas: (contas ?? []).map((c: Record<string, unknown>) => ({
            ...publico(c),
            visits: c.visits ?? 0,
            lastSeen: c.last_seen ?? null,
            mensagensHoje: mapa.get(String(c.id)) ?? 0,
          })),
        });
      }

      // tier/role: mudança + auditoria na MESMA transação (RPC
      // admin_aplicar_mudanca, migration 20261231060000). Sem a RPC
      // (migration pendente) responde 503 — nunca muda sem auditar.
      if (acao === "admin-set-tier" || acao === "admin-set-role") {
        const campo = acao === "admin-set-tier" ? "tier" : "role";
        const id = String(corpo.accountId ?? corpo.id ?? "");
        const valor = String((campo === "tier" ? corpo.tier : corpo.role) ?? "").trim().toLowerCase();
        const { data: alvo } = id
          ? await svc.from("accounts").select("id, tier, role").eq("id", id).maybeSingle()
          : { data: null };
        const { count: totalAdmins } = await svc.from("accounts")
          .select("id", { count: "exact", head: true }).eq("role", "admin");
        const regra = validarMudancaAdmin({
          atorId: String(conta.id), atorRole: conta.role,
          alvoId: id, alvoRole: alvo?.role ?? null,
          campo, valor, totalAdmins: totalAdmins ?? undefined,
        });
        if (!regra.ok) return json({ ok: false, error: regra.erro, codigo: regra.codigo }, regra.status);
        if (!alvo) return json({ ok: false, error: "Conta não encontrada." }, 404);
        const { data: resultado, error } = await svc.rpc("admin_aplicar_mudanca", {
          p_actor_id: conta.id, p_target_id: id, p_field: campo, p_value: valor,
        });
        if (error || !resultado) {
          return json({ ok: false, error: "Auditoria indisponível (migration 20261231060000 pendente?). Nada foi alterado." }, 503);
        }
        const status = String((resultado as Record<string, unknown>).status ?? "");
        const resposta = respostaMudancaAdmin(status);
        if (resposta.http !== 200) return json({ ok: false, error: resposta.erro, codigo: status }, resposta.http);
        return json({
          ok: true,
          id,
          [campo]: valor,
          from: (resultado as Record<string, unknown>).from ?? null,
          to: (resultado as Record<string, unknown>).to ?? valor,
          unchanged: status === "unchanged",
          auditId: (resultado as Record<string, unknown>).audit_id ?? null,
        });
      }

      if (acao === "admin-auditoria" && req.method === "GET") {
        const { data: linhas, error } = await svc.from("admin_audit_log")
          .select("id, actor_account_id, target_account_id, action, field, from_value, to_value, created_at")
          .order("created_at", { ascending: false }).limit(100);
        if (error) return json({ ok: false, error: "Auditoria indisponível (migration 20261231060000 pendente?)." }, 503);
        const ids = [...new Set((linhas ?? []).flatMap((l: Record<string, unknown>) =>
          [l.actor_account_id, l.target_account_id].filter(Boolean).map(String)))];
        const { data: envolvidos } = ids.length
          ? await svc.from("accounts").select("id, nickname, recovery_email, code_hint").in("id", ids)
          : { data: [] };
        const rotulo = new Map((envolvidos ?? []).map((c: Record<string, unknown>) => [
          String(c.id),
          String(c.nickname || c.recovery_email || (c.code_hint ? `código …${c.code_hint}` : String(c.id).slice(0, 8))),
        ]));
        return json({
          ok: true,
          auditoria: (linhas ?? []).map((l: Record<string, unknown>) => ({
            id: l.id,
            quem: l.actor_account_id ? (rotulo.get(String(l.actor_account_id)) ?? String(l.actor_account_id).slice(0, 8)) : "—",
            quemId: l.actor_account_id,
            alvo: l.target_account_id ? (rotulo.get(String(l.target_account_id)) ?? String(l.target_account_id).slice(0, 8)) : "—",
            alvoId: l.target_account_id,
            acao: l.action,
            campo: l.field,
            de: l.from_value,
            para: l.to_value,
            quando: l.created_at,
          })),
        });
      }

      if (acao === "admin-novo-codigo") {
        const id = String(corpo.accountId ?? corpo.id ?? "");
        const { data: alvo } = await svc.from("accounts").select("*").eq("id", id).maybeSingle();
        if (!alvo) return json({ ok: false, error: "Conta não encontrada." }, 404);
        const codigo = await trocarCodigo(svc, alvo);
        if (!codigo) return json({ ok: false, error: "Não foi possível gerar um novo código agora. O código atual continua válido." }, 500);
        await svc.from("acc_sessions").update({ revoked: true }).eq("account_id", id);
        const { data: audit } = await svc.from("admin_audit_log").insert({
          actor_account_id: conta.id, target_account_id: id,
          action: "novo_codigo", field: "code",
          from_value: alvo.code_hint ? `…${alvo.code_hint}` : null,
          to_value: `…${normaliza(codigo).slice(-4)}`,
        }).select("id").maybeSingle().then((r) => r, () => ({ data: null }));
        return json({ ok: true, codigo, auditId: audit?.id ?? null });
      }

      if (acao === "admin-fila" && req.method === "GET") {
        const { data } = await svc.from("email_outbox")
          .select("id, to_email, subject, kind, status, created_at")
          .order("created_at", { ascending: false }).limit(50);
        return json({ ok: true, fila: data ?? [] });
      }
    }

    // ---- chaves da API pública ----
    if (acao === "apikey-new") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      const { count: chavesAtivas } = await svc.from("api_keys").select("id", { count: "exact", head: true }).eq("account_id", conta.id).eq("revoked", false);
      if ((chavesAtivas ?? 0) >= 10) return json({ ok: false, error: "Limite de 10 chaves ativas. Revogue uma antes de criar outra." }, 429);
      const bruta = "sk-" + Array.from(crypto.getRandomValues(new Uint8Array(24)))
        .map((b) => b.toString(16).padStart(2, "0")).join("");
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bruta));
      const hash = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
      const nome = String(corpo.nome ?? corpo.name ?? "chave").slice(0, 60);
      const { error } = await svc.from("api_keys").insert({
        account_id: conta.id, name: nome, prefix: bruta.slice(0, 10), key_hash: hash,
      });
      if (error) return json({ ok: false, error: "Não consegui criar a chave." }, 500);
      return json({ ok: true, chave: bruta, aviso: "Guarde agora: ela não aparece de novo." });
    }

    if (acao === "apikey-list" && req.method === "GET") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      const { data } = await svc.from("api_keys")
        .select("id, name, prefix, created_at, last_used, calls, revoked")
        .eq("account_id", conta.id).order("created_at", { ascending: false });
      return json({ ok: true, chaves: data ?? [] });
    }

    if (acao === "apikey-revoke") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      const id = String(corpo.id ?? "").trim();
      if (!id) return json({ ok: false, error: "Informe o id da chave." }, 400);
      await svc.from("api_keys").update({ revoked: true }).eq("id", id).eq("account_id", conta.id);
      return json({ ok: true });
    }

    if (acao === "health") {
      const dia = new Date();
      dia.setUTCHours(0, 0, 0, 0);
      const [{ count: contas }, { count: emails }, { count: fila }] = await Promise.all([
        svc.from("accounts").select("id", { count: "exact", head: true }),
        svc.from("email_outbox").select("id", { count: "exact", head: true }).gte("created_at", dia.toISOString()),
        svc.from("email_outbox").select("id", { count: "exact", head: true }).eq("status", "queued"),
      ]);
      return json({
        ok: true,
        contas: contas ?? 0,
        emails_hoje: emails ?? 0,
        limite_dia: 40,
        na_fila: fila ?? 0,
        cifra: (Deno.env.get("CODE_ENC_KEY") ?? "") ? "AES-256-GCM" : "desligada",
        email_configurado: !!(Deno.env.get("RESEND_API_KEY") ?? "") || gmailConfigurado(),
        email_provedores: {
          resend: !!(Deno.env.get("RESEND_API_KEY") ?? ""),
          gmail_fallback: gmailConfigurado(),
        },
        firestore: firestoreAtivo() ? "ligado" : "desligado",
        contas_firestore: await firestoreContar("accounts"),
        turnstile: turnstileAtivo() ? "ligado" : "desligado",
      });
    }

    return json({ ok: false, error: `Ação desconhecida: ${acao || "(vazia)"}.` }, 404);
  } catch (e) {
    return json({ ok: false, error: (e as Error).message }, 500);
  }
});
