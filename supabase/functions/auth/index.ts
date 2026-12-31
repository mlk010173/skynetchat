// Edge Function: auth — contas por código secreto + recuperação por e-mail.
// Tudo que o app chama de /api/access-code, /api/session, /api/recovery/*,
// /api/security/new-code e /api/support cai aqui (via ponte no frontend).
//
// Segurança:
//  - código de 12 dígitos guardado em AES-256-GCM (chave no secret CODE_ENC_KEY);
//  - unificação com auth_codes (login real): rotação escreve nos dois
//    sistemas e revoga sessões — ver _shared/codigo-conta.ts e
//    docs/auth-p0-unificacao.md. access-code/login daqui são o caminho
//    LEGADO só-accounts, mantido para contas antigas;
//  - sessão = token opaco de 32 bytes, revogável;
//  - e-mail sai por fila com limite de 5/dia POR CONTA e teto global de 200/dia;
//    o corpo é redigido assim que a linha vira terminal (sent/failed/blocked_quota);
//  - recuperação NUNCA envia o código permanente: gera token temporário de
//    12 dígitos, uso único, 30 min, guardado só como HMAC (recovery_tokens);
//  - respostas de recuperação são sempre neutras (não revelam se o e-mail existe).
import { createClient } from "npm:@supabase/supabase-js@2";
import bcrypt from "npm:bcryptjs@2.4.3";
import {
  cifrarAccounts,
  codigoConfereAuthCodes,
  decifrarAccounts,
  decifrarAuthCodes,
  ErroRotacao,
  formatarCodigo,
  gerarCodigo12,
  linhaAuthCodes,
  normalizarCodigo,
  revogarSessoesSupabase,
  rotacionarCodigoConta,
  type ResultadoRotacao,
} from "../_shared/codigo-conta.ts";
import { liberar, ipDe, respostaLimite } from "../_shared/limite.ts";
import {
  firestoreAtivo,
  firestoreContar,
  firestoreGravar,
  turnstileAtivo,
  turnstileValidar,
} from "../_shared/firebase.ts";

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

// ---------- AES-256-GCM (formato accounts, via _shared/codigo-conta.ts) ----------
const b64 = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))));

const cifrar = (texto: string) => cifrarAccounts(texto, Deno.env.get("CODE_ENC_KEY") ?? "");
const decifrar = (pacote: string) => decifrarAccounts(pacote, Deno.env.get("CODE_ENC_KEY") ?? "");

// ---------- código e sessão ----------
// CSPRNG sem viés (rejection sampling) — antes era byte % 10, que
// enviesava os dígitos 0–5.
const novoCodigo = (): string => formatarCodigo(gerarCodigo12());
const normaliza = normalizarCodigo;

function novoCodigoVerificacao(): string {
  const limite = Math.floor(0x100000000 / 100000000) * 100000000;
  const buf = new Uint32Array(1);
  do { crypto.getRandomValues(buf); } while (buf[0] >= limite);
  return String(buf[0] % 100000000).padStart(8, "0");
}

// ---------- token temporário de recuperação ----------
// 12 dígitos CSPRNG sem viés de módulo: rejection sampling por dígito
// (aceita byte < 250, o maior múltiplo de 10 até 256).
function novoTokenRecuperacao(): string {
  const digitos: string[] = [];
  while (digitos.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) {
      if (b >= 250) continue;
      digitos.push(String(b % 10));
      if (digitos.length === 12) break;
    }
  }
  return digitos.join("");
}

// Lookup do token: HMAC-SHA256 hex com AUTH_CODE_PEPPER sobre
// 'recovery:' + dígitos (mesmo pepper do auth-code, que consome o token).
// O prefixo separa este domínio do lookup do código permanente.
async function lookupTokenRecuperacao(digitos: string): Promise<string> {
  const pepper = Deno.env.get("AUTH_CODE_PEPPER") ?? "";
  if (!pepper) throw new Error("AUTH_CODE_PEPPER ausente");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`recovery:${digitos}`));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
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
  const { data, error } = await svc.from("acc_sessions").select("account_id, revoked, last_used").eq("token", token).maybeSingle();
  if (error || !data || data.revoked) return null;
  const lastUsedMs = Date.parse(String(data.last_used ?? ""));
  if (!Number.isFinite(lastUsedMs) || Date.now() - lastUsedMs > 30 * 24 * 60 * 60 * 1000) {
    await svc.from("acc_sessions").update({ revoked: true }).eq("token", token);
    return null;
  }
  const { data: conta } = await svc.from("accounts").select("*").eq("id", data.account_id).maybeSingle();
  if (!conta || conta.blocked) return null;
  await svc.from("acc_sessions").update({ last_used: new Date().toISOString() }).eq("token", token);
  return conta;
}

// ---------- unificação auth_codes/accounts (frente B) ----------
const pepper = () => Deno.env.get("AUTH_CODE_PEPPER") ?? "";
const codeEncKey = () => Deno.env.get("CODE_ENC_KEY") ?? "";

/** Rotaciona o código nos dois sistemas e revoga sessões (acc_sessions +
 *  Supabase, best-effort). Lança ErroRotacao sem ter alterado nada quando
 *  a rotação sincronizada não é possível (ex.: PEPPER ausente). */
async function rotacionarERevogar(
  svc: ReturnType<typeof db>,
  conta: Record<string, any>,
): Promise<{ rotacao: ResultadoRotacao; sessoesRevogadas: Record<string, unknown> }> {
  const rotacao = await rotacionarCodigoConta(svc, conta, {
    pepper: pepper(),
    codeEncKey: codeEncKey(),
    hashCodigo: (codigo) => bcrypt.hashSync(codigo, 10),
  });
  await svc.from("acc_sessions").update({ revoked: true }).eq("account_id", conta.id);
  let supabase: Record<string, unknown> = { tentado: false, motivo: "conta sem auth_user_id (legado só-accounts)" };
  if (rotacao.authUserId) {
    const r = await revogarSessoesSupabase(svc, {
      supabaseUrl: Deno.env.get("SUPABASE_URL")!,
      serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      authUserId: rotacao.authUserId,
      email: rotacao.emailAuthCodes,
    });
    supabase = { ...r };
  }
  const parcial = rotacao.authUserId !== null &&
    (supabase.sessoesApagadas !== true || supabase.senhaSinteticaRotacionada === false);
  return {
    rotacao,
    sessoesRevogadas: {
      accSessions: true,
      supabase,
      parcial,
      aviso: "Todas as sessões foram revogadas (inclusive a atual, se houver). Entre novamente com o código novo.",
    },
  };
}

const respostaErroRotacao = (e: unknown) =>
  e instanceof ErroRotacao
    ? json({ ok: false, error: e.message, codigoErro: e.codigo, codigoAlterado: e.codigo === "divergencia_critica" }, 503)
    : json({ ok: false, error: (e as Error).message }, 500);

// Divergência accounts x auth_codes: checar no máximo 1x/10min por conta
// neste isolate (contaDaRequisicao roda em toda requisição autenticada).
const ultimaChecagemDivergencia = new Map<string, number>();
async function registrarDivergenciaSeHouver(svc: ReturnType<typeof db>, conta: Record<string, any>) {
  if (!conta.auth_user_id || !pepper()) return;
  const agora = Date.now();
  if (agora - (ultimaChecagemDivergencia.get(conta.id) ?? 0) < 10 * 60 * 1000) return;
  ultimaChecagemDivergencia.set(conta.id, agora);
  try {
    const linha = await linhaAuthCodes(svc, conta.auth_user_id);
    if (!linha) return;
    const codigoAccounts = await decifrar(String(conta.code_enc));
    if (!(await codigoConfereAuthCodes(codigoAccounts, linha, pepper()))) {
      // Leitura NUNCA sobrescreve: quem resolve é a próxima rotação
      // sincronizada (new-code/admin), que escreve o mesmo código novo
      // nos dois sistemas. auth_codes segue sendo o login válido.
      console.warn(
        `[auth] divergência de código account=${conta.id} auth_user=${conta.auth_user_id}: ` +
          "accounts != auth_codes; aguardando rotação sincronizada",
      );
    }
  } catch (e) {
    console.warn(`[auth] checagem de divergência falhou account=${conta.id}: ${(e as Error).message}`);
  }
}

/** Resolve a conta aceitando a sessão opaca (x-session) ou o JWT do Supabase (Authorization). */
async function contaDaRequisicao(
  svc: ReturnType<typeof db>,
  req: Request,
): Promise<Record<string, any> | null> {
  const opaco = req.headers.get("x-session");
  if (opaco) {
    const conta = await contaPorToken(svc, opaco);
    if (conta) await registrarDivergenciaSeHouver(svc, conta);
    return conta;
  }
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
    await registrarDivergenciaSeHouver(svc, existente);
    return existente;
  }
  // Auto-criação oportunista: se já existe código em auth_codes (login
  // real), accounts nasce com o MESMO código — nunca um segundo código
  // divergente. Sem PEPPER/sem code_enc, cai no comportamento antigo
  // (gera outro) com log: sincronização oportunista não tranca ninguém,
  // e a próxima rotação sincronizada unifica.
  let codigoInicial: string | null = null;
  try {
    const linha = await linhaAuthCodes(svc, user.id);
    if (linha?.code_enc) {
      if (pepper()) codigoInicial = normaliza(await decifrarAuthCodes(linha.code_enc, pepper()));
      else console.warn(`[auth] auto-criar accounts auth_user=${user.id}: AUTH_CODE_PEPPER ausente, gerando código próprio (divergente até a próxima rotação)`);
    }
  } catch (e) {
    console.warn(`[auth] auto-criar accounts auth_user=${user.id}: não copiou auth_codes (${(e as Error).message}); gerando código próprio`);
  }
  const codigoNovo = codigoInicial && codigoInicial.length === 12 ? codigoInicial : normaliza(novoCodigo());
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
  return criada ?? null;
}

const publico = (c: Record<string, unknown>) => ({
  id: c.id,
  tier: c.tier,
  role: (c.role as string) ?? "user",
  nickname: (c.nickname as string) ?? null,
  recoveryEmail: c.recovery_email ?? null,
  recoveryEmailVerified: c.recovery_email_verified === true,
  codeHint: c.code_hint ?? null,
  createdAt: c.created_at,
});

// ---------- e-mail (fila + limite diário) ----------
const LIMITE_DIA_CONTA = 5;   // por conta (ou por destinatário, quando não há conta)
const TETO_GLOBAL_DIA = 200;  // proteção do domínio: nunca mais que isso no dia inteiro
// Mesmo marcador da migration 20261231040000 (expurgar_email_outbox).
const CORPO_REDIGIDO = "[redigido apos envio]";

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
  const { count: usadosConta } = await daConta;

  const { count: usadosGlobais } = await svc
    .from("email_outbox")
    .select("id", { count: "exact", head: true })
    .gte("created_at", inicioDia.toISOString());

  const estourou = (usadosConta ?? 0) >= LIMITE_DIA_CONTA || (usadosGlobais ?? 0) >= TETO_GLOBAL_DIA;

  // Corpo só fica gravado enquanto a linha está queued (ainda pode sair).
  // blocked_quota já nasce terminal: grava redigido, nunca o texto com código.
  const { data: linha } = await svc.from("email_outbox").insert({
    account_id: opts.accountId ?? null,
    to_email: opts.to,
    subject: opts.subject,
    body: estourou ? CORPO_REDIGIDO : opts.body,
    kind: opts.kind,
    status: estourou ? "blocked_quota" : "queued",
  }).select("id").single();

  if (estourou) return { enviado: false, motivo: "limite diario de 5 e-mails atingido para esta conta", id: linha?.id };
  if (!linha) return { enviado: false, motivo: "fila de e-mail indisponível", id: undefined };

  const key = Deno.env.get("RESEND_API_KEY");
  // Sem chave, a linha continua queued COM o corpo (ainda pode ser enviada);
  // a redação só acontece ao virar terminal. expurgar_email_outbox apaga
  // linhas com mais de 30 dias, inclusive queued esquecidas.
  if (!key) return { enviado: false, motivo: "RESEND_API_KEY ausente (fica na fila)", id: linha.id };

  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: Deno.env.get("MAIL_FROM") ?? Deno.env.get("RESEND_FROM") ?? "SKYNETchat <suporte@skynetchat.net>",
        to: [opts.to],
        subject: opts.subject,
        text: opts.body,
      }),
    });
    const dados = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(dados?.message ?? `HTTP ${r.status}`);
    await svc.from("email_outbox").update({
      status: "sent",
      body: CORPO_REDIGIDO,
      provider_id: dados?.id ?? null,
      sent_at: new Date().toISOString(),
    }).eq("id", linha.id);
    return { enviado: true, id: linha.id };
  } catch (e) {
    await svc.from("email_outbox").update({
      status: "failed",
      body: CORPO_REDIGIDO,
      error: (e as Error).message,
    }).eq("id", linha.id);
    return { enviado: false, motivo: (e as Error).message, id: linha?.id };
  }
}

// E-mail do token TEMPORÁRIO de recuperação (recovery-request). Não confundir
// com corpoRecuperacao abaixo, que ainda é usado pelo new-code (outra frente).
function corpoRecuperacaoTemporaria(tokenFormatado: string, email: string) {
  return [
    "Código temporário de recuperação do SKYNETchat",
    "",
    tokenFormatado,
    "",
    `Você pediu para recuperar o acesso à conta ligada a ${email}.`,
    "Este é um código TEMPORÁRIO, de uso único, válido por 30 minutos.",
    "Ele NÃO é o seu código permanente de acesso.",
    "",
    "Como usar:",
    "1. Abra a tela de login por código do SKYNETchat e digite este código temporário.",
    "2. Depois de entrar, gere um novo código permanente no painel da conta",
    "   e guarde esse novo código com cuidado.",
    "",
    "Se não foi você que pediu, ignore esta mensagem: nada muda na sua conta",
    "e este código expira sozinho em 30 minutos.",
    "",
    "SKYNETchat · E2E | AES-256 | ZERO-TRUST",
  ].join("\n");
}

function corpoRecuperacao(codigo: string, email: string) {
  return [
    "Seu código de acesso ao SKYNETchat",
    "",
    codigo,
    "",
    `Use este código para entrar na conta ligada a ${email}.`,
    "Guarde com cuidado: quem tiver o código entra na conta.",
    "",
    "Se não foi você que pediu, ignore esta mensagem.",
    "",
    "SKYNETchat · E2E | AES-256 | ZERO-TRUST",
  ].join("\n");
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

  try {
    // ---- sessão atual ----
    if (acao === "session" && req.method === "GET") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ error: "unauthorized" }, 401);
      return json({ ok: true, user: publico(conta) });
    }

    // ---- sair ----
    if (acao === "logout") {
      if (token) await svc.from("acc_sessions").update({ revoked: true }).eq("token", token);
      return json({ ok: true });
    }

    // ---- cadastro LEGADO só-accounts: gera a conta e devolve o código ----
    // Não cria usuário Supabase nem linha em auth_codes: esse código NÃO
    // entra pelo login real (auth-code). Mantido para compatibilidade;
    // cadastro novo deve ir pela auth-code (frente A sincroniza accounts).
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
      await svc.from("acc_sessions").insert({
        token: sess,
        account_id: conta.id,
        ua: (req.headers.get("user-agent") ?? "").slice(0, 200),
      });
      // espelho opcional no Firestore (silencioso se o Firebase não estiver configurado)
      await firestoreGravar("accounts", conta.id, {
        code_hint: normaliza(codigo).slice(-4),
        tier: String(conta.tier ?? "free"),
        created_at: String(conta.created_at ?? new Date().toISOString()),
        source: "skynetchat",
      });

      return json({
        ok: true,
        legado: true,
        escopo: "somente-accounts-legado",
        firestore: firestoreAtivo(),
        code: codigo,
        account: publico(conta),
        session: sess,
        termsAccepted: !!corpo.termsAccepted,
        ageConfirmed: !!corpo.ageConfirmed,
      });
    }

    // ---- login por código LEGADO (accounts -> sessão opaca do painel) ----
    // O login real do frontend é auth-code (auth_codes -> JWT Supabase).
    // Aqui: conta legada só-accounts entra como sempre. Conta com
    // auth_user_id + linha em auth_codes só entra se o código de accounts
    // for O MESMO de auth_codes (após a sincronização, são iguais); se
    // divergirem, auth_codes vence e este caminho recusa com erro genérico.
    // Fail-soft deliberado: sem PEPPER ou com auth_codes indisponível,
    // permite (com log) — esta sessão é só do painel, e trancar aqui
    // tiraria do usuário o caminho de rotação que resolve a divergência.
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

      if (alvo.auth_user_id) {
        try {
          if (!pepper()) {
            console.warn(`[auth] login accounts account=${alvo.id}: AUTH_CODE_PEPPER ausente, divergência não conferida (fail-soft)`);
          } else {
            const linha = await linhaAuthCodes(svc, String(alvo.auth_user_id));
            if (linha && !(await codigoConfereAuthCodes(digitado, linha, pepper()))) {
              console.warn(
                `[auth] login accounts recusado account=${alvo.id} auth_user=${alvo.auth_user_id}: ` +
                  "código de accounts diverge de auth_codes (fonte da verdade)",
              );
              return json({ ok: false, error: "Código não encontrado. Confira os 12 dígitos." }, 404);
            }
          }
        } catch (e) {
          console.warn(`[auth] login accounts account=${alvo.id}: checagem de divergência falhou, seguindo fail-soft (${(e as Error).message})`);
        }
      }

      const sess = novoToken();
      await svc.from("acc_sessions").insert({
        token: sess,
        account_id: alvo.id,
        ua: (req.headers.get("user-agent") ?? "").slice(0, 200),
      });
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
      return json({ ok: true, user: publico(final), session: sess });
    }

    // ---- recuperação: pede o código por e-mail ----
    if (acao === "recovery-request") {
      if (!(await liberar("recuperar:" + ipDe(req), 5, "hour"))) return respostaLimite(CORS);
      const email = String(corpo.email ?? "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) {
        return json({ ok: false, error: "Digite um e-mail válido." }, 400);
      }
      // Igualdade sobre o e-mail normalizado (nunca ilike: "_" e "%" do
      // endereço digitado são curingas e casariam a conta de outra pessoa).
      // lower() via RPC não existe aqui; o cadastro grava recovery_email já
      // em minúsculas, e a migration de índice único parcial usa lower().
      const { data: contas } = await svc.from("accounts")
        .select("*").eq("recovery_email", email)
        .eq("recovery_email_verified", true).limit(2);
      // Duplicado verificado (legado): não envia para ninguém até resolver.
      const conta = contas?.length === 1 ? contas[0] : null;

      // Resposta neutra em TODOS os desfechos abaixo: não conta se o e-mail
      // existe, se a conta é legada, nem se algo falhou internamente.
      const neutra = () => json({
        ok: true,
        aviso: "Se este e-mail estiver cadastrado e verificado, o código chega em instantes.",
      });
      if (!conta || conta.recovery_email_verified !== true || conta.blocked) return neutra();

      // Conta legada sem auth_user_id: o token temporário é consumido pelo
      // login do auth-code, que emite sessão para o usuário do Supabase Auth.
      // Sem auth_user_id não há sessão para emitir, então o token seria
      // inútil — não envia nada (e NUNCA volta a enviar o código permanente).
      // Essas contas precisam de migração/vínculo assistido (ver
      // docs/auth-p0-recuperacao.md).
      if (!conta.auth_user_id) {
        console.warn("recovery-request: conta sem auth_user_id; token nao emitido", { accountId: conta.id });
        return neutra();
      }

      // Fail-soft: sem AUTH_CODE_PEPPER ou sem a tabela recovery_tokens
      // (migration 20261231040000 ainda não aplicada), loga e responde
      // neutro. Sem fallback para o código permanente, em hipótese alguma.
      if (!(Deno.env.get("AUTH_CODE_PEPPER") ?? "")) {
        console.error("recovery-request: AUTH_CODE_PEPPER ausente; token nao emitido");
        return neutra();
      }

      // Invalida tokens anteriores ainda não consumidos desta conta: só o
      // último pedido vale.
      const { error: erroInvalidar } = await svc.from("recovery_tokens")
        .update({ consumed_at: new Date().toISOString() })
        .eq("account_id", conta.id)
        .is("consumed_at", null);
      if (erroInvalidar) {
        console.error("recovery-request: falha ao invalidar tokens anteriores", {
          accountId: conta.id,
          erro: erroInvalidar.message,
        });
        return neutra();
      }

      // Gera e grava o token (só o HMAC vai ao banco). Colisão de
      // token_lookup é astronomicamente improvável; se acontecer, tenta
      // outro token uma vez.
      let digitos = "";
      let gravado = false;
      for (let tentativa = 0; tentativa < 2 && !gravado; tentativa++) {
        digitos = novoTokenRecuperacao();
        const { error: erroInsert } = await svc.from("recovery_tokens").insert({
          account_id: conta.id,
          auth_user_id: conta.auth_user_id,
          token_lookup: await lookupTokenRecuperacao(digitos),
          expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        });
        if (!erroInsert) {
          gravado = true;
        } else if (erroInsert.code !== "23505") {
          console.error("recovery-request: falha ao gravar token", {
            accountId: conta.id,
            erro: erroInsert.message,
          });
          return neutra();
        }
      }
      if (!gravado) {
        console.error("recovery-request: colisao repetida de token_lookup", { accountId: conta.id });
        return neutra();
      }

      const formatado = `${digitos.slice(0, 4)}-${digitos.slice(4, 8)}-${digitos.slice(8, 12)}`;
      const destino = String(conta.recovery_email ?? "").trim().toLowerCase();
      await enviarEmail(svc, {
        accountId: conta.id,
        to: destino,
        subject: "Código temporário de recuperação do SKYNETchat",
        body: corpoRecuperacaoTemporaria(formatado, destino),
        kind: "recovery",
      });
      return neutra();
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
      const { error: updateError } = await svc.from("accounts").update({
        recovery_email: email,
        recovery_email_verified: false,
        updated_at: new Date().toISOString(),
      }).eq("id", conta.id);
      if (updateError) return json({ ok: false, error: "Não foi possível salvar o e-mail." }, 500);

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

      const envio = await enviarEmail(svc, {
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
      return json({
        ok: true,
        verificationRequired: true,
        expiresInSeconds: 900,
        aviso: envio.enviado ? "Código enviado. Verifique sua caixa de entrada." : "Solicitação registrada; a entrega do e-mail pode estar pendente.",
      });
    }

    if (acao === "recovery-email-verify") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      if (!(await liberarVerificacaoEstrita(svc, "recovery-email-confirm:" + conta.id, 10, "hour"))) {
        return respostaLimite(CORS);
      }
      const email = String(conta.recovery_email ?? "").trim().toLowerCase();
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
      if (error) return json({ ok: false, error: "Não foi possível confirmar o código." }, 500);
      if (status === "verified") return json({ ok: true, verified: true });
      if (status === "expired") return json({ ok: false, error: "Código expirado. Solicite outro." }, 410);
      if (status === "locked") return json({ ok: false, error: "Limite de tentativas atingido. Solicite outro código." }, 429);
      if (status === "email_changed") return json({ ok: false, error: "O e-mail foi alterado. Solicite um novo código." }, 409);
      return json({ ok: false, error: "Código inválido ou inexistente." }, 400);
    }

    // ---- novo código de segurança (rotação sincronizada) ----
    if (acao === "new-code") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      if (!conta.recovery_email || conta.recovery_email_verified !== true) {
        return json({ ok: false, error: "Verifique seu e-mail de recuperação antes de gerar um novo código." }, 403);
      }
      let resultado: Awaited<ReturnType<typeof rotacionarERevogar>>;
      try {
        resultado = await rotacionarERevogar(svc, conta);
      } catch (e) {
        return respostaErroRotacao(e);
      }
      const { rotacao, sessoesRevogadas } = resultado;
      // Envio existente mantido (frente C trata outbox/recuperação): o
      // código novo vai para o e-mail verificado E volta nesta resposta.
      // Atenção: a sessão atual foi revogada junto — o frontend deve
      // mandar entrar de novo com o código novo (aviso em sessoesRevogadas).
      const envio = await enviarEmail(svc, {
        accountId: conta.id,
        to: conta.recovery_email,
        subject: "Novo código de acesso ao SKYNETchat",
        body: corpoRecuperacao(rotacao.codigo, conta.recovery_email),
        kind: "new_code",
      });
      return json({
        ok: true,
        newCode: rotacao.codigo,
        escopo: rotacao.escopo,
        sessoesRevogadas,
        sentToEmail: envio.enviado ? conta.recovery_email : null,
        entrega: envio.enviado ? "enviado" : envio.motivo,
      });
    }

    // ---- suporte (abre pedido e avisa o e-mail de suporte) ----
    if (acao === "support") {
      const conta = await contaDaRequisicao(svc, req);
      const email = String(corpo.email ?? conta?.recovery_email ?? "").trim().toLowerCase();
      const mensagem = String(corpo.message ?? corpo.mensagem ?? "").slice(0, 4000);
      if (!mensagem) return json({ ok: false, error: "Escreva sua mensagem." }, 400);
      const suporte = Deno.env.get("MAIL_SUPPORT") ?? "suporte@skynetchat.net";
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
          .select("id, tier, role, nickname, recovery_email, created_at, last_seen, visits, code_hint")
          .order("created_at", { ascending: false }).limit(200);
        const dia = new Date().toISOString().slice(0, 10);
        const { data: uso } = await svc.from("acc_uso").select("account_id, mensagens").eq("dia", dia);
        const { count: emailsHoje } = await svc.from("email_outbox")
          .select("id", { count: "exact", head: true })
          .gte("created_at", new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString());
        const mapa = new Map((uso ?? []).map((u: { account_id: string; mensagens: number }) => [u.account_id, u.mensagens]));
        return json({
          ok: true,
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

      if (acao === "admin-set-tier") {
        const id = String(corpo.accountId ?? corpo.id ?? "");
        const tier = String(corpo.tier ?? "").toLowerCase();
        if (!id || !["free", "pro"].includes(tier)) return json({ ok: false, error: "Informe conta e plano (free ou pro)." }, 400);
        await svc.from("accounts").update({ tier }).eq("id", id);
        return json({ ok: true, id, tier });
      }

      if (acao === "admin-set-role") {
        const id = String(corpo.accountId ?? corpo.id ?? "");
        const role = String(corpo.role ?? "").toLowerCase();
        if (!id || !["user", "admin", "dev"].includes(role)) return json({ ok: false, error: "Papel inválido." }, 400);
        await svc.from("accounts").update({ role }).eq("id", id);
        return json({ ok: true, id, role });
      }

      if (acao === "admin-novo-codigo") {
        const id = String(corpo.accountId ?? corpo.id ?? "");
        const { data: alvo } = await svc.from("accounts").select("*").eq("id", id).maybeSingle();
        if (!alvo) return json({ ok: false, error: "Conta não encontrada." }, 404);
        try {
          const { rotacao, sessoesRevogadas } = await rotacionarERevogar(svc, alvo);
          return json({ ok: true, codigo: rotacao.codigo, escopo: rotacao.escopo, sessoesRevogadas });
        } catch (e) {
          return respostaErroRotacao(e);
        }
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
        limite_dia: TETO_GLOBAL_DIA,
        na_fila: fila ?? 0,
        cifra: (Deno.env.get("CODE_ENC_KEY") ?? "") ? "AES-256-GCM" : "desligada",
        email_configurado: !!(Deno.env.get("RESEND_API_KEY") ?? ""),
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
