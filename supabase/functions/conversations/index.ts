// Edge Function: conversations — histórico do usuário.
// GET           → lista de conversas (?limite=&offset=&q=; temMais)
// POST          → criar conversa { title? }
// GET ?id=X     → mensagens: página MAIS RECENTE (?limite= até 500,
//                 ?antes=<created_at>|<id>; temMais + proximoCursor)
// PATCH ?id=X   → renomear/organizar { title?, fixada?, arquivada?, pasta? }
//                 (organização exige migration 20261231070000; sem ela
//                 lista básica + organizacaoDisponivel:false, PATCH 503)
// DELETE ?id=X  → apagar (RPC transacional apagar_conversa, fallback
//                 p/ delete direto pré-migration)
import { createClient } from "npm:@supabase/supabase-js@2";
import { contaDaSessao, jwtInvalidadoParaAuthUser } from "../_shared/sessao.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { headersCorrelacao, metricas, registrarLog, resolverExecucaoId } from "../_shared/observabilidade.ts";
import { criarLimitador, ehUuid, validarTexto } from "../_shared/seguranca.ts";
import {
  cursorHistorico,
  ehErroPayloadAusente,
  ehErroRpcAusente,
  LIMITE_HISTORICO_MAX,
  LIMITE_HISTORICO_PADRAO,
  LIMITE_LISTA_MAX,
  LIMITE_LISTA_PADRAO,
  parseCursorHistorico,
  parseLimite,
  parseOffset,
  payloadParaHistorico,
  resumoErroBanco,
  SELECT_MENSAGENS,
  SELECT_MENSAGENS_SEM_PAYLOAD,
} from "../_shared/mensagens.ts";
import {
  conversaParaTela, ehErroColunaAusente, ordenarConversas,
  SELECT_CONVERSAS, SELECT_CONVERSAS_BASICO, validarPatchConversa,
} from "../_shared/conversas-organizacao.ts";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-session, x-api-key, x-execucao-id, x-request-id",
  "Access-Control-Expose-Headers": "x-execucao-id",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
};

interface ConvRow { id: string; title: string; updated_at: string; pinned_at?: string | null; archived_at?: string | null; folder?: string | null }

// primeira camada de rate limit por dono (por isolate)
const limiteConversas = criarLimitador({ limite: 240, janelaMs: 60_000 });

Deno.serve(async (req) => {
  const inicio = Date.now();
  const { id: execucaoId } = resolverExecucaoId(req.headers);
  const json = (body: Record<string, unknown>, status = 200) => {
    metricas.registrar({ operacao: "conversations", ok: status < 400, duracaoMs: Date.now() - inicio });
    registrarLog({
      servico: "conversations", evento: "requisicao", execucaoId,
      nivel: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
      metodo: req.method, status, duracaoMs: Date.now() - inicio,
    });
    return new Response(JSON.stringify({ execucaoId, ...body }), {
      status,
      headers: { ...CORS, ...headersCorrelacao(execucaoId), "Content-Type": "application/json" },
    });
  };
  // 500 com causa no log do servidor (código+mensagem do banco): sem isso o
  // episódio do payload ausente ficou invisível — o cliente só via a frase
  // genérica e nenhum log guardava o erro original.
  const falhar = (mensagem: string, error: unknown) => {
    registrarLog({
      servico: "conversations", evento: "erro_banco", execucaoId, nivel: "error",
      metodo: req.method, status: 500, ...resumoErroBanco(error),
    });
    return json({ ok: false, error: mensagem }, 500);
  };
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...CORS, ...headersCorrelacao(execucaoId) } });
  }
  if (!["GET", "POST", "PATCH", "DELETE"].includes(req.method)) {
    return json({ ok: false, error: "Método não suportado." }, 405);
  }
  // Manutenção: leitura drena (GET passa); escrita de não-admin 503.
  if (req.method !== "GET") {
    const bloqueioManut = await guardManutencao(req, { cors: CORS });
    if (bloqueioManut) return bloqueioManut;
  }

  const svc = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  // ---- exige sessão: token opaco (x-session) da conta, ou JWT do Supabase ----
  const sessao = req.headers.get("x-session") ?? "";
  let userId: string | null = null;
  let accountId: string | null = null;

  if (sessao) {
    const conta = await contaDaSessao(req);
    if (!conta) return json({ ok: false, error: "Sessão inválida ou expirada." }, 401);
    accountId = conta.id;
  } else {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      return json({ ok: false, error: "Autenticação necessária." }, 401);
    }
    const { data } = await svc.auth.getUser(authHeader.slice(7));
    userId = data?.user?.id ?? null;
    if (!userId) return json({ ok: false, error: "Sessão inválida ou expirada." }, 401);
    // Item 4: JWT pré-rotação de código não é mais sessão.
    if (await jwtInvalidadoParaAuthUser(authHeader.slice(7).trim(), userId)) {
      return json({ ok: false, error: "Sessão inválida ou expirada. Entre de novo." }, 401);
    }
  }

  const dono = (query: any) => (accountId ? query.eq("account_id", accountId) : query.eq("user_id", userId!));

  const decisao = limiteConversas.tentar(accountId ?? userId ?? "anonimo");
  if (!decisao.permitido) {
    return json({ ok: false, error: "Muitas requisições. Espere um pouco." }, 429);
  }

  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (id !== null && !ehUuid(id)) {
    return json({ ok: false, error: "Parâmetro id inválido." }, 400);
  }
  const qV = validarTexto(url.searchParams.get("q"), { campo: "q", min: 1, max: 200, obrigatorio: false });
  if (!qV.ok) return json({ ok: false, error: qV.erro }, 400);
  const q = qV.texto || null;
  const limiteLista = parseLimite(url.searchParams.get("limite"), LIMITE_LISTA_PADRAO, LIMITE_LISTA_MAX);
  const limiteHistorico = parseLimite(url.searchParams.get("limite"), LIMITE_HISTORICO_PADRAO, LIMITE_HISTORICO_MAX);
  const offsetV = parseOffset(url.searchParams.get("offset"));
  const cursorV = parseCursorHistorico(url.searchParams.get("antes"));
  if (!limiteLista.ok) return json({ ok: false, error: limiteLista.erro }, 400);
  if (!offsetV.ok) return json({ ok: false, error: offsetV.erro }, 400);
  if (!cursorV.ok) return json({ ok: false, error: cursorV.erro }, 400);

  // ---- lista (com busca opcional por título ou conteúdo das mensagens) ----
  // Organização (fixada/arquivada/pasta) entra quando a migration existe;
  // sem ela a lista básica responde com organizacaoDisponivel:false.
  if (req.method === "GET" && !id) {
    const listar = async (colunas: string) => {
      if (q && userId && !accountId) {
        const r = await svc.rpc("search_conversations", { uid: userId, q });
        return { data: r.data as ConvRow[] | null, error: r.error };
      }
      let consulta = dono(svc.from("conversations").select(colunas));
      if (q) consulta = consulta.ilike("title", `%${q.replace(/[%_]/g, "")}%`);
      // limite+1 p/ temMais sem count; ordenação fixada é dentro da página
      const r = await consulta.order("updated_at", { ascending: false })
        .range(offsetV.offset, offsetV.offset + limiteLista.limite);
      return { data: r.data as ConvRow[] | null, error: r.error };
    };
    let { data: conversations, error } = await listar(SELECT_CONVERSAS);
    let organizacaoDisponivel = true;
    if (error && ehErroColunaAusente(error)) {
      organizacaoDisponivel = false;
      registrarLog({
        servico: "conversations", evento: "organizacao_ausente_fallback", execucaoId,
        nivel: "warn", ...resumoErroBanco(error),
      });
      ({ data: conversations, error } = await listar(SELECT_CONVERSAS_BASICO));
    }
    if (error) return falhar("Falha ao listar conversas.", error);
    if (conversations?.length && !("pinned_at" in conversations[0])) {
      organizacaoDisponivel = false;
    }
    let lista = conversations ?? [];
    let temMais = false;
    if (q && userId && !accountId) {
      temMais = lista.length > offsetV.offset + limiteLista.limite;
      lista = lista.slice(offsetV.offset, offsetV.offset + limiteLista.limite);
    } else if (lista.length > limiteLista.limite) {
      temMais = true;
      lista = lista.slice(0, limiteLista.limite);
    }
    const linhas = ordenarConversas(lista as unknown as Record<string, unknown>[]);
    return json({
      ok: true,
      organizacaoDisponivel,
      temMais,
      conversations: linhas.map((c) => conversaParaTela(c)),
    });
  }

  // ---- criar (POST sem id): título opcional, dono = sessão ----
  if (req.method === "POST" && !id) {
    const body = await req.json().catch(() => null);
    const bruto = typeof body?.title === "string" ? body.title.trim().slice(0, 120) : "";
    const title = bruto || "Nova conversa";
    const linha = accountId ? { account_id: accountId, title } : { user_id: userId!, title };
    const { data: criada, error } = await svc
      .from("conversations")
      .insert(linha)
      .select("id, title, updated_at")
      .single();
    if (error) return falhar("Falha ao criar conversa.", error);
    return json({ ok: true, conversation: criada }, 201);
  }

  if (!id) return json({ ok: false, error: "Parâmetro id obrigatório." }, 400);

  // garante que a conversa é do usuário antes de qualquer operação
  const { data: conv } = await dono(
    svc.from("conversations").select("id").eq("id", id),
  ).maybeSingle();
  if (!conv) return json({ ok: false, error: "Conversa não encontrada." }, 404);

  if (req.method === "GET") {
    // Página mais recente (desc) revertida p/ ordem cronológica: com
    // asc+limit, conversa com >500 mensagens reabria sem as últimas.
    // limite+1 detecta página anterior sem count; cursor (created_at,id)
    // desempata timestamps iguais.
    const buscar = (colunas: string) => {
      let query = svc
        .from("messages")
        .select(colunas)
        .eq("conversation_id", id);
      if (cursorV.cursor) {
        const { createdAt, id: cursorId } = cursorV.cursor;
        query = query.or(
          `created_at.lt.${createdAt},and(created_at.eq.${createdAt},id.lt.${cursorId})`,
        );
      }
      return query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(limiteHistorico.limite + 1);
    };
    let { data: messages, error } = await buscar(SELECT_MENSAGENS);
    if (error && ehErroPayloadAusente(error)) {
      // Schema atrasado (migration 20261231030000 ainda não aplicada):
      // abre o histórico sem os extras de mídia/clima em vez de 500.
      registrarLog({
        servico: "conversations", evento: "payload_ausente_fallback", execucaoId,
        nivel: "warn", ...resumoErroBanco(error),
      });
      ({ data: messages, error } = await buscar(SELECT_MENSAGENS_SEM_PAYLOAD));
    }
    if (error) return falhar("Falha ao carregar mensagens.", error);
    const linhas = (messages ?? []) as Array<Record<string, unknown>>;
    const temMais = linhas.length > limiteHistorico.limite;
    const pagina = linhas.slice(0, limiteHistorico.limite).reverse().map((m) => ({
      ...m,
      // Legado gigante/fora da allowlist não volta no histórico.
      ...("payload" in m ? { payload: payloadParaHistorico(m.payload) } : {}),
    }));
    return json({
      ok: true,
      messages: pagina,
      temMais,
      proximoCursor: temMais && pagina.length ? cursorHistorico(pagina[0]) : null,
    });
  }

  if (req.method === "PATCH") {
    const body = await req.json().catch(() => null);
    const validado = validarPatchConversa(body);
    if (!validado.ok) return json({ ok: false, error: validado.erro }, 400);
    const { data: atualizada, error } = await dono(
      svc.from("conversations").update(validado.patch).eq("id", id),
    ).select(SELECT_CONVERSAS).maybeSingle();
    if (error && ehErroColunaAusente(error)) {
      if (validado.organizacao) {
        return json({
          ok: false,
          error: "Fixar/arquivar/pasta ainda não está ativo no servidor (migration de organização pendente). Nada foi alterado.",
        }, 503);
      }
      // renomear puro continua funcionando sem a migration
      const { error: erroTitulo } = await dono(
        svc.from("conversations").update({ title: validado.patch.title }).eq("id", id),
      );
      if (erroTitulo) return falhar("Falha ao renomear.", erroTitulo);
      return json({ ok: true, organizacaoDisponivel: false });
    }
    if (error) return falhar("Falha ao atualizar a conversa.", error);
    return json({
      ok: true,
      organizacaoDisponivel: true,
      conversation: atualizada ? conversaParaTela(atualizada as unknown as Record<string, unknown>) : null,
    });
  }

  if (req.method === "DELETE") {
    // RPC transacional: mensagens + resumos de memória somem junto, sem
    // depender de FK cascade existir no banco (o baseline versionado não
    // tinha FK messages→conversations; produção tem, mas o delete não pode
    // depender disso). Eventos de atividade ficam até a retenção de 30d
    // (decisão documentada na migration 20261230010000).
    const rpc = await svc.rpc("apagar_conversa", {
      p_id: id,
      p_account_id: accountId,
      p_user_id: userId,
    });
    if (!rpc.error) {
      const resultado = (rpc.data ?? {}) as Record<string, unknown>;
      if (resultado.ok === false) {
        return json({ ok: false, error: "Conversa não encontrada." }, 404);
      }
      return json({ ok: true, apagadas: resultado.apagadas ?? null });
    }
    if (!ehErroRpcAusente(rpc.error)) return falhar("Falha ao apagar.", rpc.error);
    // Migration ainda não aplicada: delete direto (comportamento anterior,
    // cascata do banco se existir) em vez de quebrar o botão excluir.
    registrarLog({
      servico: "conversations", evento: "apagar_conversa_rpc_ausente", execucaoId,
      nivel: "warn", ...resumoErroBanco(rpc.error),
    });
    const { error } = await dono(svc.from("conversations").delete().eq("id", id));
    if (error) return falhar("Falha ao apagar.", error);
    return json({ ok: true, apagadas: null });
  }

  return json({ ok: false, error: "Método não suportado." }, 405);
});
