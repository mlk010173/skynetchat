// Helpers puros da função auth-code (sem Deno.env, sem rede, sem segredos).
// Ficam em _shared/ para serem testáveis em Node (tests/auth-code-helpers.test.mts)
// e reutilizáveis por outras funções. Nada aqui loga nem devolve dado sensível.

// ------------------------------------------------------------------ mensagens
// Respostas ao cliente: amigáveis, em pt-BR, sem código interno cru
// (nada de "user_create", "code_store", "session_link" etc.). O detalhe
// diagnosticável vai só para o log do servidor, com correlation_id.
export const MENSAGEM_ERRO_CADASTRO =
  "Não foi possível concluir o cadastro agora. Tente novamente em alguns instantes.";
export const MENSAGEM_ERRO_SESSAO =
  "Não foi possível iniciar sua sessão agora. Tente novamente em alguns instantes.";
export const AVISO_SESSAO_PENDENTE =
  "Sua conta foi criada e o código abaixo já vale para entrar. " +
  "Guarde o código com segurança e faça login com ele para iniciar a sessão.";

// ------------------------------------------------------------- senha gerada
const MAIUSCULAS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const MINUSCULAS = "abcdefghijklmnopqrstuvwxyz";
const DIGITOS = "0123456789";
// Símbolos sem aspas, barra invertida nem espaço (evita problema de parsing
// em qualquer camada) — o bastante para políticas que exigem símbolo.
const SIMBOLOS = "!@#$%^&*()-_=+[]{};:,.?~";
const CLASSES = [MAIUSCULAS, MINUSCULAS, DIGITOS, SIMBOLOS];
const ALFABETO = CLASSES.join("");

/**
 * Inteiro uniforme em [0, limite) via CSPRNG (crypto.getRandomValues) com
 * rejection sampling: descarta valores na faixa que causaria viés de módulo.
 */
export function inteiroAleatorioSeguro(limite: number): number {
  if (!Number.isInteger(limite) || limite <= 0 || limite > 0x1_0000_0000) {
    throw new RangeError("limite inválido para inteiro aleatório");
  }
  const faixaUtil = Math.floor(0x1_0000_0000 / limite) * limite;
  const buf = new Uint32Array(1);
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= faixaUtil);
  return buf[0] % limite;
}

/**
 * Senha gerada para o usuário interno do Supabase Auth (nunca exibida).
 * Garante >= 32 caracteres com maiúscula, minúscula, dígito e símbolo,
 * para satisfazer política de senha razoável do provedor.
 * `aleatorio` é injetável só para teste determinístico; em produção usa o
 * CSPRNG acima.
 */
export function gerarSenhaForte(
  tamanho = 40,
  aleatorio: (limite: number) => number = inteiroAleatorioSeguro,
): string {
  if (!Number.isInteger(tamanho) || tamanho < 32) {
    throw new RangeError("senha gerada precisa ter pelo menos 32 caracteres");
  }
  const sortear = (conjunto: string): string => {
    const i = aleatorio(conjunto.length);
    if (!Number.isInteger(i) || i < 0 || i >= conjunto.length) {
      throw new RangeError("fonte aleatória fora da faixa esperada");
    }
    return conjunto[i];
  };
  // Uma de cada classe primeiro (garante a política), resto do alfabeto todo.
  const chars = CLASSES.map(sortear);
  while (chars.length < tamanho) chars.push(sortear(ALFABETO));
  // Fisher–Yates para a posição das classes garantidas não ser previsível.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = aleatorio(i + 1);
    if (!Number.isInteger(j) || j < 0 || j > i) {
      throw new RangeError("fonte aleatória fora da faixa esperada");
    }
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

// ------------------------------------------------------- resumo de erro/log
export interface ResumoErro {
  codigo: string | null;
  status: number | null;
  nome: string | null;
}

const textoCurto = (v: unknown): string | null => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).trim();
  // Só identificador curto (ex.: "23505", "weak_password", "AuthApiError").
  // Qualquer coisa com espaço/@/longa demais é descartada: pode conter
  // e-mail, código ou outro dado que não deve ir para o log.
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(s) ? s : null;
};

/**
 * Extrai só código/status/nome de um erro (Auth, PostgREST, fetch).
 * A `message` NUNCA é incluída: ela pode conter e-mail ou outro dado pessoal.
 */
export function resumoErro(erro: unknown): ResumoErro {
  if (!erro || typeof erro !== "object") {
    return { codigo: null, status: null, nome: textoCurto(erro) };
  }
  const e = erro as Record<string, unknown>;
  const statusBruto = e.status ?? e.statusCode;
  return {
    codigo: textoCurto(e.code ?? e.error_code),
    status: typeof statusBruto === "number" && Number.isFinite(statusBruto)
      ? statusBruto
      : null,
    nome: textoCurto(e.name),
  };
}

// ------------------------------------------------------------------- e-mail
/** Normaliza e-mail de recuperação (trim + minúsculas); inválido vira null. */
export function normalizarEmailRecuperacao(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  const email = valor.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

// ------------------------------------------------- cifra do código (accounts)
// Formato v1:<iv base64>:<ciphertext base64>, AES-256-GCM, chave CODE_ENC_KEY
// em base64 de 32 bytes — o mesmo formato que a função `auth` já lê/grava em
// accounts.code_enc. O texto claro é o código só com dígitos (sem hífens).
const b64 = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes));
const deB64 = (s: string): Uint8Array =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function chaveCodeEnc(chaveBase64: string, uso: KeyUsage): Promise<CryptoKey> {
  const bytes = deB64(chaveBase64.trim());
  if (bytes.length !== 32) {
    // Sem detalhe da chave no erro: só o fato de o tamanho estar errado.
    throw new Error("CODE_ENC_KEY deve ser base64 de 32 bytes (AES-256)");
  }
  return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [uso]);
}

export async function cifrarCodigoV1(codigoDigitos: string, chaveBase64: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      await chaveCodeEnc(chaveBase64, "encrypt"),
      new TextEncoder().encode(codigoDigitos),
    ),
  );
  return `v1:${b64(iv)}:${b64(ct)}`;
}

export async function decifrarCodigoV1(pacote: string, chaveBase64: string): Promise<string> {
  const partes = String(pacote ?? "").split(":");
  if (partes.length !== 3 || partes[0] !== "v1") {
    throw new Error("code_enc fora do formato v1:iv:ct");
  }
  const claro = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: deB64(partes[1]) },
    await chaveCodeEnc(chaveBase64, "decrypt"),
    deB64(partes[2]),
  );
  return new TextDecoder().decode(claro);
}

// ------------------------------------------------------- token de recuperação
export interface LinhaRecoveryToken {
  expires_at?: unknown;
  consumed_at?: unknown;
}

/**
 * Token de recuperação utilizável = existe, não consumido e não expirado.
 * A garantia de uso único de verdade é o UPDATE atômico na função; isto é só
 * a checagem prévia (e a regra testável).
 */
export function recoveryTokenUtilizavel(
  linha: LinhaRecoveryToken | null | undefined,
  agoraMs: number = Date.now(),
): boolean {
  if (!linha || linha.consumed_at) return false;
  const expira = Date.parse(String(linha.expires_at ?? ""));
  return Number.isFinite(expira) && expira > agoraMs;
}
