// computer — SKYNET COMPUTER / LIVE WORKSPACE.
// Ponte autenticada entre o navegador do usuário e o Chromium real que roda no
// worker (server/computer.mjs, no Render). Cada conta tem a própria sessão: o id
// da sessão do worker nunca é reaproveitado por outra conta.
//
// Regra de honestidade: se o worker estiver fora do ar ou sem browser, a resposta
// é 503 com motivo "browser_indisponivel" e o erro real. Nunca uma tela inventada.
import { svc } from "../_shared/sessao.ts";
import { ipDe, liberar } from "../_shared/limite.ts";
import { acessoAvancado, emailsAdmin, planoHeaders, resolverIdentidade, type Identidade } from "../_shared/identidade.ts";
import { negacaoAvancado, podeAvancado } from "../_shared/plano.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { ferramentaBloqueada } from "../_shared/permissoes.ts";

const AGENTE = (Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com").replace(/\/+$/, "");
const TOKEN = Deno.env.get("AGENT_TOKEN") ?? "";

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, x-session, content-type, x-client-info",
  "access-control-allow-methods": "POST, GET, OPTIONS",
};
const json = (codigo: number, corpo: unknown) =>
  new Response(JSON.stringify(corpo), {
    status: codigo,
    headers: { ...cors, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const ACOES = new Set([
  "iniciar", "estado", "tela", "clique", "digitar", "tecla", "rolar",
  "navegar", "voltar", "avancar", "recarregar",
  "abas", "nova_aba", "trocar_aba", "fechar_aba",
  "inspecionar", "logs", "reiniciar", "encerrar", "diagnostico",
]);
// ações de leitura/navegação que podem ser refeitas numa sessão recriada
const RECRIAVEIS = new Set(["estado", "tela", "navegar", "abas"]);

type Dono = { contaId: string; tier: string; role: string; liberado: boolean; donos: string[] };

async function dono(req: Request): Promise<Dono | null> {
  const ident: Identidade | null = await resolverIdentidade(req).catch(() => null);
  if (ident) {
    // interno sem conta não tem sessão própria: sem x-conta-id não abre
    // computador "compartilhado" do id interno.
    if (ident.interno && !ident.contaId) return null;
    const plano = planoHeaders(ident);
    return {
      contaId: ident.contaId ?? ident.id,
      tier: plano.tier, role: plano.role,
      liberado: acessoAvancado(ident),
      donos: [ident.id, ident.contaId ?? "", ident.authUserId ?? ""].filter(Boolean),
    };
  }
  // chamada interna legada do próprio backend: x-conta-id com a service key
  // no header apikey (o resolverIdentidade só aceita Authorization). O plano
  // continua sendo o da conta indicada — service key não libera conta free.
  const interna = (req.headers.get("x-conta-id") ?? "").trim();
  const chave = req.headers.get("apikey") ?? "";
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (interna && chave && service && chave === service) {
    const { data: c } = await svc().from("accounts")
      .select("id, tier, role, blocked, recovery_email, recovery_email_verified, auth_user_id")
      .eq("id", interna).maybeSingle();
    if (!c || (c as any).blocked) return null;
    const tier = (c as any).tier ?? "free";
    const role = (c as any).role ?? "user";
    // ADM por e-mail verificado vale também no caminho legado
    const adminEmail = (c as any).recovery_email_verified === true &&
      emailsAdmin().includes(String((c as any).recovery_email ?? "").trim().toLowerCase());
    return {
      contaId: String((c as any).id),
      tier: adminEmail ? "admin" : tier,
      role: adminEmail ? "admin" : role,
      liberado: adminEmail || podeAvancado({ tier, role }),
      donos: [String((c as any).id), String((c as any).auth_user_id ?? "")].filter(Boolean),
    };
  }
  return null;
}

async function sessaoDaConta(contaId: string) {
  const { data } = await svc()
    .from("computer_sessions")
    .select("id, worker_id, estado, url_atual, criado_em, ultimo_uso")
    .eq("account_id", contaId)
    .eq("estado", "ativa")
    .order("criado_em", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data as { id: string; worker_id: string; estado: string; url_atual: string | null } | null;
}

async function falarWorker(acao: string, corpo: Record<string, unknown>, plano?: { tier: string; role: string }) {
  const r = await fetch(`${AGENTE}/compute/${acao}`, {
    method: "POST",
    headers: {
        "content-type": "application/json", authorization: `Bearer ${TOKEN}`,
        ...(plano ? { "x-skynet-tier": plano.tier, "x-skynet-role": plano.role } : {}),
      },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(acao === "iniciar" || acao === "navegar" || acao === "diagnostico" ? 45_000 : 30_000),
  }).catch((e) => ({ ok: false, status: 0, erro: String(e) }) as any);
  if ((r as any).status === 0) {
    return { ok: false, motivo: "worker_indisponivel", detalhe: String((r as any).erro ?? "sem resposta").slice(0, 200) };
  }
  const texto = await r.text().catch(() => "");
  let dados: any = null;
  try { dados = JSON.parse(texto); } catch { dados = { ok: false, detalhe: texto.slice(0, 200) }; }
  if (r.status === 401) return { ok: false, motivo: "worker_nao_autorizado", detalhe: "token do worker recusado" };
  if (!r.ok && !dados?.erro) return { ...dados, ok: false, motivo: "falha_no_worker", detalhe: texto.slice(0, 200) };
  return dados;
}

/** Cria sessão nova no worker e registra no banco, encerrando a anterior. */
async function criarSessao(contaId: string, url: unknown, atual: { id: string } | null, plano?: { tier: string; role: string }) {
  const workerId = `${contaId}:${crypto.randomUUID().slice(0, 8)}`;
  const r = await falarWorker("iniciar", { sessao: workerId, url: url ?? "https://example.com" }, plano);
  const db = svc();
  if (!r?.ok) {
    await db.from("computer_sessions").update({ estado: "falhou", ultimo_uso: new Date().toISOString() }).eq("account_id", contaId).eq("estado", "ativa");
    return { ok: false as const, r };
  }
  if (atual) await db.from("computer_sessions").update({ estado: "encerrada", ultimo_uso: new Date().toISOString() }).eq("id", atual.id);
  const { data: nova } = await db
    .from("computer_sessions")
    .insert({
      account_id: contaId,
      worker_id: workerId,
      estado: "ativa",
      url_atual: (r as any)?.url ?? String(url ?? ""),
      permissoes: { navegar: true, clicar: true, digitar: true, inspecionar: true },
    })
    .select("id")
    .maybeSingle();
  return { ok: true as const, r, sessaoId: (nova as any)?.id ?? null };
}

const respostaFalhaWorker = (r: any) => json(503, {
  ok: false,
  motivo: r?.motivo ?? "browser_indisponivel",
  detalhe: r?.erro ?? r?.detalhe ?? "o worker não conseguiu abrir o navegador",
});

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  const bloqueioManut = await guardManutencao(req, { cors: cors, escrita: req.method !== "GET" && req.method !== "HEAD" });
  if (bloqueioManut) return bloqueioManut;

  const url = new URL(req.url);
  const donoDaChamada = await dono(req);
  if (!donoDaChamada) return json(401, { ok: false, erro: "não autorizado" });
  const { contaId } = donoDaChamada;
  // Computador fechado para free (cota 0): 403 antes de tocar no worker,
  // inclusive no GET de catálogo/sessão — a UI não promete o que não abre.
  if (!donoDaChamada.liberado) return json(403, negacaoAvancado("computador", donoDaChamada.tier));

  // -------- catálogo (GET) --------
  if (req.method === "GET") {
    const s = await sessaoDaConta(contaId);
    return json(200, {
      ok: true,
      acoes: [...ACOES],
      worker: AGENTE,
      sessao: s ? { id: s.id, estado: s.estado, url: s.url_atual } : null,
    });
  }

  // limite: 90 ações/min por conta (tela ao vivo consome, então é generoso)
  if (!(await liberar(`computer:${contaId}:${ipDe(req)}`, 90, "minute"))) {
    return json(429, { ok: false, erro: "muitas ações em pouco tempo", retry_after: 60 });
  }

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { body = {}; }
  const acao = String(body.acao ?? body.action ?? "").trim().toLowerCase();
  if (!ACOES.has(acao)) {
    return json(400, { ok: false, erro: `ação desconhecida: ${acao || "(vazia)"}`, acoes: [...ACOES] });
  }
  // "bloqueado" vale no botão direto (encerrar continua: parar nunca é proibido)
  if (acao !== "encerrar" &&
      await ferramentaBloqueada(donoDaChamada.donos, "computer").catch(() => true)) {
    return json(403, { ok: false, codigo: "permissao_bloqueada",
      erro: "Computador está bloqueado nas suas Permissões. Libere em Permissões para usar." });
  }

  // -------- diagnóstico: não precisa de sessão --------
  if (acao === "diagnostico") {
    const r = await falarWorker("diagnostico", {}, donoDaChamada);
    return json(200, r);
  }

  // -------- iniciar / reiniciar: garante sessão no worker --------
  if (acao === "iniciar" || acao === "reiniciar") {
    const atual = await sessaoDaConta(contaId);
    if (atual && acao === "iniciar") {
      // já existe no banco: confirma se está viva no worker
      const tela = await falarWorker("tela", { sessao: atual.worker_id }, donoDaChamada);
      if (tela?.ok) {
        return json(200, { ...tela, sessao: { id: atual.id, url: atual.url_atual }, reaproveitada: true });
      }
      // Sessão morta (worker reiniciou/caiu): encerra o resto no worker e
      // recria, em vez de devolver o erro da tela para sempre.
      await falarWorker("encerrar", { sessao: atual.worker_id }, donoDaChamada).catch(() => null);
      const criada = await criarSessao(contaId, body.url ?? atual.url_atual ?? "https://example.com", atual, donoDaChamada);
      if (!criada.ok) return respostaFalhaWorker(criada.r);
      return json(200, { ...criada.r, sessao: { id: criada.sessaoId, url: (criada.r as any)?.url }, recriada: true });
    }
    if (atual && acao === "reiniciar") {
      // Fecha a sessão antiga NO WORKER antes de criar a nova: sem isso o
      // Chromium antigo vazava (o banco marcava encerrada, o browser ficava
      // vivo ocupando uma das vagas do worker).
      await falarWorker("encerrar", { sessao: atual.worker_id }, donoDaChamada).catch(() => null);
    }
    const criada = await criarSessao(contaId, body.url ?? "https://example.com", atual, donoDaChamada);
    if (!criada.ok) return respostaFalhaWorker(criada.r);
    return json(200, { ...criada.r, sessao: { id: criada.sessaoId, url: (criada.r as any)?.url } });
  }

  // -------- demais ações: precisam de sessão ativa --------
  const sessao = await sessaoDaConta(contaId);
  if (!sessao) return json(409, { ok: false, erro: "nenhuma sessão ativa: chame iniciar primeiro", motivo: "sem_sessao" });

  let r = await falarWorker(acao, { ...body, sessao: sessao.worker_id }, donoDaChamada);
  if (!r?.ok && RECRIAVEIS.has(acao) && /sessão não existe|sessao nao existe/i.test(String(r?.erro ?? ""))) {
    // Worker perdeu a sessão (restart): recria na última URL conhecida (ou no
    // destino do navegar) e devolve o estado novo, em vez de travar no erro.
    const criada = await criarSessao(contaId, body.url ?? sessao.url_atual ?? "https://example.com", sessao, donoDaChamada);
    if (!criada.ok) return respostaFalhaWorker(criada.r);
    return json(200, { ...criada.r, sessao: { id: criada.sessaoId, url: (criada.r as any)?.url }, recriada: true });
  }
  const db = svc();
  await db.from("computer_sessions").update({ ultimo_uso: new Date().toISOString() }).eq("id", sessao.id);
  if (acao === "encerrar") {
    await db.from("computer_sessions").update({ estado: "encerrada" }).eq("id", sessao.id);
  }
  if (typeof (r as any)?.url === "string" && (r as any).url) {
    await db.from("computer_sessions").update({ url_atual: (r as any).url }).eq("id", sessao.id);
  }
  const codigo = (r as any)?.ok === false && (r as any)?.motivo ? 503 : 200;
  return json(codigo, r);
});
