const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { executarPromptAutomacao } from "../_shared/automacoes.ts";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const TICK_TOKEN = Deno.env.get("TICK_TOKEN") || ""; // sem fallback no codigo: token hardcoded no repo e token vazado (fail-closed sem o secret)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-session, x-api-key, x-tick-token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

interface Automation {
  id: string;
  user_id: string;
  nome: string;
  prompt: string;
  cron_minutos: number;
  ativo: boolean;
  criado_em: string;
}

interface AutomationRun {
  id?: string;
  automation_id: string;
  iniciado_em: string;
  status: string;
  resultado: string;
}

function segredoConfere(recebido: string, esperado: string): boolean {
  if (!esperado || recebido.length !== esperado.length) return false;
  let dif = 0;
  for (let i = 0; i < esperado.length; i++) dif |= recebido.charCodeAt(i) ^ esperado.charCodeAt(i);
  return dif === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // Token SOMENTE no header x-tick-token (o chamador pg_cron/pg_net já usa
  // header; token em query vaza em log) e comparação timing-safe.
  const reqTickToken = req.headers.get("x-tick-token") ?? "";
  if (!segredoConfere(reqTickToken, TICK_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: "nao autorizado: token invalido ou ausente" }), {
      status: 401,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  // Manutenção: tick pausa (sistema=true bloqueia mesmo interno);
  // automações vencidas rodam no próximo tick após o normal voltar.
  const bloqueioManut = await guardManutencao(req, { cors: CORS, sistema: true });
  if (bloqueioManut) return bloqueioManut;

  const dbAuthHeader = SUPABASE_SERVICE_ROLE_KEY
    ? `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
    : `Bearer ${SUPABASE_ANON_KEY}`;
  const dbApiKey = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;

  try {
    const autoRes = await fetch(`${SUPABASE_URL}/rest/v1/automations?ativo=eq.true&select=*`, {
      method: "GET",
      headers: {
        "apikey": dbApiKey,
        "Authorization": dbAuthHeader,
      },
    });

    if (!autoRes.ok) {
      const err = await autoRes.text();
      return new Response(JSON.stringify({ ok: false, error: `Erro ao buscar automacoes: ${err}` }), {
        status: 500,
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    const automations: Automation[] = await autoRes.json();
    const now = new Date();
    const executedRuns: any[] = [];
    const MAX_POR_TICK = 10; // restante roda no próximo tick, contado na resposta
    let adiadas = 0;

    for (const auto of automations) {
      const runRes = await fetch(
        `${SUPABASE_URL}/rest/v1/automations_runs?automation_id=eq.${auto.id}&order=iniciado_em.desc&limit=1`,
        {
          method: "GET",
          headers: {
            "apikey": dbApiKey,
            "Authorization": dbAuthHeader,
          },
        }
      );

      let shouldRun = false;
      if (runRes.ok) {
        const runs: AutomationRun[] = await runRes.json();
        if (runs.length === 0) {
          shouldRun = true;
        } else {
          const lastRunDate = new Date(runs[0].iniciado_em);
          const diffMinutes = (now.getTime() - lastRunDate.getTime()) / (1000 * 60);
          if (diffMinutes >= auto.cron_minutos) {
            shouldRun = true;
          }
        }
      } else {
        shouldRun = true;
      }

      if (!shouldRun) {
        continue;
      }
      if (executedRuns.length >= MAX_POR_TICK) { adiadas++; continue; }

      // Claim atômico ANTES de executar: índice único parcial
      // automations_runs_one_executing_idx — tick sobreposto perde o
      // insert e pula, em vez de executar a mesma automação duas vezes.
      // Claim velho (>15min, processo morreu) é encerrado como erro.
      const stale = new Date(Date.now() - 15 * 60_000).toISOString();
      await fetch(
        `${SUPABASE_URL}/rest/v1/automations_runs?automation_id=eq.${auto.id}&status=eq.executando&iniciado_em=lt.${stale}`,
        { method: "PATCH", headers: { apikey: dbApiKey, Authorization: dbAuthHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ status: "erro", resultado: "execução interrompida (claim expirado)" }) },
      ).catch(() => null);
      const startTime = new Date().toISOString();
      const claimRes = await fetch(`${SUPABASE_URL}/rest/v1/automations_runs`, {
        method: "POST",
        headers: { apikey: dbApiKey, Authorization: dbAuthHeader, "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify({ automation_id: auto.id, iniciado_em: startTime, status: "executando", resultado: "" }),
      });
      if (!claimRes.ok) continue; // outro tick já está executando esta
      const claimData = await claimRes.json().catch(() => null);
      let runRecord = Array.isArray(claimData) ? claimData[0] : claimData;

      let status = "sucesso";
      let resultado = "";
      try {
        resultado = await executarPromptAutomacao(auto.prompt, auto.user_id, { timeoutMs: 60_000 });
      } catch (err: any) {
        status = "erro";
        resultado = `Erro na execução: ${err.message || String(err)}`;
      }
      if (runRecord?.id) {
        await fetch(`${SUPABASE_URL}/rest/v1/automations_runs?id=eq.${runRecord.id}`, {
          method: "PATCH",
          headers: { apikey: dbApiKey, Authorization: dbAuthHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ status, resultado }),
        }).catch(() => null);
      }

      const notifBody = resultado.length > 250 ? resultado.slice(0, 250) + "..." : resultado;
      const saveNotifRes = await fetch(`${SUPABASE_URL}/rest/v1/notifications`, {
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

      let notifRecord = null;
      if (saveNotifRes.ok) {
        const notifData = await saveNotifRes.json();
        notifRecord = Array.isArray(notifData) ? notifData[0] : notifData;
      }

      executedRuns.push({
        automation_id: auto.id,
        nome: auto.nome,
        status,
        run_id: runRecord?.id,
        notification_id: notifRecord?.id,
        resultado,
      });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        total_ativas: automations.length,
        executadas: executedRuns.length,
        adiadas,
        runs: executedRuns,
        service_role_available: Boolean(SUPABASE_SERVICE_ROLE_KEY),
      }),
      {
        headers: { ...CORS, "Content-Type": "application/json" },
      }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ ok: false, error: err.message || String(err) }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
