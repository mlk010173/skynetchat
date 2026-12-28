// Edge Function: agent — ponte segura entre o navegador e o agente do Render.
// O AGENT_TOKEN nunca vai para o frontend: quem fala com o Render é esta função.
//
// TODAS as ferramentas exigem autenticação (sessão x-session do login por
// código, JWT do Supabase Auth ou chamada interna com service role) — as
// "livres" também: memoria_*, perguntar, imagem e abrir mexem em dados do
// dono ou gastam cota/chave. "terminal" exige ainda tier PRO (pro/admin).
// A identidade do payload (email) é SEMPRE sobrescrita pela autenticada,
// para ninguém ler/gravar memória de outra conta informando o e-mail dela.
import { corsAutenticado, resolverIdentidade } from "../_shared/identidade.ts";
import { AVISO_CONTEUDO_EXTERNO, contratoDa, validarPayload } from "../_shared/tool-engine.ts";

const CORS = corsAutenticado("POST, OPTIONS");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

// Só estas ferramentas podem ser chamadas pelo navegador.
const TOOLS_LIVRES = new Set([
  "web_pesquisar",
  "abrir",
  "imagem",
  "calcular",
  "hora",
  "clima",
  "moeda",
  "memoria_salvar",
  "memoria_buscar",
  "perguntar",
]);
const TOOLS_PRO = new Set(["terminal"]);

// Timeout por ferramenta vem do contrato do Tool Engine
// (_shared/tool-engine.ts, espelho do registry do Render).
const TIMEOUT_PADRAO_MS = 25_000;
const MAX_PAYLOAD_BYTES = 64 * 1024;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "Método não suportado." }, 405);

  const base = (Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com").replace(/\/+$/, "");
  const token = Deno.env.get("AGENT_TOKEN");
  if (!token) return json({ ok: false, configured: false, error: "AGENT_TOKEN não configurado." }, 503);

  let body: { tool?: string; payload?: Record<string, unknown>; modo?: string };
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "Corpo inválido." }, 400);
  }

  const tool = String(body.tool ?? "").trim();
  if (!TOOLS_LIVRES.has(tool) && !TOOLS_PRO.has(tool)) {
    return json({ ok: false, error: `Ferramenta não permitida: ${tool || "(vazia)"}.` }, 400);
  }

  // Identidade obrigatória para qualquer ferramenta.
  const ident = await resolverIdentidade(req);
  if (!ident) {
    return json({ ok: false, error: "Faça login para usar as ferramentas do agente." }, 401);
  }
  if (TOOLS_PRO.has(tool) && !ident.pro) {
    return json({ ok: false, error: "Terminal disponível só para usuários do plano PRO." }, 403);
  }

  const payloadBruto = (body.payload && typeof body.payload === "object" && !Array.isArray(body.payload))
    ? body.payload
    : {};
  // Chave de dono das memórias: a identidade autenticada, nunca a do payload.
  // (agent_memory.email guarda conta/uid/e-mail; memorias filtra pelos três.)
  const payload: Record<string, unknown> = {
    ...payloadBruto,
    email: ident.emailVerificado && ident.email ? ident.email : ident.id,
  };
  const errosEntrada = validarPayload(tool, payload);
  if (errosEntrada.length) {
    return json({ ok: false, error: errosEntrada.join("; "), codigo: "entrada_invalida", tool }, 400);
  }
  const corpo = JSON.stringify(payload);
  if (corpo.length > MAX_PAYLOAD_BYTES) {
    return json({ ok: false, error: "Payload grande demais." }, 413);
  }

  try {
    const r = await fetch(`${base}/tools/${tool}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
        "X-Skynet-User": ident.id,
        "X-Skynet-Tier": ident.tier,
      },
      body: corpo,
      signal: AbortSignal.timeout(contratoDa(tool)?.timeoutMs ?? TIMEOUT_PADRAO_MS),
    });
    const dados = await r.json().catch(() => null);
    if (!r.ok) return json({ ok: false, error: `Agente respondeu HTTP ${r.status}.`, detalhe: dados }, 502);
    const contrato = contratoDa(tool);
    return json({
      ok: true, tool, resultado: dados,
      permissao: contrato?.permissao ?? null,
      ...(contrato?.conteudoExterno
        ? { conteudo_externo_nao_confiavel: true, aviso: AVISO_CONTEUDO_EXTERNO }
        : {}),
    });
  } catch (e) {
    const nome = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError"
      ? "timeout"
      : "sem conexão";
    return json({ ok: false, error: `Falha ao falar com o agente (${nome}).` }, 504);
  }
});
