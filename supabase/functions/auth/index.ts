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
  if (existente) return existente.blocked ? null : existente;
  const codigoNovo = novoCodigo();
  const { data: criada, error: erroInsert } = await svc.from("accounts")
    .insert({
      auth_user_id: user.id,
      tier: "free",
      code_enc: await cifrar(normaliza(codigoNovo)),
      code_hint: normaliza(codigoNovo).slice(-4),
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

  const { data: linha } = await svc.from("email_outbox").insert({
    account_id: opts.accountId ?? null,
    to_email: opts.to,
    subject: opts.subject,
    body: opts.body,
    kind: opts.kind,
    status: estourou ? "blocked_quota" : "queued",
  }).select("id").single();

  if (estourou) return { enviado: false, motivo: "limite diario de 5 e-mails atingido para esta conta", id: linha?.id };

  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) return { enviado: false, motivo: "RESEND_API_KEY ausente (fica na fila)", id: linha?.id };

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
      provider_id: dados?.id ?? null,
      sent_at: new Date().toISOString(),
    }).eq("id", linha!.id);
    return { enviado: true, id: linha!.id };
  } catch (e) {
    await svc.from("email_outbox").update({ status: "failed", error: (e as Error).message }).eq("id", linha!.id);
    return { enviado: false, motivo: (e as Error).message, id: linha?.id };
  }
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
  const { data: existente } = await svc.from("auth_codes").select("id,email").eq("user_id", uid).maybeSingle();
  let email = existente?.email as string | undefined;
  if (!email) { const { data } = await svc.auth.admin.getUserById(uid); email = data?.user?.email ?? undefined; }
  if (!email) return false;
  const dados = { user_id: uid, email, code_hash: bcrypt.hashSync(codigo12, 10), code_lookup: lookup, code_enc: codeEnc, recovery_email: conta.recovery_email ?? null };
  const { error } = existente
    ? await svc.from("auth_codes").update(dados).eq("id", existente.id)
    : await svc.from("auth_codes").insert(dados);
  return !error;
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
      const { data: conta } = await svc.from("accounts")
        .select("*").eq("recovery_email", email).limit(1).maybeSingle();

      // resposta neutra: não conta se o e-mail existe
      if (!conta || conta.recovery_email_verified !== true) return json({ ok: true, aviso: "Se este e-mail estiver cadastrado e verificado, o código chega em instantes." });

      const codigo = await decifrar(String(conta.code_enc));
      if (!(await sincronizarCodigoLogin(svc, conta, codigo))) return json({ ok: true, aviso: "Se este e-mail estiver cadastrado e verificado, o código chega em instantes." });
      const formatado = `${codigo.slice(0, 4)}-${codigo.slice(4, 8)}-${codigo.slice(8, 12)}`;
      const envio = await enviarEmail(svc, {
        accountId: conta.id,
        to: email,
        subject: "Seu código de acesso ao SKYNETchat",
        body: corpoRecuperacao(formatado, email),
        kind: "recovery",
      });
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

    // ---- novo código de segurança ----
    if (acao === "new-code") {
      const conta = await contaDaRequisicao(svc, req);
      if (!conta) return json({ ok: false, error: "Entre na conta primeiro." }, 401);
      if (!conta.recovery_email || conta.recovery_email_verified !== true) {
        return json({ ok: false, error: "Verifique seu e-mail de recuperação antes de gerar um novo código." }, 403);
      }
      const codigo = novoCodigo();
      if (!(await sincronizarCodigoLogin(svc, conta, normaliza(codigo)))) return json({ ok: false, error: "Não foi possível gerar um novo código agora. O código atual continua válido." }, 500);
      await svc.from("accounts").update({
        code_enc: await cifrar(normaliza(codigo)),
        code_hint: normaliza(codigo).slice(-4),
        updated_at: new Date().toISOString(),
      }).eq("id", conta.id);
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
        const { data: alt } = await svc.from("accounts").update({ tier }).eq("id", id).select("id");
        if (!alt?.length) return json({ ok: false, error: "Conta não encontrada." }, 404);
        return json({ ok: true, id, tier });
      }

      if (acao === "admin-set-role") {
        const id = String(corpo.accountId ?? corpo.id ?? "");
        const role = String(corpo.role ?? "").toLowerCase();
        if (!id || !["user", "admin", "dev"].includes(role)) return json({ ok: false, error: "Papel inválido." }, 400);
        if (id === conta.id && role !== "admin") return json({ ok: false, error: "Você não pode rebaixar a si mesmo." }, 400);
        const { data: alt } = await svc.from("accounts").update({ role }).eq("id", id).select("id");
        if (!alt?.length) return json({ ok: false, error: "Conta não encontrada." }, 404);
        return json({ ok: true, id, role });
      }

      if (acao === "admin-novo-codigo") {
        const id = String(corpo.accountId ?? corpo.id ?? "");
        const { data: alvo } = await svc.from("accounts").select("*").eq("id", id).maybeSingle();
        if (!alvo) return json({ ok: false, error: "Conta não encontrada." }, 404);
        const codigo = novoCodigo();
        await sincronizarCodigoLogin(svc, alvo, normaliza(codigo));
        await svc.from("accounts").update({
          code_enc: await cifrar(normaliza(codigo)),
          code_hint: normaliza(codigo).slice(-4),
          updated_at: new Date().toISOString(),
        }).eq("id", id);
        await svc.from("acc_sessions").update({ revoked: true }).eq("account_id", id);
        return json({ ok: true, codigo });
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
