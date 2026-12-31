// Validação anti-SSRF para Edge Functions (espelha server/agent.mjs).
// Somente https público: sem credenciais na URL, sem localhost/.local/
// .internal/metadata e sem IP não público — inclusive quando o hostname
// resolve para endereço privado (DNS rebinding na resolução inicial).
// Limitação conhecida: entre a resolução aqui e o fetch existe janela
// TOCTOU; o fetch do Deno não permite fixar o IP resolvido. Redirects devem
// ser seguidos manualmente revalidando cada destino (ver fetchPublico).

function ipv4NaoPublico(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

function ehIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function ipv6NaoPublico(ip: string): boolean {
  const h = ip.toLowerCase();
  if (h.startsWith("::ffff:") || h === "::" || h === "::1" || h.startsWith("fc") ||
    h.startsWith("fd") || /^fe[89ab]/.test(h) || h.startsWith("ff") ||
    h.startsWith("2001:db8:")) return true;
  // Só unicast global 2000::/3.
  return !/^[23][0-9a-f]{0,3}:/i.test(h);
}

function hostnameLocal(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") ||
    h.endsWith(".internal") || h.endsWith(".test") || h === "metadata.google.internal";
}

export type UrlValidada = { ok: true; url: string } | { ok: false; erro: string };

export function urlPublica(valor: unknown): UrlValidada {
  let u: URL;
  try {
    u = new URL(String(valor ?? "").trim());
  } catch {
    return { ok: false, erro: "url inválida" };
  }
  if (u.protocol !== "https:") return { ok: false, erro: "somente https" };
  if (u.username || u.password) return { ok: false, erro: "credenciais na URL não permitidas" };
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || hostnameLocal(host)) return { ok: false, erro: "host não público" };
  if (ehIpv4(host) && ipv4NaoPublico(host)) return { ok: false, erro: "host não público" };
  if (host.includes(":") && ipv6NaoPublico(host)) return { ok: false, erro: "host não público" };
  return { ok: true, url: u.toString() };
}

/** urlPublica + resolução DNS: bloqueia hostname que resolve p/ IP privado. */
export async function urlRedePublica(valor: unknown): Promise<UrlValidada> {
  const validada = urlPublica(valor);
  if (!validada.ok) return validada;
  const host = new URL(validada.url).hostname.replace(/^\[|\]$/g, "");
  if (ehIpv4(host) || host.includes(":")) return validada; // já checado acima
  try {
    const [a, aaaa] = await Promise.all([
      Deno.resolveDns(host, "A").catch(() => [] as string[]),
      Deno.resolveDns(host, "AAAA").catch(() => [] as string[]),
    ]);
    const enderecos = [...a, ...aaaa];
    if (!enderecos.length) return { ok: false, erro: "não foi possível validar o host" };
    if (enderecos.some((ip) => ehIpv4(ip) ? ipv4NaoPublico(ip) : ipv6NaoPublico(ip))) {
      return { ok: false, erro: "host resolve para endereço não público" };
    }
    return validada;
  } catch {
    return { ok: false, erro: "não foi possível validar o host" };
  }
}

/**
 * fetch https público com redirects manuais revalidados (máx. 3) e teto de
 * bytes lidos em streaming. Devolve status/content-type/texto truncado.
 */
export async function fetchPublico(
  valor: unknown,
  opcoes: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {},
): Promise<{ ok: boolean; status?: number; tipo?: string; texto?: string; erro?: string }> {
  const maxBytes = opcoes.maxBytes ?? 64 * 1024;
  let atual = String(valor ?? "");
  for (let salto = 0; salto <= 3; salto++) {
    const validada = await urlRedePublica(atual);
    if (!validada.ok) return { ok: false, erro: validada.erro };
    let r: Response;
    try {
      r = await fetch(validada.url, {
        redirect: "manual",
        signal: AbortSignal.timeout(opcoes.timeoutMs ?? 12000),
        headers: { "user-agent": "skynet-sandbox/1.0", ...(opcoes.headers ?? {}) },
      });
    } catch (e) {
      return { ok: false, erro: String((e as Error)?.message ?? e).slice(0, 120) };
    }
    if (r.status >= 300 && r.status < 400) {
      const destino = r.headers.get("location");
      await r.body?.cancel().catch(() => {});
      if (!destino) return { ok: false, status: r.status, erro: "redirect sem destino" };
      if (salto === 3) return { ok: false, status: r.status, erro: "redirects demais" };
      atual = new URL(destino, validada.url).toString();
      continue;
    }
    const tipo = r.headers.get("content-type") ?? "";
    let texto = "";
    if (r.body) {
      const leitor = r.body.getReader();
      const decodificador = new TextDecoder();
      let lidos = 0;
      for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        lidos += value.byteLength;
        if (lidos > maxBytes) {
          texto += decodificador.decode(value.subarray(0, value.byteLength - (lidos - maxBytes)));
          await leitor.cancel().catch(() => {});
          break;
        }
        texto += decodificador.decode(value, { stream: true });
      }
      texto += decodificador.decode();
    }
    return { ok: r.ok, status: r.status, tipo, texto };
  }
  return { ok: false, erro: "redirects demais" };
}
