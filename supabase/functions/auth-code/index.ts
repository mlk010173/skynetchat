// auth-code — autenticação por código de 12 dígitos (modelo do skynetchat.net real)
// signup: gera código, cria usuário, retorna código + sessão Supabase real
// login: valida código (bcrypt) e emite sessão real
import { createClient } from "npm:@supabase/supabase-js@2";
import bcrypt from "npm:bcryptjs@2.4.3";
import { ipDe } from "../_shared/limite.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { turnstileValidar } from "../_shared/firebase.ts";
import { senhaInterna } from "../_shared/senha-interna.ts";
import { formatarCodigo12, rotacaoPendente } from "../_shared/recuperacao-adm.ts";
import { invalidarSessoesDaConta, jwtInvalidadoParaAuthUser } from "../_shared/sessao.ts";

const SUPA_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PEPPER = Deno.env.get("AUTH_CODE_PEPPER")!;

const admin = createClient(SUPA_URL, SERVICE, { auth: { autoRefreshToken: false, persistSession: false } });
const LIMITE_HORA = 12;

const enc = new TextEncoder();
async function hmacHex(msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(PEPPER), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function aesDecrypt(encB64: string): Promise<string> {
  const raw = Uint8Array.from(atob(encB64), (c) => c.charCodeAt(0));
  const iv = raw.slice(0, 12);
  const ct = raw.slice(12);
  const key = await crypto.subtle.importKey("raw", enc.encode(PEPPER).slice(0, 32), "AES-GCM", false, ["decrypt"]);
  const out = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return new TextDecoder().decode(out);
}

async function aesEncrypt(plain: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(PEPPER).slice(0, 32), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plain)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return btoa(String.fromCharCode(...out));
}

function genCode(): string {
  const d = crypto.getRandomValues(new Uint32Array(12));
  return Array.from(d, (n) => String(n % 10)).join("");
}

// accounts.code_enc usa outro formato (v1:iv:ct, chave CODE_ENC_KEY —
// ver functions/auth). Para rotacionar sincronizado é preciso cifrar
// nos dois formatos; sem CODE_ENC_KEY a rotação é pulada (login segue).
async function cifrarCodigoConta(codigo12: string): Promise<string | null> {
  const raw = Deno.env.get("CODE_ENC_KEY") ?? "";
  if (!raw) return null;
  try {
    const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(codigo12));
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
    return `v1:${b64(iv)}:${b64(new Uint8Array(ct))}`;
  } catch {
    return null;
  }
}

async function gravarCodigoAuthCodes(userId: string, codigo12: string): Promise<boolean> {
  const { data: alt, error } = await admin.from("auth_codes").update({
    code_hash: bcrypt.hashSync(codigo12, 10),
    code_lookup: await hmacHex(codigo12),
    code_enc: await aesEncrypt(codigo12),
  }).eq("user_id", userId).select("id");
  return !error && !!alt?.length;
}

/**
 * Rotação pós-uso da recuperação neste login: se accounts marca
 * code_recovery_pending_at para este usuário, reivindica (claim
 * atômico), gera código novo e sincroniza auth_codes + accounts.
 * Retorna o código novo formatado ou null. Falha em qualquer passo
 * restaura a pendência e retorna null — o login NUNCA quebra por isso
 * e o código usado continua valendo até uma rotação dar certo.
 */
async function rotacionarSeRecuperacaoPendente(
  userId: string,
  codigoUsado: string,
): Promise<{ codigo: string; invalidadoEm: string | null } | null> {
  try {
    const { data: conta } = await admin.from("accounts")
      .select("id, code_recovery_pending_at").eq("auth_user_id", userId).maybeSingle();
    if (!conta || !rotacaoPendente(conta.code_recovery_pending_at)) return null;
    const { data: reivindicado, error: erroClaim } = await admin
      .rpc("reivindicar_rotacao_recuperacao", { p_account_id: conta.id });
    if (erroClaim || !reivindicado) return null;

    const restaurar = async () => {
      await admin.from("accounts")
        .update({ code_recovery_pending_at: String(reivindicado) })
        .eq("id", conta.id).is("code_recovery_pending_at", null)
        .then(() => {}, () => {});
    };

    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const novo = genCode();
      if (novo === codigoUsado) continue;
      const encConta = await cifrarCodigoConta(novo);
      if (!encConta) { await restaurar(); return null; }
      if (!(await gravarCodigoAuthCodes(userId, novo))) continue;
      const dadosConta: Record<string, unknown> = {
        code_enc: encConta,
        code_hint: novo.slice(-4),
        code_recovery_pending_at: null,
        updated_at: new Date().toISOString(),
      };
      let { data: alt, error } = await admin.from("accounts").update(dadosConta).eq("id", conta.id).select("id");
      if (error && /code_recovery_pending_at/.test(error.message)) {
        delete dadosConta.code_recovery_pending_at;
        ({ data: alt, error } = await admin.from("accounts").update(dadosConta).eq("id", conta.id).select("id"));
      }
      if (!error && alt?.length) {
        // Item 4: sessões anteriores morrem (opacas + JWT por iat +
        // refresh apagado). A sessão NOVA deste login é cunhada depois,
        // já fora da janela de invalidação.
        const invalidadoEm = await invalidarSessoesDaConta(String(conta.id), admin);
        return { codigo: formatarCodigo12(novo), invalidadoEm };
      }
      // accounts não trocou: volta auth_codes ao código usado.
      await gravarCodigoAuthCodes(userId, codigoUsado).catch(() => false);
      await restaurar();
      return null;
    }
    await restaurar();
    return null;
  } catch (e) {
    console.error("auth-code rotacao recuperacao", (e as Error).message);
    return null;
  }
}

async function mintSession(email: string) {
  const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (error || !data?.properties?.hashed_token) return { error: "session_link: " + (error ? JSON.stringify(error) : "no token") };
  const r = await fetch(`${SUPA_URL}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: ANON, "Content-Type": "application/json" },
    body: JSON.stringify({ token_hash: data.properties.hashed_token, type: "magiclink" }),
  });
  const j = await r.json();
  if (!r.ok) return { error: j.msg || "session_verify" };
  return { session: { access_token: j.access_token, refresh_token: j.refresh_token }, user: j.user };
}

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });

// IP vem de ipDe() (_shared/limite.ts): cf-connecting-ip antes de x-forwarded-for,
// porque x-forwarded-for é forjável pelo cliente e liberava cadastro ilimitado.
async function dentroDoLimite(ip: string): Promise<boolean> {
  const desde = new Date(Date.now() - 3600_000).toISOString();
  const chave = `sgn:${ip}`;
  const { count } = await admin
    .from("anon_requests")
    .select("id", { count: "exact", head: true })
    .eq("ip", chave)
    .gte("created_at", desde);
  // conta ANTES de gravar: o insert vinha primeiro e o próprio pedido entrava na conta
  if ((count ?? 0) >= LIMITE_HORA) return false;
  await admin.from("anon_requests").insert({ ip: chave });
  return true;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type" } });
  if (req.method === "GET") return json(200, { ok: true, turnstile_ativo: !!(Deno.env.get("TURNSTILE_SECRET") ?? ""), limite_por_hora: LIMITE_HORA, acoes: ["signup", "login", "recover"] });
  let body: any = {};
  try { body = await req.json(); } catch { return json(400, { ok: false, error: "bad_request" }); }
  const action = String(body.action || "");
  // Manutenção: cadastro novo 503 p/ não-admin; login/recover passam
  // (admin nunca trancado fora — break-glass p/ desligar).
  if (action === "signup") {
    const bloqueioManut = await guardManutencao(req, {
      cors: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type" },
    });
    if (bloqueioManut) return bloqueioManut;
  }

  // Recuperação por código fica desativada até haver comprovação real do e-mail.
  // Nunca devolva um código novo nem uma sessão apenas com o e-mail de recuperação.
  if (action === "newcode") return json(410, { ok: false, error: "recovery_not_configured", message: "A recuperação segura ainda não está configurada. O código existente não foi alterado." });

  if (action === "signup" || action === "recover") {
    const ip = ipDe(req);
    if (!(await dentroDoLimite(ip))) return json(429, { ok: false, error: "muitas tentativas por hora" });
  }

  // Cadastro: valida o Turnstile sempre que a proteção estiver configurada.
  // Sem o secret o cadastro segue funcionando (turnstileValidar é fail-open),
  // mas o limite por IP acima já é real e não dá mais para forjar o cabeçalho.
  if (action === "signup" && (Deno.env.get("TURNSTILE_SECRET") ?? "")) {
    const captcha = await turnstileValidar(String(body.turnstile_token ?? body.cfToken ?? ""), ipDe(req));
    if (!captcha.ok) {
      return json(403, { ok: false, error: "Verificação de segurança falhou.", motivo: captcha.motivo });
    }
  }

  if (action === "signup") {
    const recoveryEmailBruto = typeof body.recovery_email === "string" ? body.recovery_email.trim().toLowerCase() : "";
    const recoveryEmail = /.+@.+\..+/.test(recoveryEmailBruto) ? recoveryEmailBruto : null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const code = genCode();
      const lookup = await hmacHex(code);
      const existing = await admin.from("auth_codes").select("id").eq("code_lookup", lookup).maybeSingle();
      if (existing.data) continue;
      const email = `skynet.${lookup.slice(0, 16)}@auth.skynet.chat`;
      // senhaInterna() satisfaz a política do Auth (minúscula+maiúscula+dígito);
      // UUID puro é hex minúsculo e era recusado com 422 (ver _shared/senha-interna.ts).
      // email_confirm: o endereço é sintético, sem caixa postal para confirmar.
      const { data: created, error: uerr } = await admin.auth.admin.createUser({
        email, password: senhaInterna(), email_confirm: true,
      });
      if (uerr || !created?.user) {
        // Cliente recebe erro genérico; o motivo real fica no log da função.
        console.error("auth-code signup user_create", uerr?.status, uerr?.code, uerr?.message);
        return json(500, { ok: false, error: "user_create", message: "Não foi possível criar a conta agora. Tente novamente em alguns minutos." });
      }
      const { error: ierr } = await admin.from("auth_codes").insert({
        user_id: created.user.id, email,
        code_hash: bcrypt.hashSync(code, 10),
        code_lookup: lookup,
        code_enc: await aesEncrypt(code),
        // Só sincroniza depois que accounts aceitar o e-mail: se ele já
        // estiver em outra conta (índice único), a conta nova nasce sem
        // vínculo em vez de falhar 500 e virar oráculo de enumeração.
        recovery_email: null,
      });
      if (ierr) {
        console.error("auth-code signup code_store", ierr.code, ierr.message);
        // Sem código gravado o usuário sintético é órfão: desfaz para o retry ser limpo.
        await admin.auth.admin.deleteUser(created.user.id);
        return json(500, { ok: false, error: "code_store", message: "Não foi possível gerar o código agora. Tente novamente em alguns minutos." });
      }
      // Dual identity nasce unificada: accounts já existe (mesmo código,
      // auth_user_id vinculado) em vez de só aparecer quando a tela Conta
      // chama auth?action=session. Sem isto, cota/memória chaveavam pelo
      // uid do Auth e mudavam de dono no meio da vida da conta.
      // recovery_email entra NÃO verificado (verificação é o fluxo de
      // 8 dígitos em functions/auth); ele não libera recuperação sozinho.
      const encConta = await cifrarCodigoConta(code);
      const inserirConta = (emailRecuperacao: string | null) => admin.from("accounts").insert({
        auth_user_id: created.user.id,
        tier: "free",
        code_enc: encConta,
        code_hint: code.slice(-4),
        recovery_email: emailRecuperacao,
        recovery_email_verified: false,
      });
      let contaComEmail = !!recoveryEmail;
      let { error: aerr } = encConta
        ? await inserirConta(recoveryEmail)
        : { error: new Error("CODE_ENC_KEY ausente") };
      if (aerr && recoveryEmail && (aerr as any).code === "23505") {
        // E-mail já presente em outra conta (ou corrida entre signups):
        // repete sem o vínculo, sem apagar usuário/código e com a mesma
        // resposta do signup normal — nada revela que o e-mail era usado.
        contaComEmail = false;
        ({ error: aerr } = await inserirConta(null));
      }
      if (aerr) {
        // Sem aerr.message no log: detalhe de unicidade pode conter o e-mail.
        console.error("auth-code signup account_store", (aerr as any).code ?? "");
        await admin.from("auth_codes").delete().eq("user_id", created.user.id);
        await admin.auth.admin.deleteUser(created.user.id);
        return json(500, { ok: false, error: "account_store", message: "Não foi possível criar a conta agora. Tente novamente em alguns minutos." });
      }
      if (contaComEmail && recoveryEmail) {
        const { error: serr } = await admin.from("auth_codes")
          .update({ recovery_email: recoveryEmail }).eq("user_id", created.user.id);
        if (serr) {
          // Sincronização falhou: limpa o vínculo em accounts e segue com
          // a conta criada, em vez de destruir usuário/código por isso.
          console.error("auth-code signup recovery_sync", serr.code ?? "");
          await admin.from("accounts").update({ recovery_email: null, recovery_email_verified: false })
            .eq("auth_user_id", created.user.id);
        }
      }
      const mint = await mintSession(email);
      if (mint.error) {
        console.error("auth-code signup session", mint.error);
        // O código nunca chegou ao usuário: desfaz conta e código para não
        // deixar uma conta inacessível ocupando o lookup.
        await admin.from("accounts").delete().eq("auth_user_id", created.user.id);
        await admin.from("auth_codes").delete().eq("user_id", created.user.id);
        await admin.auth.admin.deleteUser(created.user.id);
        return json(500, { ok: false, error: "session_create", message: "Não foi possível iniciar a sessão agora. Tente novamente em alguns minutos." });
      }
      return json(200, { ok: true, code, session: mint.session });
    }
    return json(500, { ok: false, error: "code_collision" });
  }

  // Desligado: devolvia o código PERMANENTE a qualquer JWT válido, sem
  // reautenticação — sessão roubada de 1h virava acesso para sempre
  // (provado ao vivo na auditoria 2026-12-31). Frontend não usa; quem
  // perdeu o código usa a recuperação por e-mail verificado ou gera um
  // novo na aba Conta (new-code, que rotaciona e invalida sessões).
  if (action === "get_code") {
    return json(410, {
      ok: false,
      error: "get_code_disabled",
      message: "O código não é exibido de novo. Use a recuperação por e-mail verificado ou gere um código novo na aba Conta.",
    });
  }

  // Desligado: gravava e-mail de recuperação SEM verificação. O caminho
  // seguro é functions/auth?action=recovery-email (+ recovery-email-verify):
  // o novo só troca/desverifica depois que o código de 8 dígitos confirma,
  // e a confirmação sincroniza auth_codes.recovery_email.
  if (action === "set_recovery_email") {
    return json(410, {
      ok: false,
      error: "use_verified_flow",
      message: "Use a verificação por código de 8 dígitos na aba Conta para trocar o e-mail de recuperação.",
    });
  }

  if (action === "login") {
    const ip = ipDe(req);
    const desde = new Date(Date.now() - 3600_000).toISOString();
    const { count } = await admin.from("auth_attempts").select("ip", { count: "exact", head: true }).eq("ip", ip).gte("at", desde);
    if ((count ?? 0) >= 10) return json(429, { ok: false, error: "muitas tentativas. tente novamente em alguns minutos" });
    await admin.from("auth_attempts").insert({ ip });
    const code = String(body.code || "").replace(/\D/g, "");
    if (code.length !== 12) return json(400, { ok: false, error: "codigo invalido" });
    const lookup = await hmacHex(code);
    const { data: row } = await admin.from("auth_codes").select("user_id, email, code_hash").eq("code_lookup", lookup).maybeSingle();
    if (!row || !bcrypt.compareSync(code, row.code_hash)) return json(401, { ok: false, error: "codigo invalido" });
    // Conta bloqueada não cunha sessão nova por aqui (antes o bloqueio de
    // accounts era ignorado neste login e o JWT novo passava em tudo que
    // só confere o Auth). Erro no lookup também recusa (fail-closed);
    // sem linha em accounts (conta antiga só-Auth) o login segue.
    if (row.user_id) {
      const { data: contaBloqueio, error: erroBloqueio } = await admin
        .from("accounts").select("blocked").eq("auth_user_id", row.user_id).maybeSingle();
      if (erroBloqueio || contaBloqueio?.blocked) {
        return json(403, { ok: false, error: "conta bloqueada" });
      }
    }
    // Código vindo de recuperação por e-mail morre neste uso. Rotaciona
    // ANTES de cunhar a sessão: a rotação invalida JWT/opacas anteriores
    // (item 4) e a sessão nova nasce depois da invalidação. Se a
    // rotação falhar, o login segue com o código usado (nunca quebra).
    const rotacao = row.user_id
      ? await rotacionarSeRecuperacaoPendente(String(row.user_id), code)
      : null;
    if (rotacao?.invalidadoEm) {
      // iat tem granularidade de segundo e token do mesmo segundo da
      // invalidação é recusado: espera o segundo virar p/ cunhar.
      const esperaMs = Date.parse(rotacao.invalidadoEm) + 1000 - Date.now();
      if (esperaMs > 0 && esperaMs <= 1500) {
        await new Promise((r) => setTimeout(r, esperaMs));
      }
    }
    const mint = await mintSession(row.email);
    if (mint.error) return json(500, { ok: false, error: mint.error });
    return json(200, {
      ok: true,
      session: mint.session,
      ...(rotacao
        ? { codeRotated: true, newCode: rotacao.codigo, aviso: "O código de recuperação deixou de valer. Guarde o código novo." }
        : {}),
    });
  }

  if (action === "recover") {
    const email = String(body.email || "").trim().toLowerCase();
    if (!/.+@.+\..+/.test(email)) return json(400, { ok: false, error: "email invalido" });
    // Resposta uniforme: não revelar se existe uma conta com esse e-mail.
    // O envio precisa ser implementado e verificado antes de habilitar a recuperação.
    return json(200, { ok: true, pending: "smtp" });
  }

  return json(400, { ok: false, error: "acao desconhecida" });
});
