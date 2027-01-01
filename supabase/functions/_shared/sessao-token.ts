// Token de sessão opaco: no banco só o SHA-256, nunca o valor.
// Vazamento de acc_sessions não entrega sessão viva (igual api_keys).
// Linhas legadas em texto puro são migradas no primeiro uso válido
// (quem lê troca token -> hash); até lá, a busca aceita os dois.

export async function hashTokenSessao(token: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(token ?? "")));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Valores a procurar na coluna token: hash (novo) e texto puro (legado). */
export async function valoresTokenSessao(token: string): Promise<string[]> {
  const hash = await hashTokenSessao(token);
  return hash === token ? [hash] : [hash, token];
}

export const ehHashTokenSessao = (valor: unknown): boolean =>
  typeof valor === "string" && /^[0-9a-f]{64}$/.test(valor);
