// Secrets lidos POR REQUEST (não no load do isolate): rotação no
// painel vale sem esperar o isolate reciclar. Só presença, nunca valor.
import { ipDe, liberar, respostaLimite } from "../_shared/limite.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
const env = (n: string) => (Deno.env.get(n) || "").trim();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

interface IntegracaoStatus {
  id: string;
  nome: string;
  estado: "online" | "dormindo" | "pendente_configuracao" | "indisponivel";
  detalhe: string;
}

// Cada chamada dispara 4 probes externos; cache curto do isolate +
// limite por IP evitam virar amplificador contra Render/modelos.
let cacheStatus: { em: number; corpo: string } | null = null;
const CACHE_MS = 30_000;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {

    return new Response("ok", { headers: CORS });
  }

  const bloqueioManut = await guardManutencao(req, { cors: CORS, escrita: req.method !== "GET" && req.method !== "HEAD" });
  if (bloqueioManut) return bloqueioManut;
  if (cacheStatus && Date.now() - cacheStatus.em < CACHE_MS) {
    return new Response(cacheStatus.corpo, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "hit" } });
  }
  if (!(await liberar("integracoes:" + ipDe(req), 30, "minute"))) return respostaLimite(CORS, 60);
  const SUPABASE_URL = env("SUPABASE_URL") || "https://rkgwhhtenfozdwzpvxjj.supabase.co";
  const SUPABASE_ANON_KEY = env("SUPABASE_ANON_KEY");

  // Execute explicit lookups in parallel
  const [agenteRes, iaRes, webRes, bancoRes] = await Promise.allSettled([
    // 1. Agente Render
    (async (): Promise<IntegracaoStatus> => {
      try {
        const res = await fetch("https://skynet-agent.onrender.com/health", {
          method: "GET",
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = await res.json();
          const ferramentas = data.ferramentas ?? 0;
          return {
            id: "agente",
            nome: "Agente Skynet (Render)",
            estado: "online",
            detalhe: `${ferramentas} ferramentas ativas`,
          };
        }
        return {
          id: "agente",
          nome: "Agente Skynet (Render)",
          estado: "dormindo",
          detalhe: "Agente em standby / cold start (Render)",
        };
      } catch {
        return {
          id: "agente",
          nome: "Agente Skynet (Render)",
          estado: "dormindo",
          detalhe: "Agente em standby / timeout (8s)",
        };
      }
    })(),

    // 2. IA / Provedores LLM
    (async (): Promise<IntegracaoStatus> => {
      try {
        const res = await fetch(`${SUPABASE_URL}/functions/v1/models`, {
          method: "GET",
          headers: { apikey: SUPABASE_ANON_KEY },
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const data = await res.json();
          if (data.ai_configured) {
            const count = Array.isArray(data.models) ? data.models.length : 0;
            return {
              id: "ia",
              nome: "Inteligência Artificial (OpenAI / Nemotron)",
              estado: "online",
              detalhe: `${count} modelos de IA disponíveis`,
            };
          }
        }
        return {
          id: "ia",
          nome: "Inteligência Artificial (OpenAI / Nemotron)",
          estado: "indisponivel",
          detalhe: "Nenhum provedor configurado",
        };
      } catch {
        return {
          id: "ia",
          nome: "Inteligência Artificial (OpenAI / Nemotron)",
          estado: "indisponivel",
          detalhe: "Falha ao consultar serviço de modelos",
        };
      }
    })(),

    // 3. Busca Web
    (async (): Promise<IntegracaoStatus> => {
      try {
        const res = await fetch("https://skynet-agent.onrender.com/tools", {
          method: "GET",
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = await res.json();
          const ferramentas = Array.isArray(data.ferramentas) ? data.ferramentas : [];
          const temWeb = ferramentas.some((f: any) => f.nome === "web_pesquisar");
          if (temWeb) {
            return {
              id: "web",
              nome: "Busca Web (Serp/Google/Bing)",
              estado: "online",
              detalhe: "Buscador web_pesquisar ativo (Google, Bing, Wikipedia)",
            };
          }
          return {
            id: "web",
            nome: "Busca Web (Serp/Google/Bing)",
            estado: "indisponivel",
            detalhe: "Ferramenta web_pesquisar não encontrada",
          };
        }
        return {
          id: "web",
          nome: "Busca Web (Serp/Google/Bing)",
          estado: "dormindo",
          detalhe: "Agente em standby / cold start",
        };
      } catch {
        return {
          id: "web",
          nome: "Busca Web (Serp/Google/Bing)",
          estado: "dormindo",
          detalhe: "Agente em standby / timeout (8s)",
        };
      }
    })(),

    // 6. Banco de dados (Supabase PostgreSQL REST)
    (async (): Promise<IntegracaoStatus> => {
      try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/`, {
          method: "POST",
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          },
          signal: AbortSignal.timeout(5000),
        });
        // Se a chamada HTTP respondeu (mesmo 200, 204, 401 ou 404 do PostgREST), o servidor de banco REST está ativo
        if (res.status < 500) {
          return {
            id: "banco",
            nome: "Banco de Dados (Supabase PostgreSQL)",
            estado: "online",
            detalhe: "PostgreSQL REST API responsivo (200 OK / RLS ativo)",
          };
        }
        return {
          id: "banco",
          nome: "Banco de Dados (Supabase PostgreSQL)",
          estado: "indisponivel",
          detalhe: `Banco retornou status ${res.status}`,
        };
      } catch {
        return {
          id: "banco",
          nome: "Banco de Dados (Supabase PostgreSQL)",
          estado: "indisponivel",
          detalhe: "Falha de conexão com banco de dados",
        };
      }
    })(),
  ]);

  // 4. Terminal (AGENT_TOKEN Deno.env)
  const terminalStatus: IntegracaoStatus = env("AGENT_TOKEN")
    ? {
        id: "terminal",
        nome: "Terminal Agent Exec",
        estado: "online",
        detalhe: "Secret AGENT_TOKEN configurado (whitelist ativa)",
      }
    : {
        id: "terminal",
        nome: "Terminal Agent Exec",
        estado: "pendente_configuracao",
        detalhe: "aguarda secret AGENT_TOKEN",
      };

  // 5. E-mail (Gmail do dono): refresh automático só com o trio
  // GMAIL_REFRESH_TOKEN/CLIENT_ID/CLIENT_SECRET; só o access token
  // fixo expira em ~1h — o detalhe diz isso em vez de fingir "online"
  // permanente. Só presença/nomes, nunca valores.
  const temRefreshGmail = ["GMAIL_REFRESH_TOKEN", "GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET"]
    .every((n) => (Deno.env.get(n) || "").trim());
  const emailStatus: IntegracaoStatus = temRefreshGmail
    ? {
        id: "email",
        nome: "E-mail (Gmail API)",
        estado: "online",
        detalhe: "Refresh automatico configurado (trio GMAIL_* presente)",
      }
    : env("GMAIL_ACCESS_TOKEN")
    ? {
        id: "email",
        nome: "E-mail (Gmail API)",
        estado: "online",
        detalhe: "So GMAIL_ACCESS_TOKEN (expira ~1h, sem refresh; docs/GMAIL-REFRESH.md)",
      }
    : {
        id: "email",
        nome: "E-mail (Gmail API)",
        estado: "pendente_configuracao",
        detalhe: "aguarda secrets GMAIL_* (docs/GMAIL-REFRESH.md)",
      };

  // 5b. Resend (provedor 1 do transacional; Gmail é o fallback).
  // Presença da chave NÃO prova domínio verificado — o detalhe diz isso.
  const resendStatus: IntegracaoStatus = env("RESEND_API_KEY")
    ? {
        id: "resend",
        nome: "E-mail transacional (Resend)",
        estado: "online",
        detalhe: "RESEND_API_KEY presente (dominio remetente precisa estar verificado; senao cai p/ Gmail)",
      }
    : {
        id: "resend",
        nome: "E-mail transacional (Resend)",
        estado: "pendente_configuracao",
        detalhe: "sem RESEND_API_KEY; envio usa o fallback Gmail do dono",
      };

  const integracoes: IntegracaoStatus[] = [
    agenteRes.status === "fulfilled" ? agenteRes.value : { id: "agente", nome: "Agente Skynet (Render)", estado: "indisponivel", detalhe: "Erro interno" },
    iaRes.status === "fulfilled" ? iaRes.value : { id: "ia", nome: "Inteligência Artificial (OpenAI / Nemotron)", estado: "indisponivel", detalhe: "Erro interno" },
    webRes.status === "fulfilled" ? webRes.value : { id: "web", nome: "Busca Web (Serp/Google/Bing)", estado: "indisponivel", detalhe: "Erro interno" },
    terminalStatus,
    emailStatus,
    resendStatus,
    bancoRes.status === "fulfilled" ? bancoRes.value : { id: "banco", nome: "Banco de Dados (Supabase PostgreSQL)", estado: "indisponivel", detalhe: "Erro interno" },
  ];

  const corpo = JSON.stringify({ ok: true, integracoes });
  cacheStatus = { em: Date.now(), corpo };
  return new Response(corpo, {
    headers: { ...CORS, "Content-Type": "application/json" },
  });
});
