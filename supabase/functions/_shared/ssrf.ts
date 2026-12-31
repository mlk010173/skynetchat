// ssrf — validação pura de URL pública para fetch no servidor (sandbox curl).
// Regra: só https, sem credencial embutida, host público — localhost, nomes
// internos e IP literal privado/reservado/link-local (incl. metadata
// 169.254.169.254) são recusados antes de qualquer fetch. É a mesma regra
// do `abrir`/computer do Render, sem a resolução DNS (a edge não fixa o IP
// resolvido; redirect é tratado pelo chamador com redirect:"manual" e
// revalidação do Location, para redirect não virar desvio para host privado).

function ipv4NaoPublico(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;               // "este host", privado, loopback
  if (a === 100 && b >= 64 && b <= 127) return true;               // CGNAT 100.64/10
  if (a === 169 && b === 254) return true;                         // link-local + metadata
  if (a === 172 && b >= 16 && b <= 31) return true;                // privado
  if (a === 192 && (b === 0 || b === 168)) return true;            // 192.0.0/24, privado
  if (a === 198 && (b === 18 || b === 19)) return true;            // benchmark 198.18/15
  if (a >= 224) return true;                                       // multicast + reservado
  return false;
}

function ipv6NaoPublico(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "::1" || h === "::") return true;
  if (/^fe[89ab]/.test(h)) return true;                            // link-local fe80::/10
  if (/^f[cd]/.test(h)) return true;                               // unique-local fc00::/7
  if (h.startsWith("ff")) return true;                             // multicast
  const mapeado = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);        // v4 mapeado
  if (mapeado) return ipv4NaoPublico(mapeado[1]);
  const mapeadoHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/); // forma normalizada da URL
  if (mapeadoHex) {
    const hi = parseInt(mapeadoHex[1], 16), lo = parseInt(mapeadoHex[2], 16);
    return ipv4NaoPublico(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

const ehIpLiteral = (host: string): boolean =>
  /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");

/** { ok, url } se a URL é https pública; senão { ok:false, erro }. */
export function urlPublicaHttps(bruta: string): { ok: true; url: string } | { ok: false; erro: string } {
  let u: URL;
  try {
    u = new URL(String(bruta ?? "").trim());
  } catch {
    return { ok: false, erro: "curl: informe uma url https pública" };
  }
  if (u.protocol !== "https:") return { ok: false, erro: "curl: só https (http não é aceito)" };
  if (u.username || u.password) return { ok: false, erro: "curl: url com credencial embutida não é aceita" };
  const host = u.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") ||
      (!host.includes(".") && !host.includes(":"))) {
    return { ok: false, erro: `curl: host não público bloqueado (anti-SSRF): ${host || "(vazio)"}` };
  }
  if (ehIpLiteral(host) && (host.includes(":") ? ipv6NaoPublico(host) : ipv4NaoPublico(host))) {
    return { ok: false, erro: `curl: IP não público bloqueado (anti-SSRF): ${host}` };
  }
  return { ok: true, url: u.toString() };
}
