// SKYNET · ferramenta forçada pelo composer (núcleo puro, sem rede).
//
// Os atalhos do composer (Pesquisar web, Criar imagem, Investigar…) NÃO são
// só texto no campo: eles mandam `ferramenta: { nome, args }` no corpo do
// chat e o backend coloca essa ferramenta REAL na frente da fila de
// execução (mesmo caminho de detectTools/callTool, com permissões e RBAC).
//
// Allowlist fechada: só ferramentas seguras de leitura/criação que os
// atalhos usam. Terminal/sandbox/MCP/infra NUNCA entram por aqui — continuam
// exigindo comando explícito e autorização, como sempre.

export interface FerramentaForcada {
  name: string;
  payload: Record<string, unknown>;
}

const texto = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** URL https de verdade ou nada (abrir/navegar não viram SSRF por atalho). */
function urlHttps(v: unknown): string {
  const bruto = texto(v, 500);
  if (!bruto) return "";
  const comEsquema = /^https?:\/\//i.test(bruto) ? bruto : `https://${bruto}`;
  try {
    const u = new URL(comEsquema);
    if (u.protocol !== "https:") return "";
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1)/i.test(u.hostname)) return "";
    return u.toString();
  } catch {
    return "";
  }
}

const MONTADORES: Record<string, (args: Record<string, unknown>, conteudo: string) => FerramentaForcada | null> = {
  web_pesquisar: (args, conteudo) => {
    const consulta = texto(args.consulta ?? conteudo, 160);
    return consulta ? { name: "web_pesquisar", payload: { consulta } } : null;
  },
  imagem: (args, conteudo) => {
    const prompt = texto(args.prompt ?? conteudo, 400);
    return prompt.length >= 3 ? { name: "imagem", payload: { prompt } } : null;
  },
  abrir: (args, conteudo) => {
    const url = urlHttps(args.url ?? conteudo);
    return url ? { name: "abrir", payload: { url } } : null;
  },
  navegar: (args, conteudo) => {
    const url = urlHttps(args.url ?? "");
    if (url) return { name: "navegar", payload: { url } };
    const consulta = texto(args.consulta ?? conteudo, 160);
    return consulta ? { name: "navegar", payload: { consulta } } : null;
  },
  clima: (args, conteudo) => {
    const cidade = texto(args.cidade ?? conteudo, 80) || "São Paulo";
    return { name: "clima", payload: { cidade } };
  },
  midia: (args, conteudo) => {
    const consulta = texto(args.consulta ?? conteudo, 160);
    const url = urlHttps(args.url ?? "");
    if (!consulta && !url) return null;
    const provedor = ["youtube", "spotify", "soundcloud", "vimeo", "arquivo"].includes(String(args.provedor))
      ? String(args.provedor)
      : "youtube";
    return { name: "midia", payload: { provedor, url, consulta: url ? "" : consulta } };
  },
  widget: (args, conteudo) => {
    const pedido = texto(args.pedido ?? conteudo, 200);
    return pedido ? { name: "widget", payload: { pedido } } : null;
  },
  calcular: (args, conteudo) => {
    const expressao = texto(args.expressao ?? conteudo, 200);
    return expressao ? { name: "calcular", payload: { expressao } } : null;
  },
  moeda: (args) => {
    const de = texto(args.de, 8).toUpperCase() || "USD";
    const para = texto(args.para, 8).toUpperCase() || "BRL";
    if (!/^[A-Z]{3,5}$/.test(de) || !/^[A-Z]{3,5}$/.test(para)) return null;
    return { name: "moeda", payload: { de, para } };
  },
  hora: () => ({ name: "hora", payload: {} }),
};

export const FERRAMENTAS_FORCAVEIS = Object.keys(MONTADORES);

/**
 * Valida o pedido do cliente. Fora da allowlist ou sem argumento útil
 * devolve null (o chat segue só com a detecção normal — nunca executa
 * ferramenta inventada pelo cliente).
 */
export function ferramentaForcada(bruto: unknown, conteudo: string): FerramentaForcada | null {
  if (!bruto || typeof bruto !== "object") return null;
  const nome = String((bruto as Record<string, unknown>).nome ?? "").trim();
  const montar = MONTADORES[nome];
  if (!montar) return null;
  const argsBrutos = (bruto as Record<string, unknown>).args;
  const args = argsBrutos && typeof argsBrutos === "object" && !Array.isArray(argsBrutos)
    ? (argsBrutos as Record<string, unknown>)
    : {};
  return montar(args, conteudo);
}

/**
 * Coloca a forçada na frente, sem duplicar nome, respeitando o teto de
 * ferramentas por mensagem que detectTools já aplica.
 */
export function mesclarFerramentas<T extends { name: string }>(
  forcada: FerramentaForcada | null,
  detectadas: T[],
  teto = 2,
): (T | FerramentaForcada)[] {
  if (!forcada) return detectadas.slice(0, teto);
  return [forcada, ...detectadas.filter((t) => t.name !== forcada.name)].slice(0, teto);
}
