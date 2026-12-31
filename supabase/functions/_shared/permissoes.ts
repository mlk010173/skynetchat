// Política de permissões das ferramentas do SKYNET (persistência).
// Núcleo puro (PADROES/ROTULOS/piso/modo) em ./politica.ts.
import { createClient } from "npm:@supabase/supabase-js@2";
import { aplicarPiso, PADROES, ROTULOS, type Politica } from "./politica.ts";

import { politicaEfetiva } from "./politica.ts";
import { modoDaConta, type ModoConta } from "./plano.ts";

export { aplicarPiso, PADROES, pisoPolitica, ROTULOS } from "./politica.ts";
export { modoDaConta };
export type { ModoConta, Politica };

const svc = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

/** Política efetiva da ferramenta para a conta (banco manda, padrão é o fallback). */
export async function politicaDa(dono: string, ferramenta: string): Promise<Politica> {
  const padrao = PADROES[ferramenta] ?? "critico";
  if (!dono) return padrao;
  const { data } = await svc()
    .from("acc_permissoes")
    .select("politica, aprovado_em")
    .eq("dono", dono)
    .eq("ferramenta", ferramenta)
    .maybeSingle();
  // piso: linha antiga "livre" p/ terminal/sandbox/mcp não desliga o cartão
  const politica = politicaEfetiva(ferramenta, data?.politica ?? padrao);
  if (politica === "leve" && data?.aprovado_em) {
    const horas = (Date.now() - new Date(data.aprovado_em).getTime()) / 3_600_000;
    return horas < 24 ? "livre" : "leve";
  }
  return politica;
}

export async function assinatura(ferramenta: string, payload: unknown): Promise<string> {
  const bruto = `${ferramenta}:${JSON.stringify(payload ?? {})}`;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bruto));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
}

/** Cria (ou reaproveita) um pedido de autorização pendente. */
export async function pedirAutorizacao(
  dono: string,
  ferramenta: string,
  payload: unknown,
  resumo: string,
  extra: { conversa?: string | null; texto?: string | null } = {},
): Promise<{ id: string; politica: Politica } | null> {
  if (!dono) return null;
  const db = svc();
  const sig = await assinatura(ferramenta, payload);
  const { data: aberto } = await db
    .from("acc_pedidos")
    .select("id")
    .eq("dono", dono)
    .eq("ferramenta", ferramenta)
    .eq("assinatura", sig)
    .eq("estado", "pendente")
    .gt("expira_em", new Date().toISOString())
    .maybeSingle();
  if (aberto?.id) {
    if (extra.conversa || extra.texto) {
      await db.from("acc_pedidos").update({
        conversa_id: extra.conversa ?? null,
        pedido_texto: (extra.texto ?? "").slice(0, 1200) || null,
      }).eq("id", aberto.id);
    }
    return { id: aberto.id, politica: "critico" };
  }
  const { data, error } = await db
    .from("acc_pedidos")
    .insert({
      dono,
      ferramenta,
      assinatura: sig,
      payload: payload ?? {},
      resumo: resumo.slice(0, 240),
      conversa_id: extra.conversa ?? null,
      pedido_texto: (extra.texto ?? "").slice(0, 1200) || null,
    })
    .select("id")
    .maybeSingle();
  if (error || !data?.id) return null;
  return { id: data.id, politica: "critico" };
}

/**
 * Procura autorização válida já dada pelo usuário para esta execução.
 * Consome o pedido (uma autorização vale uma execução).
 */
export async function autorizacaoVale(
  dono: string,
  ferramenta: string,
  payload: unknown,
): Promise<{ autorizado: boolean; pedidoId?: string }> {
  if (!dono) return { autorizado: false };
  const db = svc();
  const sig = await assinatura(ferramenta, payload);
  const { data } = await db
    .from("acc_pedidos")
    .select("id")
    .eq("dono", dono)
    .eq("ferramenta", ferramenta)
    .eq("assinatura", sig)
    .eq("estado", "autorizado")
    .gt("expira_em", new Date().toISOString())
    .order("decidido_em", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data?.id) return { autorizado: false };
  // claim atômico: duas execuções simultâneas não consomem a mesma autorização
  const { data: consumido } = await db
    .from("acc_pedidos")
    .update({ estado: "usado" })
    .eq("id", data.id)
    .eq("estado", "autorizado")
    .select("id")
    .maybeSingle();
  if (!consumido?.id) return { autorizado: false };
  return { autorizado: true, pedidoId: data.id };
}

export async function decidir(dono: string, pedidoId: string, autorizar: boolean) {
  const db = svc();
  const { data: pedido } = await db
    .from("acc_pedidos")
    .select("id, ferramenta, estado")
    .eq("id", pedidoId)
    .eq("dono", dono)
    .maybeSingle();
  if (!pedido) return { ok: false, erro: "pedido não encontrado" };
  if (pedido.estado !== "pendente") {
    // já decidido: dizer o estado real em vez de um erro genérico no cartão
    const erro = pedido.estado === "negado"
      ? "Este pedido já foi negado. Peça de novo no chat se quiser tentar outra vez."
      : pedido.estado === "usado"
        ? "Esta autorização já foi usada. Peça de novo no chat."
        : undefined;
    return { ok: pedido.estado === "autorizado", estado: pedido.estado, ...(erro ? { erro } : {}) };
  }
  // claim atômico: autorizar x negar simultâneos — só um vence; o outro
  // recebe o estado real em vez de um ok mentiroso (corrida provada ao vivo)
  const { data: decidido } = await db
    .from("acc_pedidos")
    .update({ estado: autorizar ? "autorizado" : "negado", decidido_em: new Date().toISOString() })
    .eq("id", pedidoId)
    .eq("dono", dono)
    .eq("estado", "pendente")
    .select("id")
    .maybeSingle();
  if (!decidido?.id) {
    const { data: atual } = await db
      .from("acc_pedidos").select("estado").eq("id", pedidoId).eq("dono", dono).maybeSingle();
    const estado = atual?.estado ?? "desconhecido";
    return { ok: estado === "autorizado" && autorizar, estado,
      erro: "Este pedido já foi decidido. Veja o estado atual no cartão." };
  }
  if (autorizar) {
    // "leve" aprovado vale o dia inteiro; "critico" volta a pedir na próxima
    const politica = PADROES[pedido.ferramenta] ?? "critico";
    // não rebaixa política própria mais dura (critico/bloqueado escolhidos
    // pelo dono continuam valendo depois de autorizar uma execução)
    const { data: atual } = await db
      .from("acc_permissoes").select("politica")
      .eq("dono", dono).eq("ferramenta", pedido.ferramenta).maybeSingle();
    if (politica === "leve" && (!atual || atual.politica === "leve")) {
      await db.from("acc_permissoes").upsert({
        dono,
        ferramenta: pedido.ferramenta,
        politica: "leve",
        aprovado_em: new Date().toISOString(),
        atualizado_em: new Date().toISOString(),
      }, { onConflict: "dono,ferramenta" });
    }
  }
  return { ok: true, ferramenta: pedido.ferramenta, autorizado: autorizar };
}

/** Lista políticas efetivas + pedidos pendentes da conta. */
export async function painel(dono: string) {
  const db = svc();
  const [{ data: politicas }, { data: pedidos }] = await Promise.all([
    db.from("acc_permissoes").select("ferramenta, politica, aprovado_em").eq("dono", dono),
    db
      .from("acc_pedidos")
      .select("id, ferramenta, resumo, criado_em, estado")
      .eq("dono", dono)
      .in("estado", ["pendente", "autorizado"])
      .gt("expira_em", new Date().toISOString())
      .order("criado_em", { ascending: false })
      .limit(20),
  ]);
  const mapa: Record<string, { politica: Politica; aprovado_em: string | null }> = {};
  for (const [ferramenta, politica] of Object.entries(PADROES)) {
    mapa[ferramenta] = { politica, aprovado_em: null };
  }
  for (const p of politicas ?? []) {
    mapa[p.ferramenta] = { politica: politicaEfetiva(p.ferramenta, p.politica), aprovado_em: p.aprovado_em ?? null };
  }
  return {
    ferramentas: Object.entries(mapa).map(([nome, v]) => ({
      ferramenta: nome,
      rotulo: ROTULOS[nome] ?? nome,
      politica: v.politica,
      aprovado_em: v.aprovado_em,
    })),
    pedidos: pedidos ?? [],
  };
}


// ---------------------------------------------------------------------------
// RETOMADA: o agente continua o que estava fazendo depois da autorização
// ---------------------------------------------------------------------------

export type PedidoRetomada = {
  id: string;
  ferramenta: string;
  payload: Record<string, unknown>;
  texto: string;
  resumo: string;
};

const FRASE_DE_APROVACAO = /^\s*(autorizo|autorizado|aprovado|pode(\s+(executar|continuar|ir|rodar|fazer|mandar))?|sim|ok|okay|vai|manda|mande|executa|execute|roda|libera|liberado|continu[ae]|continuar|continua|segue|prossiga|bora|confirma|confirmo)\b/i;

export const pareceAprovacao = (texto: string) => FRASE_DE_APROVACAO.test(String(texto ?? ""));

/** Pedido autorizado que ainda não foi executado (o que fazer ao continuar). */
export async function pedidoPorId(dono: string, id: string): Promise<PedidoRetomada | null> {
  if (!dono || !id) return null;
  const { data } = await svc()
    .from("acc_pedidos")
    .select("id, ferramenta, payload, pedido_texto, resumo, estado, expira_em, continuado_em")
    .eq("id", id)
    .eq("dono", dono)
    .maybeSingle();
  if (!data) return null;
  if (data.estado !== "autorizado") return null; // pendente/negado/usado não executa
  // replay: autorização já retomada ou expirada não executa de novo
  // (antes, reenviar o mesmo body.continuar rodava a ferramenta sem limite)
  if (data.continuado_em) return null;
  if (!data.expira_em || Date.parse(String(data.expira_em)) <= Date.now()) return null;
  return {
    id: data.id,
    ferramenta: data.ferramenta,
    payload: (data.payload ?? {}) as Record<string, unknown>,
    texto: String(data.pedido_texto ?? ""),
    resumo: String(data.resumo ?? ""),
  };
}

/** Último pedido autorizado e não executado da conta (preferindo a mesma conversa). */
export async function pedidoParaContinuar(
  dono: string,
  conversaId?: string | null,
): Promise<PedidoRetomada | null> {
  if (!dono) return null;
  const db = svc();
  const base = () =>
    db
      .from("acc_pedidos")
      .select("id, ferramenta, payload, pedido_texto, resumo, conversa_id, continuado_em")
      .eq("dono", dono)
      .eq("estado", "autorizado")
      .is("continuado_em", null)
      .gt("expira_em", new Date().toISOString())
      .order("decidido_em", { ascending: false })
      .limit(5);
  const { data } = conversaId
    ? await base().eq("conversa_id", conversaId)
    : await base();
  const linha = (data ?? [])[0] ?? null;
  if (linha) {
    return {
      id: linha.id,
      ferramenta: linha.ferramenta,
      payload: (linha.payload ?? {}) as Record<string, unknown>,
      texto: String(linha.pedido_texto ?? ""),
      resumo: String(linha.resumo ?? ""),
    };
  }
  if (conversaId) return pedidoParaContinuar(dono, null);
  return null;
}

/** Reivindica a retomada uma única vez (claim atômico). true = pode executar. */
export async function marcarContinuado(id: string): Promise<boolean> {
  if (!id) return false;
  const { data } = await svc()
    .from("acc_pedidos")
    .update({ continuado_em: new Date().toISOString() })
    .eq("id", id)
    .eq("estado", "autorizado")
    .is("continuado_em", null)
    .gt("expira_em", new Date().toISOString())
    .select("id")
    .maybeSingle();
  return Boolean(data?.id);
}

// ---------------------------------------------------------------------------
// MATRIZ POR MODO (backend manda; o frontend só exibe)
// ---------------------------------------------------------------------------

export function matrizDoModo(modo: ModoConta): { modo: ModoConta; rotulo: string; regras: string[] } {
  const comum = [
    "Ferramenta livre (pesquisa, clima, cálculo, memória) roda direto.",
    "Ferramenta leve (imagem, widget, arquivo) pede autorização 1x por dia no chat; o clique direto no botão conta como essa autorização.",
    "Ferramenta crítica (terminal, deploy, sandbox, MCP) pede autorização a cada execução do agente.",
    "Bloqueado nesta página nunca executa — nem pelo chat, nem pelo botão direto.",
  ];
  if (modo === "adm") {
    return { modo, rotulo: "ADM/dev", regras: [
      "Sem limite diário de mensagens.",
      "Ferramenta leve roda direto, sem pedir (só para ADM/dev).",
      "Ferramenta crítica continua pedindo autorização sempre, mesmo para ADM.",
      "Terminal, infra e deploy liberados (com a autorização acima).",
      ...comum.slice(3),
    ] };
  }
  if (modo === "pro") {
    return { modo, rotulo: "Cliente PRO", regras: [
      "Até 400 mensagens por dia.",
      "Terminal, infra e deploy liberados, sempre com autorização (infra: 1x por dia).",
      ...comum,
    ] };
  }
  if (modo === "cliente") {
    return { modo, rotulo: "Cliente (gratuito)", regras: [
      "Até 40 mensagens por dia.",
      "Terminal, infra e deploy são recursos avançados fechados no plano gratuito.",
      ...comum,
    ] };
  }
  return { modo, rotulo: "Novato (sem login)", regras: [
    "Chat anônimo com limite por IP.",
    "Não autoriza ferramenta leve/crítica: precisa entrar na conta.",
    "Terminal, infra e deploy fechados.",
    "Imagem pelo botão direto funciona com quota por IP; pelo chat, pede login.",
  ] };
}

/**
 * A ferramenta está BLOQUEADA para algum dos ids do dono?
 * (login por código usa accounts.id; e-mail usa o uid do Auth — a política
 * pode ter sido gravada sob qualquer um dos dois, vale a mais restritiva.)
 */
export async function ferramentaBloqueada(donos: string[], ferramenta: string): Promise<boolean> {
  if (!(ferramenta in PADROES)) return false;
  for (const dono of donos.filter(Boolean)) {
    if ((await politicaDa(dono, ferramenta)) === "bloqueado") return true;
  }
  return false;
}

/**
 * Clique direto do usuário numa ferramenta leve = a autorização do dia.
 * Registra aprovado_em para o chat não pedir de novo nas próximas 24h.
 * Não sobrescreve política diferente de "leve" (bloqueado/crítico/livre
 * escolhidos pelo dono continuam valendo).
 */
export async function registrarAprovacaoLeve(dono: string, ferramenta: string): Promise<void> {
  if (!dono || PADROES[ferramenta] !== "leve") return;
  const atual = await politicaDa(dono, ferramenta);
  if (atual !== "leve") return; // livre já aprovado hoje ou política própria
  await svc().from("acc_permissoes").upsert({
    dono,
    ferramenta,
    politica: "leve",
    aprovado_em: new Date().toISOString(),
    atualizado_em: new Date().toISOString(),
  }, { onConflict: "dono,ferramenta" });
}
