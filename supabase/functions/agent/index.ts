// Edge Function: agent — ponte segura entre o navegador e o agente do Render.
// O AGENT_TOKEN nunca vai para o frontend: quem fala com o Render é esta função.
//
// TODAS as ferramentas exigem autenticação (sessão x-session do login por
// código, JWT do Supabase Auth ou chamada interna com service role) — as
// "livres" também: memoria_*, perguntar, imagem e abrir mexem em dados do
// dono ou gastam cota/chave. "terminal" (Codex) exige ainda plano liberado: PRO/dev/admin; free tem cota 0 (_shared/plano.ts).
// A identidade do payload (email) é SEMPRE sobrescrita pela autenticada,
// para ninguém ler/gravar memória de outra conta informando o e-mail dela.
import { acessoAvancado, corsAutenticado, planoHeaders, resolverIdentidade } from "../_shared/identidade.ts";
import { acessoAvancado, corsAutenticado, resolverIdentidade } from "../_shared/identidade.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { negacaoAvancado } from "../_shared/plano.ts";
import { AVISO_CONTEUDO_EXTERNO, contratoDa, validarPayload } from "../_shared/tool-engine.ts";
import { ferramentaBloqueada, registrarAprovacaoLeve, ROTULOS } from "../_shared/permissoes.ts";
import { sinalComTimeout } from "../_shared/cancelamento.ts";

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
  const bloqueioManut = await guardManutencao(req, { cors: CORS, ident });
  if (bloqueioManut) return bloqueioManut;
  if (TOOLS_PRO.has(tool) && !acessoAvancado(ident)) {
    return json(negacaoAvancado("codex", ident.tier), 403);
  }

  // Permissões do dono valem também no clique direto: "bloqueado" nunca
  // executa (antes o botão Criar imagem passava por cima da página de
  // Permissões). Leve/crítico: o clique direto É a decisão do usuário
  // daquela execução; leve ainda registra a aprovação do dia p/ o chat.
  if (!ident.interno) {
    const donos = [ident.id, ident.authUserId ?? "", ident.contaId ?? ""];
    if (await ferramentaBloqueada(donos, tool).catch(() => true)) {
      return json({
        ok: false,
        codigo: "permissao_bloqueada",
        error: `${ROTULOS[tool] ?? tool} está bloqueado nas suas Permissões. Libere em Permissões para usar.`,
      }, 403);
    }
    void registrarAprovacaoLeve(ident.id, tool).catch(() => {});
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

  if (req.signal.aborted) {
    return json({ ok: false, codigo: "cancelado", error: "Execução cancelada." }, 499);
  }
  try {
    const r = await fetch(`${base}/tools/${tool}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
        "X-Skynet-User": ident.id,
        // plano EFETIVO: ADM por e-mail vai admin, senão o Render recusa
        "X-Skynet-Tier": planoHeaders(ident).tier,
        "X-Skynet-Role": planoHeaders(ident).role,
      },
      body: corpo,
      signal: sinalComTimeout(req.signal, contratoDa(tool)?.timeoutMs ?? TIMEOUT_PADRAO_MS),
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
    // Cancelamento do cliente aborta a chamada ao Render e é cancelado,
    // nunca timeout/falha do agente.
    if (req.signal.aborted) {
      return json({ ok: false, codigo: "cancelado", error: "Execução cancelada." }, 499);
    }
    const nome = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError"
      ? "timeout"
      : "sem conexão";
    return json({ ok: false, error: `Falha ao falar com o agente (${nome}).` }, 504);
  }
});
