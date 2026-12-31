// auth-code — autenticação por código de 12 dígitos (modelo do skynetchat.net real)
// signup: gera código, cria usuário, retorna código + sessão Supabase real
// login: valida código (bcrypt) e emite sessão real; se o código não casar,
//        aceita token de recuperação de uso único (recovery_tokens, ver abaixo)
//
// Diagnóstico (P0): toda falha de signup/login gera um correlation_id, logado
// no servidor com código/status/nome do erro (nunca segredo, código de acesso
// nem e-mail completo) e devolvido ao cliente junto de mensagem amigável em
// pt-BR. Código interno cru ("user_create", "code_store", "session_link"…)
// nunca vai na resposta. Detalhes e ordem de ativação: docs/auth-p0.md.
import { createClient } from "npm:@supabase/supabase-js@2";
import bcrypt from "npm:bcryptjs@2.4.3";
import { ipDe } from "../_shared/limite.ts";
import { turnstileValidar } from "../_shared/firebase.ts";
import { senhaInterna } from "../_shared/senha-interna.ts";
import {
  AVISO_SESSAO_PENDENTE,
  cifrarCodigoV1,
  MENSAGEM_ERRO_CADASTRO,
  MENSAGEM_ERRO_SESSAO,
  normalizarEmailRecuperacao,
  recoveryTokenUtilizavel,
  resumoErro,
} from "../_shared/auth-code-helpers.ts";

const SUPA_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PEPPER = Deno.env.get("AUTH_CODE_PEPPER")!;

const admin = createClient(SUPA_URL, SERVICE, { auth: { autoRefreshToken: false, persistSession: false } });
const LIMITE_HORA = 12;

// Log estruturado do servidor. `resumoErro` só extrai código/status/nome —
// a mensagem do erro nunca é logada (pode conter e-mail ou outro dado).
function logErro(etapa: string, correlationId: string, erro?: unknown) {
  console.error(JSON.stringify({
    nivel: "erro", funcao: "auth-code", etapa,
    correlation_id: correlationId, erro: resumoErro(erro),
  }));
}
function logAviso(etapa: string, correlationId: string, erro?: unknown) {
  console.warn(JSON.stringify({
    nivel: "aviso", funcao: "auth-code", etapa,
    correlation_id: correlationId, erro: resumoErro(erro),
  }));
}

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

type ResultadoMint =
  | { session: { access_token: string; refresh_token: string }; user: unknown; error?: undefined }
  | { error: true; session?: undefined };

// Emite sessão real via magiclink interno. Em falha, loga a etapa com o
// correlation_id e devolve só { error: true } — detalhe não vaza ao cliente.
async function mintSession(email: string, correlationId: string): Promise<ResultadoMint> {
  let hashedToken: string | undefined;
  try {
    const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
    if (error || !data?.properties?.hashed_token) {
      logErro("session_link", correlationId, error ?? { name: "sem_token" });
      return { error: true as const };
    }
    hashedToken = data.properties.hashed_token;
  } catch (e) {
    logErro("session_link", correlationId, e);
    return { error: true as const };
  }
  try {
    const r = await fetch(`${SUPA_URL}/auth/v1/verify`, {
      method: "POST",
      headers: { apikey: ANON, "Content-Type": "application/json" },
      body: JSON.stringify({ token_hash: hashedToken, type: "magiclink" }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.access_token || !j?.refresh_token) {
      logErro("session_verify", correlationId, { ...(j ?? {}), status: r.status });
      return { error: true as const };
    }
    return { session: { access_token: j.access_token, refresh_token: j.refresh_token }, user: j.user };
  } catch (e) {
    logErro("session_verify", correlationId, e);
    return { error: true as const };
  }
}

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });

// Resposta de erro amigável: mensagem pt-BR + correlation_id para suporte
// cruzar com o log do servidor. Nunca inclui código interno nem detalhe cru.
const erroAmigavel = (status: number, mensagem: string, correlationId: string) =>
  json(status, { ok: false, error: mensagem, message: mensagem, correlation_id: correlationId });

// Rollback best-effort: usuário Auth criado mas sem código gravado é órfão
// (ninguém consegue entrar nele) — apaga para não acumular lixo nem bloquear
// o e-mail derivado. Se apagar também falhar, só loga; o cliente já recebe
// o erro amigável do cadastro.
async function apagarUsuarioOrfao(userId: string, correlationId: string) {
  try {
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error) logErro("rollback_usuario_orfao", correlationId, error);
    else logAviso("rollback_usuario_orfao_ok", correlationId);
  } catch (e) {
    logErro("rollback_usuario_orfao", correlationId, e);
  }
}

// Signup sincroniza `accounts` (a tabela que o painel/`auth` usa): vincula
// auth_user_id + code_enc no formato v1:iv:ct (AES-256-GCM, CODE_ENC_KEY),
// code_hint e recovery_email normalizado ainda NÃO verificado. É best-effort:
// sem CODE_ENC_KEY ou com qualquer falha, loga e segue — o cadastro não pode
// falhar por isso; o painel sincroniza depois. Não duplica se já existir
// linha com esse auth_user_id (índice único parcial também protege a corrida).
async function sincronizarAccounts(
  authUserId: string, code: string, recoveryEmail: string | null, correlationId: string,
) {
  try {
    const chave = Deno.env.get("CODE_ENC_KEY") ?? "";
    if (!chave) {
      logAviso("accounts_sync_sem_code_enc_key", correlationId);
      return;
    }
    const { data: existente, error: erroBusca } = await admin
      .from("accounts").select("id").eq("auth_user_id", authUserId).maybeSingle();
    if (erroBusca) {
      logErro("accounts_sync_busca", correlationId, erroBusca);
      return;
    }
    if (existente) return;
    const { error: erroInsert } = await admin.from("accounts").insert({
      auth_user_id: authUserId,
      tier: "free",
      code_enc: await cifrarCodigoV1(code, chave),
      code_hint: code.slice(-4),
      recovery_email: recoveryEmail,
      recovery_email_verified: false,
    });
    // 23505 = outra frente criou a linha na corrida; não é falha do cadastro.
    if (erroInsert && resumoErro(erroInsert).codigo !== "23505") {
      logErro("accounts_sync_insert", correlationId, erroInsert);
    }
  } catch (e) {
    logErro("accounts_sync", correlationId, e);
  }
}

// Login com token de recuperação de uso único (12 dígitos enviados por e-mail
// pela frente de recuperação; tabela public.recovery_tokens criada em
// migration própria). token_lookup = HMAC-SHA256 hex com AUTH_CODE_PEPPER
// sobre 'recovery:' + dígitos — o token em claro nunca é gravado nem logado.
// Retorna: { session } | { mintFalhou: true } | null (token inválido/expirado/
// consumido/inexistente — o chamador responde o mesmo erro genérico de código
// inválido, sem revelar qual caso foi).
type ResultadoRecovery =
  | { session: { access_token: string; refresh_token: string }; mintFalhou?: undefined }
  | { mintFalhou: true; session?: undefined }
  | null;

async function tentarLoginRecovery(code: string, correlationId: string): Promise<ResultadoRecovery> {
  const lookup = await hmacHex("recovery:" + code);
  const { data: token, error: erroBusca } = await admin
    .from("recovery_tokens")
    .select("id, account_id, auth_user_id, expires_at, consumed_at")
    .eq("token_lookup", lookup)
    .maybeSingle();
  if (erroBusca) {
    // Fail-soft SÓ nesta consulta: se a migration ainda não foi aplicada em
    // produção (tabela inexistente), o login normal não pode quebrar — trata
    // como "sem token" e loga para a ausência ser diagnosticável.
    logAviso("recovery_token_consulta", correlationId, erroBusca);
    return null;
  }
  if (!token || !recoveryTokenUtilizavel(token)) return null;

  // E-mail interno da conta vem de auth_codes. Buscar ANTES de consumir:
  // se a conta não tiver linha lá, o token não é queimado à toa.
  const { data: conta, error: erroConta } = await admin
    .from("auth_codes").select("email").eq("user_id", token.auth_user_id).maybeSingle();
  if (erroConta) logErro("recovery_conta_busca", correlationId, erroConta);
  if (!conta?.email) return null;

  // Consumo atômico: só uma requisição vence o UPDATE com consumed_at null
  // (e ainda dentro da validade). Sem linha afetada = já consumido/expirado
  // numa corrida — mesmo erro genérico.
  const consumidoEm = new Date().toISOString();
  const { data: consumido, error: erroConsumo } = await admin
    .from("recovery_tokens")
    .update({ consumed_at: consumidoEm })
    .eq("id", token.id)
    .is("consumed_at", null)
    .gt("expires_at", consumidoEm)
    .select("id")
    .maybeSingle();
  if (erroConsumo) {
    logErro("recovery_token_consumo", correlationId, erroConsumo);
    return null;
  }
  if (!consumido) return null;

  const mint = await mintSession(conta.email, correlationId);
  if (mint.error) {
    // Nenhuma sessão foi entregue ao cliente; devolve o token (best-effort,
    // só a linha que nós consumimos) para a pessoa tentar de novo em vez de
    // ficar sem acesso por uma falha interna nossa.
    const { error: erroReverter } = await admin
      .from("recovery_tokens")
      .update({ consumed_at: null })
      .eq("id", token.id)
      .eq("consumed_at", consumidoEm);
    if (erroReverter) logErro("recovery_token_reverter", correlationId, erroReverter);
    return { mintFalhou: true as const };
  }
  return { session: mint.session };
}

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

  // Recuperação por código fica desativada até haver comprovação real do e-mail.
  // Nunca devolva um código novo nem uma sessão apenas com o e-mail de recuperação.
  if (action === "newcode") return json(410, { ok: false, error: "recovery_not_configured", message: "A recuperação segura ainda não está configurada. O código existente não foi alterado." });

  if (action === "signup" || action === "recover") {
    const ip = ipDe(req);
    if (!(await dentroDoLimite(ip))) return json(429, { ok: false, error: "muitas tentativas por hora" });
  }

  // Turnstile (fail-safe): a exigência só existe quando TURNSTILE_SECRET está
  // setado no backend. ATENÇÃO à ordem de ativação: ligar o secret exige que
  // o frontend JÁ deployado envie o token (VITE_TURNSTILE_SITE_KEY no build)
  // ANTES — senão todo cadastro passa a falhar na verificação. Sem o secret,
  // o cadastro segue funcionando (turnstileValidar é fail-open) e o limite
  // por IP acima continua valendo. O GET health expõe `turnstile_ativo`
  // para conferir o estado sem expor segredo. Ver docs/auth-p0.md.
  if (action === "signup" && (Deno.env.get("TURNSTILE_SECRET") ?? "")) {
    const captcha = await turnstileValidar(String(body.turnstile_token ?? body.cfToken ?? ""), ipDe(req));
    if (!captcha.ok) {
      return json(403, { ok: false, error: "Verificação de segurança falhou.", motivo: captcha.motivo });
    }
  }

  if (action === "signup") {
    const correlationId = crypto.randomUUID();
    const recoveryEmail = normalizarEmailRecuperacao(body.recovery_email);
    for (let attempt = 0; attempt < 3; attempt++) {
      const code = genCode();
      const lookup = await hmacHex(code);
      const existing = await admin.from("auth_codes").select("id").eq("code_lookup", lookup).maybeSingle();
      if (existing.error) {
        logErro("code_lookup", correlationId, existing.error);
        return erroAmigavel(500, MENSAGEM_ERRO_CADASTRO, correlationId);
      }
      if (existing.data) continue;
      const email = `skynet.${lookup.slice(0, 16)}@auth.skynet.chat`;
      // Senha interna forte (>=32, 4 classes, CSPRNG): política de senha do
      // provedor não pode mais derrubar o cadastro. Nunca é exibida/logada.
      let created: any = null;
      let uerr: unknown = null;
      try {
        const r = await admin.auth.admin.createUser({
          email, password: senhaInterna(), email_confirm: false,
        });
        created = r.data;
        uerr = r.error;
      } catch (e) {
        uerr = e;
      }
      if (uerr || !created?.user) {
        logErro("user_create", correlationId, uerr ?? { name: "sem_usuario" });
        // E-mail derivado já existe (ex.: órfão de tentativa anterior cujo
        // rollback falhou): tenta outro código em vez de falhar o cadastro.
        const codigoErro = resumoErro(uerr).codigo;
        if (codigoErro === "user_already_exists" || codigoErro === "email_exists") continue;
        return erroAmigavel(500, MENSAGEM_ERRO_CADASTRO, correlationId);
      }
      let ierr: unknown = null;
      try {
        const r = await admin.from("auth_codes").insert({
          user_id: created.user.id, email,
          code_hash: bcrypt.hashSync(code, 10),
          code_lookup: lookup,
          code_enc: await aesEncrypt(code),
          recovery_email: recoveryEmail,
        });
        ierr = r.error;
      } catch (e) {
        ierr = e;
      }
      if (ierr) {
        logErro("code_store", correlationId, ierr);
        // Sem código gravado o usuário é órfão: rollback best-effort.
        await apagarUsuarioOrfao(created.user.id, correlationId);
        // Colisão de unicidade numa corrida: outro código resolve.
        if (resumoErro(ierr).codigo === "23505") continue;
        return erroAmigavel(500, MENSAGEM_ERRO_CADASTRO, correlationId);
      }
      // Conta + código já valem a partir daqui. Sincroniza `accounts`
      // (best-effort) antes da sessão, para valer mesmo se a sessão falhar.
      await sincronizarAccounts(created.user.id, code, recoveryEmail, correlationId);
      const mint = await mintSession(email, correlationId);
      if (mint.error) {
        // NÃO apaga conta nem código: o código já é a credencial e a pessoa
        // entra com ele pelo login. Devolve o código com aviso de sessão
        // pendente em vez de um 500 que esconderia o código para sempre.
        return json(200, {
          ok: true, code, session: null, session_pending: true,
          message: AVISO_SESSAO_PENDENTE, correlation_id: correlationId,
        });
      }
      return json(200, { ok: true, code, session: mint.session });
    }
    logErro("code_collision", correlationId, { name: "tentativas_esgotadas" });
    return erroAmigavel(500, MENSAGEM_ERRO_CADASTRO, correlationId);
  }

  if (action === "get_code") {
    const bearer = req.headers.get("authorization") ?? "";
    const token = bearer.replace(/^Bearer\s+/i, "");
    if (!token) return json(401, { ok: false, error: "sem sessao" });
    const anon = createClient(SUPA_URL, Deno.env.get("SUPABASE_ANON_KEY") ?? "", { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: u, error: uerr } = await anon.auth.getUser(token);
    if (uerr || !u?.user) return json(401, { ok: false, error: "sessao invalida" });
    const { data: row } = await admin.from("auth_codes").select("code_enc").eq("user_id", u.user.id).maybeSingle();
    if (!row?.code_enc) return json(404, { ok: false, error: "sem codigo" });
    return json(200, { ok: true, code: await aesDecrypt(row.code_enc) });
  }

  if (action === "set_recovery_email") {
    const bearer = req.headers.get("authorization") ?? "";
    const token = bearer.replace(/^Bearer\s+/i, "");
    if (!token) return json(401, { ok: false, error: "sem sessao" });
    const anon = createClient(SUPA_URL, Deno.env.get("SUPABASE_ANON_KEY") ?? "", { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: u, error: uerr } = await anon.auth.getUser(token);
    if (uerr || !u?.user) return json(401, { ok: false, error: "sessao invalida" });
    const email = normalizarEmailRecuperacao(body.email);
    if (!email) return json(400, { ok: false, error: "email invalido" });
    const { error: upderr } = await admin.from("auth_codes").update({ recovery_email: email }).eq("user_id", u.user.id);
    if (upderr) return json(500, { ok: false, error: "falha ao salvar" });
    return json(200, { ok: true, email });
  }

  if (action === "login") {
    const correlationId = crypto.randomUUID();
    const ip = ipDe(req);
    const desde = new Date(Date.now() - 3600_000).toISOString();
    const { count } = await admin.from("auth_attempts").select("ip", { count: "exact", head: true }).eq("ip", ip).gte("at", desde);
    if ((count ?? 0) >= 10) return json(429, { ok: false, error: "muitas tentativas. tente novamente em alguns minutos" });
    await admin.from("auth_attempts").insert({ ip });
    const code = String(body.code || "").replace(/\D/g, "");
    if (code.length !== 12) return json(400, { ok: false, error: "codigo invalido" });
    const lookup = await hmacHex(code);
    const { data: row, error: erroBusca } = await admin.from("auth_codes").select("email, code_hash").eq("code_lookup", lookup).maybeSingle();
    if (erroBusca) {
      logErro("login_code_lookup", correlationId, erroBusca);
      return erroAmigavel(500, MENSAGEM_ERRO_SESSAO, correlationId);
    }
    if (row && bcrypt.compareSync(code, row.code_hash)) {
      const mint = await mintSession(row.email, correlationId);
      if (mint.error) return erroAmigavel(500, MENSAGEM_ERRO_SESSAO, correlationId);
      return json(200, { ok: true, session: mint.session });
    }
    // Não casou como código da conta: pode ser token de recuperação de uso
    // único. Inválido/expirado/consumido cai no mesmo erro genérico abaixo.
    const recovery = await tentarLoginRecovery(code, correlationId);
    if (recovery?.session) {
      // recovery:true orienta o frontend a mandar gerar um código novo no
      // painel (o token era de uso único e já foi consumido).
      return json(200, { ok: true, session: recovery.session, recovery: true });
    }
    if (recovery?.mintFalhou) return erroAmigavel(500, MENSAGEM_ERRO_SESSAO, correlationId);
    return json(401, { ok: false, error: "codigo invalido" });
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
