// manutencao — estado real de manutenção do SKYNETchat.
//
// GET  /functions/v1/manutencao            público, somente leitura.
//      Contrato em docs/manutencao-estado.md. Fail-open: se a tabela
//      não existir (migration ainda não aplicada), der erro ou
//      estourar o timeout, responde 200 com medido=false/modo=null
//      ("não medido/indisponível") — nunca trava o site nem finge
//      "normal". Cache-Control: no-store SEMPRE (bypass_permitido é
//      calculado por requisitante no servidor; cache público vazaria
//      o bypass do admin p/ anônimo e atrasaria o desligar).
// GET  /functions/v1/manutencao?historico=1  só admin: últimas 50
//      mudanças (quem ligou/desligou, de→para, quando).
// POST /functions/v1/manutencao            só admin (RBAC existente:
//      resolverIdentidade + ehAdmin de _shared/identidade.ts).
//      Corpo: {modo, mensagem?, previsao_retorno?, expira_em?|prazo_minutos?, componentes?}.
//      Escrita atômica estado+auditoria via RPC manutencao_definir
//      (executável só por service_role; PostgREST não escreve).
//      Sem a migration aplicada: 503 honesto, nada é fingido.
//
// verify_jwt=false (config.toml): o GET é público e o POST aceita
// x-session (login por código) além de JWT — a identidade é resolvida
// aqui dentro, como nas demais funções autenticadas da casa.
import { json } from "../_shared/apikey.ts";
import { svc } from "../_shared/sessao.ts";
import { ehAdmin, resolverIdentidade } from "../_shared/identidade.ts";
import {
  montarRespostaPublica,
  respostaIndisponivel,
  validarPedido,
} from "../_shared/manutencao.ts";
import { lerLinhaManutencao } from "../_shared/manutencao-guard.ts";

const TIMEOUT_MS = 3_000;
const SEM_CACHE = { "Cache-Control": "no-store" };

async function comTimeout<T>(p: PromiseLike<T>, ms = TIMEOUT_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(p),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function exigirAdmin(req: Request) {
  const ident = await resolverIdentidade(req);
  if (!ident) return { erro: json({ ok: false, erro: "não autenticado" }, 401) };
  if (!ehAdmin(ident)) return { erro: json({ ok: false, erro: "somente admin" }, 403) };
  return { ident };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  const url = new URL(req.url);

  if (req.method === "GET" && url.searchParams.get("historico") === "1") {
    const { erro } = await exigirAdmin(req);
    if (erro) return erro;
    const resultado = await comTimeout(
      svc()
        .from("manutencao_historico")
        .select("id, modo_de, modo_para, mensagem, previsao_retorno, expira_em, componentes, ator_account_id, ator_rotulo, criado_em")
        .order("criado_em", { ascending: false })
        .limit(50),
    );
    if (!resultado || resultado.error) {
      return json(
        { ok: false, erro: "histórico indisponível (migration aplicada?)", erro_codigo: "historico_indisponivel" },
        503,
        { "Cache-Control": "no-store" },
      );
    }
    return json({ ok: true, historico: resultado.data ?? [] }, 200, { "Cache-Control": "no-store" });
  }

  if (req.method === "GET") {
    const linha = await lerLinhaManutencao();
    if (!linha) {
      // Fail-open honesto: 200, medido:false — o site segue de pé.
      return json(respostaIndisponivel(), 200, SEM_CACHE);
    }
    // bypass_permitido calculado no servidor: só admin autenticado.
    // Sem identidade (anônimo) nem tenta resolver (custo zero).
    let bypass = false;
    if (req.headers.get("authorization") || req.headers.get("x-session")) {
      const ident = await resolverIdentidade(req).catch(() => null);
      bypass = ident ? ehAdmin(ident) : false;
    }
    return json(
      montarRespostaPublica(linha, new Date(), { bypassPermitido: bypass }),
      200, SEM_CACHE,
    );
  }

  if (req.method === "POST") {
    const { ident, erro } = await exigirAdmin(req);
    if (erro) return erro;

    let corpoBruto: unknown;
    try {
      corpoBruto = await req.json();
    } catch {
      return json({ ok: false, erro: "JSON inválido" }, 400);
    }
    const pedido = validarPedido(corpoBruto);
    if (!pedido.ok) return json({ ok: false, erro: pedido.erro }, 400);

    const { valor } = pedido;
    const resultado = await comTimeout(
      svc().rpc("manutencao_definir", {
        p_modo: valor.modo,
        p_mensagem: valor.mensagem,
        p_previsao_retorno: valor.previsaoRetorno,
        p_expira_em: valor.expiraEm,
        p_componentes: valor.componentes,
        p_ator_account_id: ident!.contaId,
        p_ator_rotulo: ident!.email ?? ident!.id,
      }),
      8_000,
    );
    if (!resultado || resultado.error) {
      const msg = String((resultado?.error as { message?: string } | undefined)?.message ?? "");
      const semMigration = /manutencao_definir|does not exist|schema cache/i.test(msg);
      return json(
        {
          ok: false,
          erro: semMigration
            ? "migration de manutenção ainda não aplicada — nada foi alterado"
            : "falha ao gravar o estado de manutenção — nada foi alterado",
          erro_codigo: semMigration ? "migration_pendente" : "gravacao_falhou",
        },
        503,
        { "Cache-Control": "no-store" },
      );
    }

    const dados = resultado.data as { status?: string; erro?: string; estado?: Record<string, unknown> };
    if (dados?.status === "invalid") {
      return json({ ok: false, erro: dados.erro ?? "pedido inválido" }, 400);
    }

    return json(
      {
        ok: true,
        alterado: dados?.status === "ok",
        estado: montarRespostaPublica(dados?.estado ?? null, new Date(), { bypassPermitido: true }),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  }

  return json({ ok: false, erro: "método não suportado" }, 405);
});
