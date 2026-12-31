// Edge Function: conversations — histórico do usuário.
// GET           → lista de conversas
// GET ?id=X     → mensagens da conversa X
// PATCH ?id=X   → renomear/organizar { title?, fixada?, arquivada?, pasta? }
//                 (fixar/arquivar/pasta exigem a migration
//                  20261231070000; sem ela, 503 honesto, nunca sucesso fingido)
// DELETE ?id=X  → apagar conversa
import { createClient } from "npm:@supabase/supabase-js@2";
import { contaDaSessao, jwtInvalidadoParaAuthUser } from "../_shared/sessao.ts";
import { headersCorrelacao, metricas, registrarLog, resolverExecucaoId } from "../_shared/observabilidade.ts";
import { criarLimitador, ehUuid, validarTexto } from "../_shared/seguranca.ts";
import {
  ehErroPayloadAusente,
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

  // ---- lista (com busca opcional por título ou conteúdo das mensagens) ----
  // Organização (fixada/arquivada/pasta) entra quando a migration existe;
  // sem ela a lista básica responde com organizacaoDisponivel:false.
  if (req.method === "GET" && !id) {
    const listar = async (colunas: string) => {
      if (q && userId && !accountId) {
        // RPC devolve setof conversations: com a migration, já traz as
        // colunas novas; o select abaixo só vale p/ os outros caminhos
        const r = await svc.rpc("search_conversations", { uid: userId, q });
        return { data: r.data as ConvRow[] | null, error: r.error };
      }
      let consulta = dono(svc.from("conversations").select(colunas));
      if (q) consulta = consulta.ilike("title", `%${q.replace(/[%_]/g, "")}%`);
      const r = await consulta.order("updated_at", { ascending: false }).limit(100);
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
    // caminho RPC sem migration: linhas sem as colunas novas denunciam
    if (conversations?.length && !("pinned_at" in conversations[0])) {
      organizacaoDisponivel = false;
    }
    const linhas = ordenarConversas((conversations ?? []) as unknown as Record<string, unknown>[]);
    return json({
      ok: true,
      organizacaoDisponivel,
      conversations: linhas.map((c) => conversaParaTela(c)),
    });
  }

  if (!id) return json({ ok: false, error: "Parâmetro id obrigatório." }, 400);

  // garante que a conversa é do usuário antes de qualquer operação
  const { data: conv } = await dono(
    svc.from("conversations").select("id").eq("id", id),
  ).maybeSingle();
  if (!conv) return json({ ok: false, error: "Conversa não encontrada." }, 404);

  if (req.method === "GET") {
    const buscar = (colunas: string) =>
      svc
        .from("messages")
        .select(colunas)
        .eq("conversation_id", id)
        .order("created_at", { ascending: true })
        .limit(500);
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
    return json({ ok: true, messages });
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
    const { error } = await dono(svc.from("conversations").delete().eq("id", id));
    if (error) return falhar("Falha ao apagar.", error);
    return json({ ok: true });
  }

  return json({ ok: false, error: "Método não suportado." }, 405);
});
