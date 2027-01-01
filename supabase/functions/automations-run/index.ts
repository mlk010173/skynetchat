import { createClient } from "npm:@supabase/supabase-js@2";
import { jwtInvalidadoParaAuthUser } from "../_shared/sessao.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { executarPromptAutomacao } from "../_shared/automacoes.ts";

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS });
  }

  const authHeader = req.headers.get("Authorization") || req.headers.get("authorization");
  if (!authHeader) {
    return new Response(JSON.stringify({ ok: false, error: "Não autorizado: token ausente" }), {
      status: 401,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  const { data: { user }, error: userErr } = await userClient.auth.getUser();
  // Item 4: JWT pré-rotação de código não é mais sessão.
  if (!userErr && user && await jwtInvalidadoParaAuthUser(token, user.id).catch(() => true)) {
    return new Response(JSON.stringify({ ok: false, error: "Sessão inválida ou expirada" }), {
      status: 401,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
  if (userErr || !user) {
    return new Response(JSON.stringify({ ok: false, error: "Sessão inválida ou expirada" }), {
      status: 401,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  // Manutenção: automação não executa p/ não-admin (503+Retry-After).
  const bloqueioManut = await guardManutencao(req, { cors: CORS });
  if (bloqueioManut) return bloqueioManut;

  let body: any = {};
  try {
    body = await req.json();
  } catch (_) {
    body = {};
  }

  const urlObj = new URL(req.url);
  const automation_id = body.automation_id || body.automationId || urlObj.searchParams.get("automation_id") || urlObj.searchParams.get("automationId");
  if (!automation_id) {
    return new Response(JSON.stringify({ ok: false, error: "automation_id é obrigatório" }), {
      status: 400,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const dbAuthHeader = SUPABASE_SERVICE_ROLE_KEY
    ? `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
    : `Bearer ${token}`;
  const dbApiKey = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;

  const autoRes = await fetch(`${SUPABASE_URL}/rest/v1/automations?id=eq.${automation_id}&user_id=eq.${user.id}`, {
    headers: {
      "apikey": dbApiKey,
      "Authorization": dbAuthHeader,
    },
  });

  if (!autoRes.ok) {
    const errText = await autoRes.text();
    return new Response(JSON.stringify({ ok: false, error: `Erro ao buscar automação: ${errText}` }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const automations = await autoRes.json();
  if (!Array.isArray(automations) || automations.length === 0) {
    return new Response(JSON.stringify({ ok: false, error: "Automação não encontrada" }), {
      status: 404,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const auto = automations[0];
  const startTime = new Date().toISOString();
  let status = "sucesso";
  let resultado = "";

  try {
    resultado = await executarPromptAutomacao(auto.prompt, auto.user_id ?? user.id);
  } catch (err: any) {
    status = "erro";
    resultado = `Erro na execução: ${err.message || String(err)}`;
  }

  const saveRunRes = await fetch(`${SUPABASE_URL}/rest/v1/automations_runs`, {
    method: "POST",
    headers: {
      "apikey": dbApiKey,
      "Authorization": dbAuthHeader,
      "Content-Type": "application/json",
      "Prefer": "return=representation",
    },
    body: JSON.stringify({
      automation_id: auto.id,
      iniciado_em: startTime,
      status,
      resultado,
    }),
  });

  let runRecord = null;
  if (saveRunRes.ok) {
    const savedData = await saveRunRes.json();
    runRecord = Array.isArray(savedData) ? savedData[0] : savedData;
  }

  const notifBody = resultado.length > 250 ? resultado.slice(0, 250) + "..." : resultado;
  await fetch(`${SUPABASE_URL}/rest/v1/notifications`, {
    method: "POST",
    headers: {
      "apikey": dbApiKey,
      "Authorization": dbAuthHeader,
      "Content-Type": "application/json",
      "Prefer": "return=representation",
    },
    body: JSON.stringify({
      user_id: auto.user_id,
      kind: "automation",
      title: `Automação executada: ${auto.nome}`,
      body: notifBody,
      read: false,
      created_at: new Date().toISOString(),
    }),
  });

  return new Response(
    JSON.stringify({
      ok: true,
      status,
      resultado,
      run_id: runRecord?.id,
      automation_id: auto.id,
      nome: auto.nome,
    }),
    {
      headers: { ...CORS, "Content-Type": "application/json" },
    }
  );
});
