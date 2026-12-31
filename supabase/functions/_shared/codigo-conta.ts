// codigo-conta — unificação dos dois sistemas de código de 12 dígitos.
//
// Fonte da verdade do login: `auth_codes` (função auth-code; bcrypt +
// lookup HMAC com AUTH_CODE_PEPPER + code_enc AES-GCM com chave
// PEPPER[0:32], formato base64(iv||ct)).
// Painel/conta: `accounts` (função auth; code_enc "v1:iv:ct" AES-256-GCM
// com CODE_ENC_KEY base64). `accounts.auth_user_id` liga os dois mundos.
//
// Regras (frente B, 2026-12-31; plano em docs/auth-p0-unificacao.md):
//  - toda rotação escreve nos DOIS sistemas quando há auth_user_id com
//    linha em auth_codes; sem PEPPER, a rotação falha fechada ANTES de
//    tocar em accounts (nunca divergir em silêncio);
//  - conta legada só-accounts (sem auth_user_id) continua funcionando e a
//    rotação mexe só em accounts, avisando o escopo na resposta;
//  - sincronização oportunista nunca tranca ninguém: leitura não
//    sobrescreve código divergente, só registra log.
//
// Este módulo não lê Deno.env nem importa bcrypt: chaves e o hash entram
// por parâmetro (testável em Node; quem chama injeta npm:bcryptjs@2.4.3,
// o mesmo da auth-code).

export type Svc = any; // cliente supabase-js com service_role (estrutural)

export class ErroRotacao extends Error {
  codigo: string;
  constructor(codigo: string, mensagem: string) {
    super(mensagem);
    this.codigo = codigo;
  }
}

// ---------- geração sem viés ----------
/** 12 dígitos, CSPRNG com rejection sampling (byte >= 250 é descartado,
 *  porque 256 não é múltiplo de 10 e `byte % 10` enviesaria 0–5). */
export function gerarCodigo12(): string {
  const digitos: string[] = [];
  while (digitos.length < 12) {
    const buf = crypto.getRandomValues(new Uint8Array(24));
    for (const b of buf) {
      if (b >= 250) continue;
      digitos.push(String(b % 10));
      if (digitos.length === 12) break;
    }
  }
  return digitos.join("");
}

export const normalizarCodigo = (c: string): string => String(c ?? "").replace(/\D/g, "");
export const formatarCodigo = (c: string): string => {
  const n = normalizarCodigo(c);
  return `${n.slice(0, 4)}-${n.slice(4, 8)}-${n.slice(8, 12)}`;
};

// ---------- base64 ----------
const b64encode = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const b64decode = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------- formato accounts: "v1:<iv b64>:<ct b64>", CODE_ENC_KEY b64 ----------
async function chaveAccounts(codeEncKeyB64: string, uso: "encrypt" | "decrypt"): Promise<CryptoKey> {
  if (!codeEncKeyB64) throw new ErroRotacao("code_enc_key_ausente", "CODE_ENC_KEY ausente no servidor.");
  const bytes = b64decode(codeEncKeyB64);
  if (![16, 24, 32].includes(bytes.length)) {
    throw new ErroRotacao("code_enc_key_invalida", "CODE_ENC_KEY não decodifica para 16/24/32 bytes.");
  }
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [uso]);
}

export async function cifrarAccounts(codigo: string, codeEncKeyB64: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await chaveAccounts(codeEncKeyB64, "encrypt"),
    new TextEncoder().encode(normalizarCodigo(codigo)),
  );
  return `v1:${b64encode(iv)}:${b64encode(new Uint8Array(ct))}`;
}

export async function decifrarAccounts(pacote: string, codeEncKeyB64: string): Promise<string> {
  const partes = String(pacote ?? "").split(":");
  if (partes.length !== 3 || partes[0] !== "v1") throw new Error("code_enc de accounts em formato desconhecido");
  const claro = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64decode(partes[1]) },
    await chaveAccounts(codeEncKeyB64, "decrypt"),
    b64decode(partes[2]),
  );
  return new TextDecoder().decode(claro);
}

// ---------- formato auth_codes: base64(iv||ct), chave = PEPPER[0:32] ----------
function bytesPepper(pepper: string): Uint8Array {
  if (!pepper) throw new ErroRotacao("pepper_ausente", "AUTH_CODE_PEPPER ausente no servidor.");
  const bytes = new TextEncoder().encode(pepper).slice(0, 32);
  if (![16, 24, 32].includes(bytes.length)) {
    throw new ErroRotacao(
      "pepper_invalido",
      "AUTH_CODE_PEPPER inválido: PEPPER[0:32] precisa ter 16/24/32 bytes (use 32+; é a chave AES da auth-code).",
    );
  }
  return bytes;
}

export async function cifrarAuthCodes(codigo: string, pepper: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytesPepper(pepper), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(normalizarCodigo(codigo))),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64encode(out);
}

export async function decifrarAuthCodes(pacote: string, pepper: string): Promise<string> {
  const raw = b64decode(String(pacote ?? ""));
  if (raw.length <= 12) throw new Error("code_enc de auth_codes curto demais");
  const key = await crypto.subtle.importKey("raw", bytesPepper(pepper), "AES-GCM", false, ["decrypt"]);
  const claro = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, raw.slice(12));
  return new TextDecoder().decode(claro);
}

/** Lookup HMAC-SHA256 hex do código, idêntico ao da auth-code. */
export async function lookupHmac(codigo: string, pepper: string): Promise<string> {
  if (!pepper) throw new ErroRotacao("pepper_ausente", "AUTH_CODE_PEPPER ausente no servidor.");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(normalizarCodigo(codigo)));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- leitura de auth_codes ----------
export type LinhaAuthCodes = {
  id: string;
  user_id: string;
  email: string | null;
  code_lookup: string | null;
  code_enc: string | null;
};

/** Linha de auth_codes do usuário, ou null se não houver.
 *  Erro de consulta LANÇA (quem chama decide fail-open/closed). */
export async function linhaAuthCodes(svc: Svc, authUserId: string): Promise<LinhaAuthCodes | null> {
  const { data, error } = await svc
    .from("auth_codes")
    .select("id, user_id, email, code_lookup, code_enc")
    .eq("user_id", authUserId)
    .maybeSingle();
  if (error) throw new Error(`auth_codes: ${error.message ?? "erro de consulta"}`);
  return (data as LinhaAuthCodes | null) ?? null;
}

/** O código (12 dígitos) é o mesmo que está em auth_codes? Compara pelo
 *  lookup HMAC — não precisa decifrar nada. */
export async function codigoConfereAuthCodes(
  codigo: string,
  linha: LinhaAuthCodes,
  pepper: string,
): Promise<boolean> {
  if (!linha.code_lookup) return false;
  return (await lookupHmac(codigo, pepper)) === linha.code_lookup;
}

// ---------- rotação sincronizada ----------
export type EscopoRotacao =
  | "sincronizado" // accounts + auth_codes (login real muda junto)
  | "somente-accounts-legado" // sem auth_user_id: só o painel conhece esse código
  | "somente-accounts-sem-auth-codes"; // tem auth_user_id, mas nenhuma linha em auth_codes

export type ResultadoRotacao = {
  codigo: string; // formatado 0000-0000-0000
  escopo: EscopoRotacao;
  authUserId: string | null;
  emailAuthCodes: string | null; // p/ decidir rotação de senha sintética
};

export type OpcoesRotacao = {
  pepper: string; // AUTH_CODE_PEPPER (pode ser "" — ver regras abaixo)
  codeEncKey: string; // CODE_ENC_KEY base64
  hashCodigo: (codigo: string) => string; // bcrypt.hashSync(codigo, 10)
};

/**
 * Gera um código novo e grava nos dois sistemas.
 *
 * Fail-closed: se a conta tem linha em auth_codes e falta PEPPER (ou a
 * consulta a auth_codes falha), lança ErroRotacao ANTES de alterar
 * qualquer tabela — accounts nunca muda sozinho divergindo do login.
 * Exceções (nada para divergir): conta sem auth_user_id (legado) e conta
 * com auth_user_id mas comprovadamente sem linha em auth_codes.
 *
 * Sem transação entre as duas tabelas (PostgREST): grava auth_codes
 * primeiro; se accounts falhar, tenta restaurar auth_codes ao valor
 * anterior e lança erro dizendo se a restauração funcionou.
 *
 * O e-mail sintético (skynet.<lookup16>@auth.skynet.chat) NÃO muda: ele é
 * só o identificador do usuário Supabase; o login por código resolve pelo
 * code_lookup e emite sessão para row.email, então continua válido.
 */
export async function rotacionarCodigoConta(
  svc: Svc,
  conta: Record<string, any>,
  opts: OpcoesRotacao,
): Promise<ResultadoRotacao> {
  const authUserId: string | null = conta.auth_user_id ?? null;
  let linha: LinhaAuthCodes | null = null;
  if (authUserId) {
    try {
      linha = await linhaAuthCodes(svc, authUserId);
    } catch (e) {
      throw new ErroRotacao(
        "auth_codes_indisponivel",
        `Não foi possível conferir auth_codes; código NÃO foi alterado. (${(e as Error).message})`,
      );
    }
  }
  const sincronizar = !!linha;
  if (sincronizar && !opts.pepper) {
    throw new ErroRotacao(
      "pepper_ausente",
      "AUTH_CODE_PEPPER ausente: rotação recusada para não divergir accounts de auth_codes. Código atual continua válido.",
    );
  }
  if (!opts.codeEncKey) {
    throw new ErroRotacao("code_enc_key_ausente", "CODE_ENC_KEY ausente: código NÃO foi alterado.");
  }

  // gera evitando colisão de lookup com outra conta (unique em code_lookup)
  let codigo = "";
  let lookup = "";
  for (let tentativa = 0; tentativa < 5; tentativa++) {
    codigo = gerarCodigo12();
    if (!sincronizar) break;
    lookup = await lookupHmac(codigo, opts.pepper);
    const { data: colisao, error } = await svc
      .from("auth_codes")
      .select("id")
      .eq("code_lookup", lookup)
      .maybeSingle();
    if (error) {
      throw new ErroRotacao("auth_codes_indisponivel", "Não foi possível conferir colisão de código; nada foi alterado.");
    }
    if (!colisao) break;
    codigo = "";
  }
  if (!codigo) throw new ErroRotacao("colisao", "Colisão repetida ao gerar código; tente de novo.");

  const agora = new Date().toISOString();
  const novoAccounts = {
    code_enc: await cifrarAccounts(codigo, opts.codeEncKey),
    code_hint: codigo.slice(-4),
    updated_at: agora,
  };

  if (sincronizar && linha) {
    const anterior = {
      code_hash: undefined as string | undefined, // preenchido abaixo se preciso restaurar
      code_lookup: linha.code_lookup,
      code_enc: linha.code_enc,
    };
    const { data: atual } = await svc.from("auth_codes").select("code_hash").eq("id", linha.id).maybeSingle();
    anterior.code_hash = atual?.code_hash;

    const { error: erroAuthCodes } = await svc
      .from("auth_codes")
      .update({
        code_hash: opts.hashCodigo(codigo),
        code_lookup: lookup,
        code_enc: await cifrarAuthCodes(codigo, opts.pepper),
      })
      .eq("id", linha.id);
    if (erroAuthCodes) {
      throw new ErroRotacao("auth_codes_update", `Falha ao gravar auth_codes; código NÃO foi alterado. (${erroAuthCodes.message})`);
    }
    const { error: erroAccounts } = await svc.from("accounts").update(novoAccounts).eq("id", conta.id);
    if (erroAccounts) {
      const { error: erroRestore } = await svc
        .from("auth_codes")
        .update({ code_hash: anterior.code_hash, code_lookup: anterior.code_lookup, code_enc: anterior.code_enc })
        .eq("id", linha.id);
      throw new ErroRotacao(
        erroRestore ? "divergencia_critica" : "accounts_update",
        erroRestore
          ? "CRÍTICO: auth_codes mudou, accounts falhou e a restauração também falhou — sistemas divergentes, resolver manualmente. O código novo vale para o login (auth-code)."
          : `Falha ao gravar accounts; auth_codes foi restaurado e o código antigo continua válido. (${erroAccounts.message})`,
      );
    }
    return { codigo: formatarCodigo(codigo), escopo: "sincronizado", authUserId, emailAuthCodes: linha.email };
  }

  const { error: erroAccounts } = await svc.from("accounts").update(novoAccounts).eq("id", conta.id);
  if (erroAccounts) {
    throw new ErroRotacao("accounts_update", `Falha ao gravar accounts; código NÃO foi alterado. (${erroAccounts.message})`);
  }
  return {
    codigo: formatarCodigo(codigo),
    escopo: authUserId ? "somente-accounts-sem-auth-codes" : "somente-accounts-legado",
    authUserId,
    emailAuthCodes: null,
  };
}

// ---------- revogação de sessões Supabase (best-effort) ----------
export type ResultadoRevogacaoSupabase = {
  tentado: boolean;
  sessoesApagadas: boolean | null; // null = não tentado/não aplicável
  senhaSinteticaRotacionada: boolean | null;
  detalhe: string;
};

const DOMINIO_SINTETICO = "@auth.skynet.chat";

/**
 * Revoga as sessões Supabase do usuário após rotação de código.
 * 1) Se o e-mail for sintético (@auth.skynet.chat — ninguém digita essa
 *    senha; o login é por código/magiclink), rotaciona a senha do usuário
 *    para um valor forte descartado.
 * 2) DELETE {SUPABASE_URL}/auth/v1/admin/users/{id}/sessions (GoTrue
 *    admin, service_role) apaga as sessões/refresh tokens.
 * Best-effort e honesto: nunca lança; o resultado vai na resposta para o
 * frontend avisar que a sessão atual caiu (ou que a revogação foi parcial).
 * Access tokens JWT já emitidos podem valer até expirar — por isso o
 * campo se chama sessoesRevogadas "parcial" quando algo falha.
 */
export async function revogarSessoesSupabase(
  svc: Svc,
  opts: { supabaseUrl: string; serviceRoleKey: string; authUserId: string; email: string | null },
): Promise<ResultadoRevogacaoSupabase> {
  const resultado: ResultadoRevogacaoSupabase = {
    tentado: true,
    sessoesApagadas: null,
    senhaSinteticaRotacionada: null,
    detalhe: "",
  };
  const notas: string[] = [];

  let email = opts.email;
  if (!email) {
    try {
      const { data } = await svc.auth.admin.getUserById(opts.authUserId);
      email = data?.user?.email ?? null;
    } catch { /* segue sem e-mail: só apaga sessões */ }
  }

  if (email && email.toLowerCase().endsWith(DOMINIO_SINTETICO)) {
    try {
      const senha = b64encode(crypto.getRandomValues(new Uint8Array(36)));
      const { error } = await svc.auth.admin.updateUserById(opts.authUserId, { password: senha });
      resultado.senhaSinteticaRotacionada = !error;
      if (error) notas.push(`senha sintética não rotacionada (${error.message ?? "erro"})`);
    } catch (e) {
      resultado.senhaSinteticaRotacionada = false;
      notas.push(`senha sintética não rotacionada (${(e as Error).message})`);
    }
  }

  try {
    const r = await fetch(
      `${opts.supabaseUrl.replace(/\/$/, "")}/auth/v1/admin/users/${opts.authUserId}/sessions`,
      {
        method: "DELETE",
        headers: { apikey: opts.serviceRoleKey, Authorization: `Bearer ${opts.serviceRoleKey}` },
      },
    );
    resultado.sessoesApagadas = r.ok;
    if (!r.ok) notas.push(`DELETE admin/users/{id}/sessions respondeu HTTP ${r.status}`);
  } catch (e) {
    resultado.sessoesApagadas = false;
    notas.push(`DELETE admin/users/{id}/sessions falhou (${(e as Error).message})`);
  }

  resultado.detalhe = notas.join("; ") || "sessões Supabase revogadas";
  console.log(
    `[codigo-conta] revogação Supabase user=${opts.authUserId} sessoesApagadas=${resultado.sessoesApagadas} ` +
      `senhaSintetica=${resultado.senhaSinteticaRotacionada} ${resultado.detalhe}`,
  );
  return resultado;
}
