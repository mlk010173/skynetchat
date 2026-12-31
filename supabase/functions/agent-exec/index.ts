// agent-exec — terminal do agente do Render (whitelist de binários).
// É execução de comando: exige autenticação (x-session do login por código
// ou JWT do Supabase) E tier PRO (pro/admin), igual ao terminal da função
// agent. Antes, qualquer usuário logado (free) executava.
import { acessoAvancado, corsAutenticado, resolverIdentidade } from "../_shared/identidade.ts";
import { negacaoAvancado } from "../_shared/plano.ts";
import { ipDe, liberar } from "../_shared/limite.ts";

const AGENT_TOKEN = Deno.env.get("AGENT_TOKEN") || "";
const AGENT_URL = (Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com").replace(/\/+$/, "");

const WHITELIST = new Set([
  "ls",
  "cat",
  "grep",
  "find",
  "head",
  "tail",
  "wc",
  "echo",
  "node",
  "python3",
  "git",
  "npm",
  "df",
  "du",
]);

const CORS_HEADERS = corsAutenticado("POST, OPTIONS");

const jsonRes = (status: number, data: any) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonRes(405, { ok: false, error: "metodo nao suportado" });
  }

  const ident = await resolverIdentidade(req);
  if (!ident) {
    return jsonRes(401, { ok: false, error: "sem sessao" });
  }
  if (!acessoAvancado(ident)) {
    return jsonRes(403, negacaoAvancado("codex", ident.tier));
  }
  if (!(await liberar(`agent-exec:${ident.id}:${ipDe(req)}`, 30, "minute"))) {
    return jsonRes(429, { ok: false, error: "muitas execucoes em pouco tempo", retry_after: 60 });
  }
  if (!AGENT_TOKEN) {
    return jsonRes(503, { ok: false, error: "AGENT_TOKEN nao configurado" });
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return jsonRes(400, { ok: false, error: "bad json" });
  }

  const command = String(body.command || body.cmd || "").trim().slice(0, 2000);
  if (!command) {
    return jsonRes(400, { ok: false, error: "comando vazio" });
  }

  // Sem encadeamento/redirecionamento de shell: ; | & < > ` $( e quebras.
  if (/[;|&<>`\n\r]|\$\(/.test(command)) {
    return jsonRes(400, {
      ok: false,
      error: "comando bloqueado por conter caracteres de shell encadeado ou interpolacao",
    });
  }

  const binary = command.split(/\s+/)[0];
  if (!WHITELIST.has(binary)) {
    return jsonRes(400, {
      ok: false,
      error: `binario '${binary}' nao permitido pela whitelist`,
    });
  }

  const startTime = Date.now();
  try {
    const agentRes = await fetch(`${AGENT_URL}/tools/terminal`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "Content-Type": "application/json",
        "X-Skynet-User": ident.id,
        "X-Skynet-Tier": ident.tier,
        "X-Skynet-Role": ident.role,
      },
      body: JSON.stringify({ cmd: command }),
      signal: AbortSignal.timeout(20_000),
    });

    const ms = Date.now() - startTime;
    const resData: any = await agentRes.json().catch(() => ({}));
    if (!agentRes.ok) {
      return jsonRes(502, { ok: false, stdout: "", stderr: `agente respondeu HTTP ${agentRes.status}`, exit: 1, ms });
    }

    const stdout =
      typeof resData.saida === "string" ? resData.saida : resData.stdout || "";
    const stderr =
      typeof resData.erro_saida === "string"
        ? resData.erro_saida
        : resData.erro || resData.stderr || "";
    const exit =
      resData.exit ?? resData.code ?? (resData.ok === false ? 1 : 0);
    const ok = typeof resData.ok === "boolean" ? resData.ok : exit === 0;

    return jsonRes(200, { ok, stdout, stderr, exit, ms });
  } catch (err: any) {
    const ms = Date.now() - startTime;
    return jsonRes(504, {
      ok: false,
      stdout: "",
      stderr: String(err?.message || err).slice(0, 200),
      exit: 1,
      ms,
    });
  }
});
