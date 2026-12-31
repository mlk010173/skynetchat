// Senha interna de usuário sintético (auth-code): nunca é mostrada nem usada
// pelo dono da conta — o login é pelo código de 12 dígitos + magic link.
// Precisa satisfazer a política de senha do Supabase Auth do projeto
// (password_required_characters: minúscula + maiúscula + dígito).
// A versão anterior usava crypto.randomUUID() + crypto.randomUUID(): UUID é
// hexadecimal em minúsculas, sem maiúscula, e o Auth recusava a criação com
// 422 "Password should contain at least one character of each: ..." — o
// cadastro por código falhava sempre com o erro opaco "user_create".
export function senhaInterna(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const aleatorio = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  // Prefixo fixo garante uma de cada classe exigida (a/A/1/!); a entropia
  // vem dos 32 bytes aleatórios (256 bits) que seguem.
  return `Aa1!${aleatorio}`;
}
