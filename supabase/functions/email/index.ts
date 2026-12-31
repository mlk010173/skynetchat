// email — Gmail do DONO (secrets GMAIL_*; refresh em _shared/gmail.ts,
// passo do dono em docs/GMAIL-REFRESH.md). Não é a caixa de cada
// usuário: só quem está na allowlist pode listar/ler/rascunhar/enviar.
// Allowlist: e-mail verificado em ADMIN_EMAILS, conta role/tier admin ou
// chamada interna com service role (ver _shared/identidade.ts). Sem
// ADMIN_EMAILS no painel e sem conta admin, ninguém passa (fail-closed).
// Aceita sessão x-session (login por código) além do JWT do Supabase.
import { corsAutenticado, ehAdmin, resolverIdentidade } from "../_shared/identidade.ts";
import { clienteGmailPadrao, configGmail, faltandoRefresh } from "../_shared/gmail.ts";
import { ipDe, liberar, respostaLimite } from "../_shared/limite.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";

const CORS_HEADERS = {
  ...corsAutenticado("GET, POST, OPTIONS"),
  "Content-Type": "application/json",
};

const jsonRes = (status: number, data: any) =>
  new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS,
  });

function decodeBase64Url(str: string): string {
  if (!str) return "";
  try {
    let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4) {
      base64 += "=";
    }
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}

function encodeBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function getHeader(
  headers: Array<{ name: string; value: string }> | undefined,
  name: string
): string {
  if (!headers) return "";
  const found = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found ? found.value : "";
}

function extractBody(payload: any): string {
  if (!payload) return "";
  if (payload.body && payload.body.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (payload.parts && Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body && part.body.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      if (part.body && part.body.data) {
        return decodeBase64Url(part.body.data);
      }
      if (part.parts) {
        const res = extractBody(part);
        if (res) return res;
      }
    }
  }
  return "";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {

    return new Response(null, { headers: CORS_HEADERS });
  }

  const bloqueioManut = await guardManutencao(req, { cors: CORS_HEADERS, escrita: req.method !== "GET" && req.method !== "HEAD" });
  if (bloqueioManut) return bloqueioManut;

  // 1. Identidade (x-session ou JWT) + allowlist do dono.
  const ident = await resolverIdentidade(req);
  if (!ident) {
    return jsonRes(401, { ok: false, error: "sem sessao" });
  }
  if (!ehAdmin(ident)) {
    return jsonRes(403, { ok: false, error: "sem permissao para o e-mail do dono" });
  }
  // list/search = 1+10 chamadas à Gmail API por request: sem teto,
  // um loop queima a cota do dono. 60/min por identidade+IP.
  if (!(await liberar(`email:${ident.id}:${ipDe(req)}`, 60, "minute"))) {
    return respostaLimite(CORS_HEADERS, 60);
  }

  // 2. Gmail configurado? Vale access token fixo (legado, expira ~1h)
  // OU o trio de refresh (renova sozinho). Sem nenhum: erro honesto
  // com os nomes que faltam, sem fingir leitura/envio.
  const cfgGmail = configGmail();
  if (!cfgGmail.accessToken && faltandoRefresh(cfgGmail).length > 0) {
    return jsonRes(200, {
      ok: false,
      estado: "pendente_configuracao",
      error: "Gmail nao configurado (ver docs/GMAIL-REFRESH.md)",
      faltando: faltandoRefresh(cfgGmail),
    });
  }

  // Parse Body or Query Parameters
  let body: any = {};
  if (req.method === "POST" || req.method === "PUT") {
    try {
      body = await req.json();
    } catch {
      body = {};
    }
  }

  const url = new URL(req.url);
  const actionParam = url.searchParams.get("action");
  const qParam = url.searchParams.get("q");
  const idParam = url.searchParams.get("id");

  const action =
    body.action ||
    actionParam ||
    (body.search ? "search" : "") ||
    (body.read ? "read" : "") ||
    (body.draft ? "draft" : "") ||
    (body.send ? "send" : "") ||
    (body.list ? "list" : "list");

  const q = String(body.q || qParam || "").slice(0, 500);
  const idBruto = String(body.id || idParam || "");
  const id = /^[A-Za-z0-9_-]{1,128}$/.test(idBruto) ? idBruto : "";

  // Gmail com refresh automático quando o trio GMAIL_* existe;
  // sem ele, comportamento legado + erro honesto no 401.
  const fetchGmail = clienteGmailPadrao().fetchGmail;
  const respostaFalhaGmail = (r: Awaited<ReturnType<typeof fetchGmail>>) =>
    jsonRes(r.estado === "limite_excedido" ? 429 : 200, {
      ok: false,
      estado: r.estado || "token_expirado",
      error: r.error || "Token do Gmail expirado",
      ...(r.faltando?.length ? { faltando: r.faltando } : {}),
      ...(r.retryAfterSegundos ? { retryAfterSegundos: r.retryAfterSegundos } : {}),
    });

  try {
    if (action === "search" || (action === "list" && q)) {
      // Search messages with query q
      const queryStr = q ? `&q=${encodeURIComponent(q)}` : "";
      const rGmail = await fetchGmail(
        `/messages?maxResults=10${queryStr}`
      );
      if (rGmail.is401 || rGmail.estado === "limite_excedido" || rGmail.estado === "indisponivel") {
        return respostaFalhaGmail(rGmail);
      }
      if (!rGmail.response?.ok) {
        return jsonRes(rGmail.response?.status ?? 502, { ok: false, error: rGmail.data?.error?.message || "Erro no Gmail API" });
      }

      const rawMessages = rGmail.data?.messages || [];
      const messages = await Promise.all(
        rawMessages.map(async (msg: { id: string }) => {
          const detailRes = await fetchGmail(`/messages/${msg.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
          if (detailRes.is401 || !detailRes.data) {
            return { id: msg.id, snippet: "", from: "", subject: "", date: "" };
          }
          const headers = detailRes.data.payload?.headers || [];
          return {
            id: msg.id,
            threadId: detailRes.data.threadId,
            snippet: detailRes.data.snippet || "",
            from: getHeader(headers, "From"),
            subject: getHeader(headers, "Subject"),
            date: getHeader(headers, "Date"),
          };
        })
      );

      return jsonRes(200, { ok: true, messages, q });
    }

    if (action === "list") {
      // List messages (maxResults=10)
      const rGmail = await fetchGmail(`/messages?maxResults=10`);
      if (rGmail.is401 || rGmail.estado === "limite_excedido" || rGmail.estado === "indisponivel") {
        return respostaFalhaGmail(rGmail);
      }
      if (!rGmail.response?.ok) {
        return jsonRes(rGmail.response?.status ?? 502, { ok: false, error: rGmail.data?.error?.message || "Erro no Gmail API" });
      }

      const rawMessages = rGmail.data?.messages || [];
      const messages = await Promise.all(
        rawMessages.map(async (msg: { id: string }) => {
          const detailRes = await fetchGmail(`/messages/${msg.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
          if (detailRes.is401 || !detailRes.data) {
            return { id: msg.id, snippet: "", from: "", subject: "", date: "" };
          }
          const headers = detailRes.data.payload?.headers || [];
          return {
            id: msg.id,
            threadId: detailRes.data.threadId,
            snippet: detailRes.data.snippet || "",
            from: getHeader(headers, "From"),
            subject: getHeader(headers, "Subject"),
            date: getHeader(headers, "Date"),
          };
        })
      );

      return jsonRes(200, { ok: true, messages });
    }

    if (action === "read") {
      if (!id) {
        return jsonRes(400, { ok: false, error: "id e obrigatorio para read" });
      }
      const rGmail = await fetchGmail(`/messages/${id}?format=full`);
      if (rGmail.is401 || rGmail.estado === "limite_excedido" || rGmail.estado === "indisponivel") {
        return respostaFalhaGmail(rGmail);
      }
      if (!rGmail.response?.ok) {
        return jsonRes(rGmail.response?.status ?? 502, { ok: false, error: rGmail.data?.error?.message || "Erro ao ler e-mail" });
      }

      const headers = rGmail.data.payload?.headers || [];
      const bodyText = extractBody(rGmail.data.payload) || rGmail.data.snippet || "";

      return jsonRes(200, {
        ok: true,
        id: rGmail.data.id,
        threadId: rGmail.data.threadId,
        from: getHeader(headers, "From"),
        subject: getHeader(headers, "Subject"),
        date: getHeader(headers, "Date"),
        snippet: rGmail.data.snippet || "",
        body: bodyText,
      });
    }

    if (action === "draft") {
      const semCrlf = (v: unknown) => String(v ?? "").replace(/[\r\n]+/g, " ").trim();
      const to = semCrlf(body.to);
      const subject = semCrlf(body.subject) || "(sem assunto)";
      const emailBody = String(body.body || "").slice(0, 50_000);

      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(to)) {
        return jsonRes(400, { ok: false, error: "destinatario 'to' invalido" });
      }

      const rawEmail = `To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${emailBody}`;
      const rawBase64 = encodeBase64Url(rawEmail);

      const rGmail = await fetchGmail(`/drafts`, {
        method: "POST",
        body: JSON.stringify({ message: { raw: rawBase64 } }),
      });

      if (rGmail.is401 || rGmail.estado === "limite_excedido" || rGmail.estado === "indisponivel") {
        return respostaFalhaGmail(rGmail);
      }
      if (!rGmail.response?.ok) {
        return jsonRes(rGmail.response?.status ?? 502, { ok: false, error: rGmail.data?.error?.message || "Erro ao criar rascunho" });
      }

      return jsonRes(200, {
        ok: true,
        id: rGmail.data.id,
        messageId: rGmail.data.message?.id,
        draft: rGmail.data,
      });
    }

    if (action === "send") {
      if (!id) {
        return jsonRes(400, { ok: false, error: "id do draft e obrigatorio para send" });
      }

      const rGmail = await fetchGmail(`/drafts/send`, {
        method: "POST",
        body: JSON.stringify({ id }),
      });

      if (rGmail.is401 || rGmail.estado === "limite_excedido" || rGmail.estado === "indisponivel") {
        return respostaFalhaGmail(rGmail);
      }
      if (!rGmail.response?.ok) {
        return jsonRes(rGmail.response?.status ?? 502, { ok: false, error: rGmail.data?.error?.message || "Erro ao enviar rascunho" });
      }

      return jsonRes(200, {
        ok: true,
        id: rGmail.data.id,
        send: rGmail.data,
      });
    }

    return jsonRes(400, { ok: false, error: `acao desconhecida '${action}'` });
  } catch (err: any) {
    return jsonRes(500, { ok: false, error: String(err?.message || err) });
  }
});
