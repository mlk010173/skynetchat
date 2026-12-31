// memorias — memórias de longo prazo do dono.
//
// Contrato antigo (mantido): list/read/delete sobre agent_memory, aceitando
// sessão x-session (login por código) além do JWT do Supabase. Cada
// identidade só enxerga as próprias memórias: agent_memory.email guarda
// conta/uid/e-mail conforme quem gravou, então o filtro cobre id da conta,
// uid do Auth, user_id e e-mail — este último só quando verificado.
//
// Ações novas (aditivas, sobre memoria_itens — o Memory Engine):
//   create/criar       {conteudo, tipo?, projeto?}  (sensível é recusado)
//   search/buscar      {consulta, projeto?, limite?} relevância + expiração
//   export/exportar    itens próprios de memoria_itens
//   forget_all/apagar_tudo {confirmacao:"APAGAR"}  exclusão pelo usuário
// Se a migration da missão ainda não foi aplicada, create/search degradam
// com honestidade (503 schema_pendente / fonte agent_memory), nunca fingem
// sucesso. Toda resposta leva x-execucao-id; log estruturado sem conteúdo.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsAutenticado, resolverIdentidade } from "../_shared/identidade.ts";
import {
  calcularExpiraEm,
  classificar,
  detectarSensivel,
  filtrarRecuperaveis,
  hashConteudo,
  limpar,
  TIPOS,
  type ItemMemoria,
} from "../_shared/memoria.ts";
import { headersCorrelacao, metricas, registrarLog, resolverExecucaoId } from "../_shared/observabilidade.ts";
import { criarLimitador, ehObjeto, idValido, limitarInteiro, validarAcao, validarTexto } from "../_shared/seguranca.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const CORS_HEADERS = {
  ...corsAutenticado("GET, POST, DELETE, OPTIONS"),
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-session, x-execucao-id, x-request-id",
  "Access-Control-Expose-Headers": "x-execucao-id",
  "Content-Type": "application/json",
};

const ACOES = [
  "list", "read", "delete",
  "create", "criar", "search", "buscar", "export", "exportar",
  "forget_all", "apagar_tudo",
] as const;
const canonica = (a: string) =>
  ({ criar: "create", buscar: "search", exportar: "export", apagar_tudo: "forget_all" } as Record<string, string>)[a] ?? a;

// primeira camada de rate limit (por isolate); o limite persistido do
// projeto continua valendo nas funções que já o usam (chat/auth/api/mcp)
const limiteLeitura = criarLimitador({ limite: 240, janelaMs: 60_000 });
const limiteEscrita = criarLimitador({ limite: 60, janelaMs: 60_000 });

Deno.serve(async (req: Request) => {
  const inicio = Date.now();
  const { id: execucaoId } = resolverExecucaoId(req.headers);
  const jsonRes = (status: number, data: any, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify({ execucaoId, ...data }), {
      status,
      headers: { ...CORS_HEADERS, ...headersCorrelacao(execucaoId), ...extra },
    });
  const fim = (acao: string, status: number, quantidade?: number) => {
    const duracaoMs = Date.now() - inicio;
    metricas.registrar({ operacao: `memorias.${acao}`, ok: status < 400, duracaoMs });
    registrarLog({
      servico: "memorias", evento: "requisicao", execucaoId,
      nivel: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
      acao, status, duracaoMs, ...(quantidade !== undefined ? { quantidade } : {}),
    });
  };

  if (req.method === "OPTIONS") {

    return new Response(null, { headers: { ...CORS_HEADERS, ...headersCorrelacao(execucaoId) } });
  }

  const bloqueioManut = await guardManutencao(req, { cors: CORS_HEADERS, escrita: req.method !== "GET" && req.method !== "HEAD" });
  if (bloqueioManut) return bloqueioManut;
  if (!["GET", "POST", "DELETE"].includes(req.method)) {
    fim("metodo", 405);
    return jsonRes(405, { ok: false, error: "Método não suportado" });
  }
  const tamanho = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(tamanho) && tamanho > 16_384) {
    fim("corpo", 413);
    return jsonRes(413, { ok: false, error: "Corpo grande demais" });
  }

  const ident = await resolverIdentidade(req);
  if (!ident) {
    fim("auth", 401);
    return jsonRes(401, { ok: false, error: "Sessão inválida ou expirada" });
  }

  const svc = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: any = {};
  if (req.method === "POST" || req.method === "DELETE") {
    const bruto = await req.json().catch(() => null);
    if (bruto !== null && !ehObjeto(bruto)) {
      fim("corpo", 400);
      return jsonRes(400, { ok: false, error: "Corpo inválido" });
    }
    body = bruto ?? {};
  }

  const url = new URL(req.url);
  const acaoBruta = validarAcao(body.action ?? url.searchParams.get("action"), ACOES, "list");
  if (!acaoBruta.ok) {
    fim("acao", 400);
    return jsonRes(400, { ok: false, error: acaoBruta.erro });
  }
  const action = canonica(acaoBruta.texto);
  const id = body.id ?? url.searchParams.get("id");

  const escrita = ["create", "delete", "forget_all"].includes(action);
  const decisao = (escrita ? limiteEscrita : limiteLeitura).tentar(`${ident.id}:${action}`);
  if (!decisao.permitido) {
    fim(action, 429);
    return jsonRes(429, { ok: false, error: "Muitas requisições. Espere um pouco." },
      { "Retry-After": String(Math.max(1, Math.ceil(decisao.esperaMs / 1000))) });
  }

  // Valores que identificam o dono em agent_memory, sem caracteres que
  // quebrariam a sintaxe do .or() do PostgREST.
  const limpo = (v: string) => v.replace(/[,()]/g, "").trim();
  const chaves = new Set<string>();
  for (const v of [ident.id, ident.contaId, ident.authUserId]) {
    if (v && limpo(v)) chaves.add(limpo(v));
  }
  if (ident.email && ident.emailVerificado && limpo(ident.email)) {
    chaves.add(limpo(ident.email));
  }
  const applyUserFilter = (query: any) => {
    const partes = [...chaves].map((c) => `email.eq.${c}`);
    if (ident.authUserId) partes.push(`user_id.eq.${limpo(ident.authUserId)}`);
    return partes.length ? query.or(partes.join(",")) : query.eq("email", "__sem-identidade__");
  };

  // Dono no Memory Engine: auth uid e/ou conta do login por código.
  const donos = [ident.authUserId, ident.contaId].filter(Boolean) as string[];
  const filtroItens = (query: any) => {
    const partes: string[] = [];
    if (ident.authUserId) partes.push(`user_id.eq.${limpo(ident.authUserId)}`);
    if (ident.contaId) partes.push(`account_id.eq.${limpo(ident.contaId)}`);
    return partes.length ? query.or(partes.join(",")) : query.eq("user_id", "00000000-0000-0000-0000-000000000000");
  };
  const auditar = async (acaoLog: string, itemId: string | null) => {
    // auditoria sem conteúdo; falha aqui nunca derruba a operação
    try {
      const linha: Record<string, unknown> = {
        user_id: ident.authUserId, account_id: ident.contaId,
        acao: acaoLog, item_id: itemId, agente: "principal",
        detalhe: { execucao_id: execucaoId },
      };
      const { error } = await svc.from("memoria_log").insert(linha);
      if (error && ident.authUserId) {
        delete linha.account_id; // schema anterior à migration da missão
        await svc.from("memoria_log").insert(linha);
      }
    } catch { /* opcional */ }
  };
  const configMemoria = async () => {
    // memoria_config é por auth uid; conta só-código usa o padrão (ativa)
    if (!ident.authUserId) return { ativa: true, retencaoDias: null as number | null, projetos: [] as string[] };
    try {
      const { data } = await svc.from("memoria_config")
        .select("ativa, retencao_dias, projetos_permitidos")
        .eq("user_id", ident.authUserId).maybeSingle();
      if (!data) return { ativa: true, retencaoDias: null, projetos: [] };
      return {
        ativa: data.ativa !== false,
        retencaoDias: typeof data.retencao_dias === "number" ? data.retencao_dias : null,
        projetos: Array.isArray(data.projetos_permitidos) ? data.projetos_permitidos : [],
      };
    } catch {
      return { ativa: true, retencaoDias: null, projetos: [] };
    }
  };

  try {
    if (action === "list") {
      const limite = limitarInteiro(body.limite ?? url.searchParams.get("limite"), 20, 1, 100);
      let query = svc
        .from("agent_memory")
        .select("id, texto, criado_em, email")
        .order("criado_em", { ascending: false })
        .limit(limite);
      query = applyUserFilter(query);
      const { data, error } = await query;
      if (error) {
        fim(action, 500);
        return jsonRes(500, { ok: false, error: "Falha ao listar memórias" });
      }
      const memorias = ((data || []) as any[]).map((m: any) => ({
        id: m.id, texto: m.texto, criado_em: m.criado_em, score: m.score ?? null,
      }));
      fim(action, 200, memorias.length);
      return jsonRes(200, { ok: true, memorias, data: memorias });
    }

    if (action === "read") {
      if (!idValido(id)) {
        fim(action, 400);
        return jsonRes(400, { ok: false, error: "ID da memória é obrigatório e deve ser válido" });
      }
      let query = svc.from("agent_memory").select("id, texto, criado_em, email").eq("id", id);
      query = applyUserFilter(query);
      const { data, error } = await query.maybeSingle();
      if (error) {
        fim(action, 500);
        return jsonRes(500, { ok: false, error: "Falha ao ler memória" });
      }
      if (!data) {
        fim(action, 404);
        return jsonRes(404, { ok: false, error: "Memória não encontrada ou sem acesso" });
      }
      fim(action, 200, 1);
      return jsonRes(200, {
        ok: true,
        memoria: { id: data.id, texto: data.texto, criado_em: data.criado_em, score: (data as any).score ?? null },
        texto: data.texto, id: data.id, criado_em: data.criado_em,
      });
    }

    if (action === "create") {
      if (!donos.length) {
        fim(action, 403);
        return jsonRes(403, { ok: false, error: "Identidade sem dono de memória" });
      }
      const conteudoV = validarTexto(body.conteudo ?? body.texto, { campo: "conteudo", min: 3, max: 1000 });
      if (!conteudoV.ok) {
        fim(action, 400);
        return jsonRes(400, { ok: false, error: conteudoV.erro });
      }
      const projetoV = validarTexto(body.projeto, { campo: "projeto", min: 1, max: 60, obrigatorio: false });
      if (!projetoV.ok) {
        fim(action, 400);
        return jsonRes(400, { ok: false, error: projetoV.erro });
      }
      const conteudo = limpar(conteudoV.texto);
      const sensivel = detectarSensivel(conteudo);
      if (sensivel.sensivel) {
        fim(action, 422);
        return jsonRes(422, {
          ok: false, error: "Conteúdo sensível não é guardado como memória", motivos: sensivel.motivos,
        });
      }
      const cfg = await configMemoria();
      if (!cfg.ativa) {
        fim(action, 409);
        return jsonRes(409, { ok: false, error: "Memória desligada nas configurações" });
      }
      const classe = classificar(conteudo);
      const tipo = (TIPOS as readonly string[]).includes(String(body.tipo ?? ""))
        ? String(body.tipo) : classe.tipo;
      const hash = await hashConteudo(conteudo);
      const linha: Record<string, unknown> = {
        user_id: ident.authUserId,
        account_id: ident.contaId,
        tipo,
        conteudo,
        resumo: classe.resumo,
        projeto: projetoV.texto || classe.projeto,
        hash_conteudo: hash,
        importancia: classe.importancia,
        sensivel: false,
        ativo: true,
        expira_em: calcularExpiraEm(Date.now(), cfg.retencaoDias),
      };
      let { data, error } = await svc.from("memoria_itens")
        .upsert(linha, { onConflict: ident.authUserId ? "user_id,hash_conteudo" : "account_id,hash_conteudo" })
        .select("id, tipo, conteudo, projeto, criado_em, expira_em").maybeSingle();
      if (error && ident.authUserId) {
        // schema anterior à migration: sem account_id/expira_em
        const legado = { ...linha };
        delete legado.account_id;
        delete legado.expira_em;
        ({ data, error } = await svc.from("memoria_itens")
          .upsert(legado, { onConflict: "user_id,hash_conteudo" })
          .select("id, tipo, conteudo, projeto, criado_em").maybeSingle());
      }
      if (error) {
        fim(action, 503);
        return jsonRes(503, {
          ok: false, estado: "schema_pendente",
          error: "Memória inteligente ainda não ativada neste banco (migration pendente)",
        });
      }
      await auditar("criar", data?.id ?? null);
      fim(action, 201, 1);
      return jsonRes(201, { ok: true, memoria: data, fonte: "memoria_itens" });
    }

    if (action === "search") {
      if (!donos.length) {
        fim(action, 403);
        return jsonRes(403, { ok: false, error: "Identidade sem dono de memória" });
      }
      const consultaV = validarTexto(body.consulta ?? body.q ?? url.searchParams.get("q"),
        { campo: "consulta", min: 1, max: 400, obrigatorio: false });
      if (!consultaV.ok) {
        fim(action, 400);
        return jsonRes(400, { ok: false, error: consultaV.erro });
      }
      const projetoV = validarTexto(body.projeto, { campo: "projeto", min: 1, max: 60, obrigatorio: false });
      if (!projetoV.ok) {
        fim(action, 400);
        return jsonRes(400, { ok: false, error: projetoV.erro });
      }
      const limite = limitarInteiro(body.limite, 10, 1, 50);
      const cfg = await configMemoria();
      // busca híbrida no banco (pgvector+texto) quando disponível; o filtro
      // puro reaplica isolamento/expiração/sensível como segunda camada
      let itens: ItemMemoria[] = [];
      let fonte = "memoria_itens";
      const donoRpc = ident.authUserId ?? ident.contaId;
      const rpc = await svc.rpc("buscar_memorias", {
        p_user: donoRpc, p_consulta: consultaV.texto,
        p_projeto: projetoV.texto || null, p_limite: limite,
      }).then((r: any) => r, () => ({ data: null, error: true }));
      if (Array.isArray(rpc.data) && rpc.data.length) {
        // a RPC não devolve dono/expiração: confirma os ids no filtro de dono
        const ids = rpc.data.map((m: any) => m.id);
        let q = svc.from("memoria_itens")
          .select("id, user_id, account_id, tipo, conteudo, projeto, importancia, sensivel, ativo, criado_em, atualizado_em, ultimo_uso_em, expira_em")
          .in("id", ids);
        q = filtroItens(q);
        const conf = await q.then((r: any) => r, () => ({ data: null, error: true }));
        if (Array.isArray(conf.data)) {
          const scorePorId = new Map(rpc.data.map((m: any) => [String(m.id), m.score]));
          itens = conf.data.map((m: any) => ({ ...m, similaridade: scorePorId.get(String(m.id)) ?? null }));
        }
      }
      if (!itens.length) {
        let q = svc.from("memoria_itens")
          .select("id, user_id, account_id, tipo, conteudo, projeto, importancia, sensivel, ativo, criado_em, atualizado_em, ultimo_uso_em, expira_em")
          .order("atualizado_em", { ascending: false }).limit(200);
        q = filtroItens(q);
        let r = await q.then((x: any) => x, () => ({ data: null, error: true }));
        if (r.error && ident.authUserId) {
          // schema anterior: sem account_id/expira_em
          r = await svc.from("memoria_itens")
            .select("id, user_id, tipo, conteudo, projeto, importancia, sensivel, ativo, criado_em, atualizado_em, ultimo_uso_em")
            .eq("user_id", ident.authUserId)
            .order("atualizado_em", { ascending: false }).limit(200)
            .then((x: any) => x, () => ({ data: null, error: true }));
        }
        if (Array.isArray(r.data)) itens = r.data;
        else fonte = "indisponivel";
      }
      const memorias = filtrarRecuperaveis(itens, {
        donos, consulta: consultaV.texto, projeto: projetoV.texto || null,
        limite, retencaoDias: cfg.retencaoDias, projetosPermitidos: cfg.projetos, ativa: cfg.ativa,
      }).map((m) => ({
        id: m.id, tipo: m.tipo, conteudo: m.conteudo, texto: m.conteudo,
        projeto: m.projeto ?? null, score: m.score,
      }));
      fim(action, 200, memorias.length);
      return jsonRes(200, { ok: true, memorias, data: memorias, fonte });
    }

    if (action === "export") {
      if (!donos.length) {
        fim(action, 403);
        return jsonRes(403, { ok: false, error: "Identidade sem dono de memória" });
      }
      let q = svc.from("memoria_itens")
        .select("id, tipo, conteudo, resumo, projeto, importancia, ativo, criado_em, atualizado_em, expira_em")
        .order("criado_em", { ascending: true }).limit(1000);
      q = filtroItens(q);
      const { data, error } = await q.then((r: any) => r, () => ({ data: null, error: true }));
      if (error) {
        fim(action, 503);
        return jsonRes(503, {
          ok: false, estado: "schema_pendente",
          error: "Memória inteligente ainda não ativada neste banco (migration pendente)",
        });
      }
      fim(action, 200, (data ?? []).length);
      return jsonRes(200, { ok: true, memorias: data ?? [], fonte: "memoria_itens" });
    }

    if (action === "delete") {
      if (!idValido(id)) {
        fim(action, 400);
        return jsonRes(400, { ok: false, error: "ID da memória é obrigatório e deve ser válido" });
      }
      // item do Memory Engine (uuid) e/ou rascunho antigo (bigint): apaga
      // onde existir, sempre com filtro de dono
      let apagou = false;
      if (donos.length && typeof id === "string" && id.includes("-")) {
        let q = svc.from("memoria_itens").delete().eq("id", id);
        q = filtroItens(q);
        const r = await q.select("id").then((x: any) => x, () => ({ data: null }));
        if (Array.isArray(r.data) && r.data.length) apagou = true;
      }
      let query = svc.from("agent_memory").delete().eq("id", id);
      query = applyUserFilter(query);
      const { data, error } = await query.select();
      if (error && !apagou) {
        fim(action, 500);
        return jsonRes(500, { ok: false, error: "Falha ao apagar memória" });
      }
      if (!apagou && (!data || data.length === 0)) {
        fim(action, 404);
        return jsonRes(404, { ok: false, error: "Memória não encontrada ou não pertence ao usuário" });
      }
      await auditar("excluir", typeof id === "string" && id.includes("-") ? id : null);
      fim(action, 200, 1);
      return jsonRes(200, { ok: true, deleted: true, id });
    }

    if (action === "forget_all") {
      if (!donos.length) {
        fim(action, 403);
        return jsonRes(403, { ok: false, error: "Identidade sem dono de memória" });
      }
      if (body.confirmacao !== "APAGAR") {
        fim(action, 400);
        return jsonRes(400, { ok: false, error: 'Confirmação obrigatória: envie confirmacao:"APAGAR"' });
      }
      let apagadasItens = 0;
      let q = svc.from("memoria_itens").delete();
      q = filtroItens(q);
      const rItens = await q.select("id").then((x: any) => x, () => ({ data: null, error: true }));
      if (Array.isArray(rItens.data)) apagadasItens = rItens.data.length;
      let qAntiga = svc.from("agent_memory").delete();
      qAntiga = applyUserFilter(qAntiga);
      const rAntiga = await qAntiga.select("id").then((x: any) => x, () => ({ data: null, error: true }));
      const apagadasAntigas = Array.isArray(rAntiga.data) ? rAntiga.data.length : 0;
      await auditar("apagar_tudo", null);
      fim(action, 200, apagadasItens + apagadasAntigas);
      return jsonRes(200, {
        ok: true, deleted: true,
        apagadas: { memoria_itens: apagadasItens, agent_memory: apagadasAntigas },
      });
    }

    fim(action, 400);
    return jsonRes(400, { ok: false, error: "Ação não suportada" });
  } catch (err: any) {
    registrarLog({
      servico: "memorias", evento: "erro", nivel: "error", execucaoId,
      erroCodigo: String(err?.name ?? "erro").slice(0, 60),
    });
    fim(action, 500);
    return jsonRes(500, { ok: false, error: "Erro interno na edge function" });
  }
});
