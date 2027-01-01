// Política de permissões das ferramentas do SKYNET (persistência).
// Núcleo puro (PADROES/ROTULOS/piso/modo) em ./politica.ts.
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  aplicarPiso, ferramentaCanonica, PADROES, politicaDaLinha,
  politicaMaisRestritiva, ROTULOS, type Politica,
} from "./politica.ts";

import { politicaEfetiva } from "./politica.ts";
import { modoDaConta, type ModoConta } from "./plano.ts";

export { aplicarPiso, PADROES, pisoPolitica, resumoHumanoPedido, ROTULOS } from "./politica.ts";
export { modoDaConta };
export type { ModoConta, Politica };

const svc = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

/** Dono único ou leitura dupla transitória (accounts.id + uid do Auth). */
export type Donos = string | string[];
export const listaDonos = (donos: Donos): string[] =>
  [...new Set((Array.isArray(donos) ? donos : [donos]).map((d) => String(d ?? "").trim()).filter(Boolean))];

/**
 * Política efetiva da ferramenta para a conta (banco manda, padrão é o fallback).
 * Fail-closed: erro de leitura NÃO vira política padrão — "bloqueado" gravado
 * não pode sumir num timeout e a ferramenta executar. Com dois ids (login por
 * e-mail grava sob o uid, por código sob accounts.id) vale a mais restritiva.
 */
export async function politicaDa(donos: Donos, ferramentaBruta: string): Promise<Politica> {
  const ferramenta = ferramentaCanonica(ferramentaBruta);
  const padrao = PADROES[ferramenta] ?? "critico";
  const ids = listaDonos(donos);
  if (!ids.length) return padrao;
  const { data, error } = await svc()
    .from("acc_permissoes")
    .select("dono, politica, aprovado_em")
    .in("dono", ids)
    .eq("ferramenta", ferramenta);
  if (error) {
    console.error("[permissoes] politicaDa falhou; fail-closed", error.message);
    return "bloqueado";
  }
  if (!data?.length) return padrao;
  return politicaMaisRestritiva(
    data.map((linha: any) => politicaDaLinha(ferramenta, linha.politica, linha.aprovado_em)),
  );
}

/** JSON canônico (chaves ordenadas): mesmo payload, qualquer ordem, mesma assinatura. */
export function jsonCanonico(valor: unknown): string {
  if (valor === null || typeof valor !== "object") return JSON.stringify(valor ?? null);
  if (Array.isArray(valor)) return `[${valor.map(jsonCanonico).join(",")}]`;
  const entradas = Object.entries(valor as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entradas.map(([k, v]) => `${JSON.stringify(k)}:${jsonCanonico(v)}`).join(",")}}`;
}

export async function assinatura(ferramenta: string, payload: unknown): Promise<string> {
  const bruto = `${ferramentaCanonica(ferramenta)}:${jsonCanonico(payload ?? {})}`;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bruto));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cria (ou reaproveita) um pedido de autorização pendente. */
export async function pedirAutorizacao(
  donos: Donos,
  ferramenta: string,
  payload: unknown,
  resumo: string,
  extra: { conversa?: string | null; texto?: string | null } = {},
): Promise<{ id: string; politica: Politica } | null> {
  const dono = listaDonos(donos)[0] ?? "";
  if (!dono) return null;
  ferramenta = ferramentaCanonica(ferramenta);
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
      }).eq("id", aberto.id).eq("dono", dono);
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
  donos: Donos,
  ferramentaBruta: string,
  payload: unknown,
): Promise<{ autorizado: boolean; pedidoId?: string }> {
  const ids = listaDonos(donos);
  if (!ids.length) return { autorizado: false };
  const ferramenta = ferramentaCanonica(ferramentaBruta);
  const db = svc();
  const sig = await assinatura(ferramenta, payload);
  const { data } = await db
    .from("acc_pedidos")
    .select("id")
    .in("dono", ids)
    .eq("ferramenta", ferramenta)
    .eq("assinatura", sig)
    .eq("estado", "autorizado")
    // Replay entre caminhos: pedido já retomado (continuado_em) NÃO vale
    // de novo aqui — uma autorização, uma execução, em qualquer caminho.
    .is("continuado_em", null)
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
    .is("continuado_em", null)
    .gt("expira_em", new Date().toISOString())
    .select("id")
    .maybeSingle();
  if (!consumido?.id) return { autorizado: false };
  return { autorizado: true, pedidoId: data.id };
}

export async function decidir(donos: Donos, pedidoId: string, autorizar: boolean) {
  const ids = listaDonos(donos);
  const dono = ids[0] ?? "";
  const db = svc();
  const { data: pedido } = await db
    .from("acc_pedidos")
    .select("id, dono, ferramenta, estado, expira_em")
    .eq("id", pedidoId)
    .in("dono", ids)
    .maybeSingle();
  if (!pedido) return { ok: false, erro: "pedido não encontrado" };
  // Cartão expirado não decide: autorizar depois do prazo não grava
  // aprovado_em do dia (leve) nem mente ok p/ critico que nunca executa.
  if (pedido.estado === "pendente" &&
      (!pedido.expira_em || Date.parse(String(pedido.expira_em)) <= Date.now())) {
    return { ok: false, estado: "expirado",
      erro: "Este pedido expirou. Peça de novo no chat para gerar um cartão novo." };
  }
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
    .in("dono", ids)
    .eq("estado", "pendente")
    .gt("expira_em", new Date().toISOString())
    .select("id")
    .maybeSingle();
  if (!decidido?.id) {
    const { data: atual } = await db
      .from("acc_pedidos").select("estado, expira_em").eq("id", pedidoId).in("dono", ids).maybeSingle();
    if (atual?.estado === "pendente" &&
        (!atual.expira_em || Date.parse(String(atual.expira_em)) <= Date.now())) {
      return { ok: false, estado: "expirado",
        erro: "Este pedido expirou. Peça de novo no chat para gerar um cartão novo." };
    }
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
      .in("dono", ids).eq("ferramenta", pedido.ferramenta)
      .order("atualizado_em", { ascending: false }).limit(1).maybeSingle();
    if (politica === "leve" && (!atual || atual.politica === "leve")) {
      await db.from("acc_permissoes").upsert({
        dono: pedido.dono ?? dono,
        ferramenta: pedido.ferramenta,
        politica: "leve",
        aprovado_em: new Date().toISOString(),
        atualizado_em: new Date().toISOString(),
      }, { onConflict: "dono,ferramenta" });
    }
  }
  return { ok: true, ferramenta: pedido.ferramenta, autorizado: autorizar };
}

/** Lista políticas efetivas + pedidos pendentes da conta (dois ids fundidos). */
export async function painel(donos: Donos) {
  const ids = listaDonos(donos);
  const db = svc();
  const [{ data: politicas, error: erroPoliticas }, { data: pedidos }] = await Promise.all([
    db.from("acc_permissoes").select("dono, ferramenta, politica, aprovado_em").in("dono", ids),
    db
      .from("acc_pedidos")
      .select("id, ferramenta, resumo, criado_em, estado")
      .in("dono", ids)
      .in("estado", ["pendente", "autorizado"])
      .gt("expira_em", new Date().toISOString())
      .order("criado_em", { ascending: false })
      .limit(20),
  ]);
  const mapa: Record<string, { politica: Politica; aprovado_em: string | null }> = {};
  for (const [ferramenta, politica] of Object.entries(PADROES)) {
    mapa[ferramenta] = { politica, aprovado_em: null };
  }
  if (erroPoliticas) {
    // fail-closed também na leitura do painel: não mostrar "livre" sem prova
    for (const ferramenta of Object.keys(mapa)) mapa[ferramenta] = { politica: "bloqueado", aprovado_em: null };
  } else {
    const porFerramenta = new Map<string, { politica: Politica; aprovado_em: string | null }[]>();
    for (const p of politicas ?? []) {
      const ferramenta = ferramentaCanonica(p.ferramenta);
      if (!(ferramenta in PADROES)) continue;
      const lista = porFerramenta.get(ferramenta) ?? [];
      lista.push({ politica: politicaDaLinha(ferramenta, p.politica, p.aprovado_em), aprovado_em: p.aprovado_em ?? null });
      porFerramenta.set(ferramenta, lista);
    }
    for (const [ferramenta, linhas] of porFerramenta) {
      const politica = politicaMaisRestritiva(linhas.map((l) => l.politica));
      const aprovado = linhas.map((l) => l.aprovado_em).filter(Boolean).sort().at(-1) ?? null;
      mapa[ferramenta] = { politica, aprovado_em: aprovado };
    }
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
export async function pedidoPorId(donos: Donos, id: string): Promise<PedidoRetomada | null> {
  const ids = listaDonos(donos);
  if (!ids.length || !id) return null;
  const { data } = await svc()
    .from("acc_pedidos")
    .select("id, ferramenta, payload, pedido_texto, resumo, estado, expira_em, continuado_em")
    .eq("id", id)
    .in("dono", ids)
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
  donos: Donos,
  conversaId?: string | null,
): Promise<PedidoRetomada | null> {
  const ids = listaDonos(donos);
  if (!ids.length) return null;
  const db = svc();
  const base = () =>
    db
      .from("acc_pedidos")
      .select("id, ferramenta, payload, pedido_texto, resumo, conversa_id, continuado_em")
      .in("dono", ids)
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
  if (conversaId) return pedidoParaContinuar(ids, null);
  return null;
}

/** Reivindica a retomada uma única vez (claim atômico). true = pode executar. */
export async function marcarContinuado(id: string): Promise<boolean> {
  if (!id) return false;
  const { data } = await svc()
    .from("acc_pedidos")
    // um só estado terminal: retomado = usado (autorizacaoVale não reexecuta)
    .update({ continuado_em: new Date().toISOString(), estado: "usado" })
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
export async function ferramentaBloqueada(donos: string[], ferramentaBruta: string): Promise<boolean> {
  const ferramenta = ferramentaCanonica(ferramentaBruta);
  // Desconhecida nos caminhos de execução = bloqueada (fail-closed), igual
  // ao piso critico: nome novo sem política não executa por botão direto.
  if (!(ferramenta in PADROES)) return true;
  const ids = listaDonos(donos);
  if (!ids.length) return true;
  return (await politicaDa(ids, ferramenta)) === "bloqueado";
}

/**
 * Clique direto do usuário numa ferramenta leve = a autorização do dia.
 * Registra aprovado_em para o chat não pedir de novo nas próximas 24h.
 * Não sobrescreve política diferente de "leve" (bloqueado/crítico/livre
 * escolhidos pelo dono continuam valendo).
 */
export async function registrarAprovacaoLeve(donos: Donos, ferramentaBruta: string): Promise<void> {
  const ferramenta = ferramentaCanonica(ferramentaBruta);
  const dono = listaDonos(donos)[0] ?? "";
  if (!dono || PADROES[ferramenta] !== "leve") return;
  const atual = await politicaDa(donos, ferramenta);
  if (atual !== "leve") return; // livre já aprovado hoje ou política própria
  await svc().from("acc_permissoes").upsert({
    dono,
    ferramenta,
    politica: "leve",
    aprovado_em: new Date().toISOString(),
    atualizado_em: new Date().toISOString(),
  }, { onConflict: "dono,ferramenta" });
}
