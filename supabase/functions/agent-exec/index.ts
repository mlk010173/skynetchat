// agent-exec — terminal do agente do Render (whitelist de binários).
// É execução de comando: exige autenticação (x-session do login por código
// ou JWT do Supabase) E tier PRO (pro/admin), igual ao terminal da função
// agent. Antes, qualquer usuário logado (free) executava.
import { acessoAvancado, corsAutenticado, planoHeaders, resolverIdentidade } from "../_shared/identidade.ts";
import { acessoAvancado, corsAutenticado, resolverIdentidade } from "../_shared/identidade.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { negacaoAvancado } from "../_shared/plano.ts";
import { ipDe, liberar } from "../_shared/limite.ts";
import { sinalComTimeout } from "../_shared/cancelamento.ts";

const AGENT_TOKEN = Deno.env.get("AGENT_TOKEN") || "";
const AGENT_URL = (Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com").replace(/\/+$/, "");

// Mesma whitelist do servidor (server/agent.mjs COMANDOS): somente
// diagnóstico de leitura. node/python3/git/npm/find/echo/du NÃO entram —
// antes a edge anunciava esses binários e o servidor recusava (contrato
// mentindo); se um dia o servidor afrouxar, a edge continua barrando.
const WHITELIST = new Set([
  "ls",
  "pwd",
  "df",
  "free",
  "uptime",
  "cat",
  "head",
  "tail",
  "grep",
  "wc",
  "hostname",
  "uname",
  "id",
  "whoami",
  "nproc",
  "date",
  "lsb_release",
  "tree",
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
  const bloqueioManut = await guardManutencao(req, { cors: CORS_HEADERS, ident });
  if (bloqueioManut) return bloqueioManut;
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

  const command = String(body.command || body.cmd || "").trim();
  if (!command) {
    return jsonRes(400, { ok: false, error: "comando vazio" });
  }
  // Recusa em vez de truncar: executar comando cortado é executar outro
  // comando. O servidor aceita no máximo 300 caracteres.
  if (command.length > 300) {
    return jsonRes(400, { ok: false, error: "comando longo demais (max. 300)" });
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
        // plano EFETIVO: ADM por e-mail vai admin, senão o Render recusa
        "X-Skynet-Tier": planoHeaders(ident).tier,
        "X-Skynet-Role": planoHeaders(ident).role,
      },
      body: JSON.stringify({ cmd: command }),
      signal: sinalComTimeout(req.signal, 20_000),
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
    if (req.signal.aborted) {
      return jsonRes(499, { ok: false, codigo: "cancelado", stdout: "", stderr: "execução cancelada", exit: 1, ms });
    }
    return jsonRes(504, {
      ok: false,
      stdout: "",
      stderr: String(err?.message || err).slice(0, 200),
      exit: 1,
      ms,
    });
  }
});
