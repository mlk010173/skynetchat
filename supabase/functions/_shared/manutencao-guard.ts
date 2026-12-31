// manutencao-guard — imposição da manutenção no servidor.
//
// Uso nas funções de escrita/geração (chat ANTES de quota/stream,
// conversas, auth, automações, mídia, agente):
//   const bloqueio = await guardManutencao(req, { cors: CORS });
//   if (bloqueio) return bloqueio; // 503 + Retry-After + no-store
//
// Regras (decisão pura em _shared/manutencao.ts decidirBloqueio):
// - manutencao/somente_leitura bloqueiam escrita de não-admin;
// - admin (ehAdmin) nunca é trancado — break-glass p/ desligar;
// - sistema=true (tick de automações) bloqueia mesmo interno;
// - estado não medido (sem migration/erro/timeout) = fail-open
//   honesto: não bloqueia e não finge normal (GET /manutencao
//   expõe medido:false).
// Identidade: resolvida aqui se não vier pronta (opts.ident/admin).
// Anônimo sem identidade é tratado como não-admin.
import { svc } from "./sessao.ts";
import { ehAdmin, resolverIdentidade, type Identidade } from "./identidade.ts";
import { decidirBloqueio, type LinhaEstado } from "./manutencao.ts";

const TIMEOUT_MS = 2_500;
export const SELECT_MANUTENCAO =
  "modo, mensagem, inicio, previsao_retorno, expira_em, componentes, versao, atualizado_em";

/** Linha real do estado, ou null = não medido (fail-open). */
export async function lerLinhaManutencao(): Promise<LinhaEstado | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resultado = await Promise.race([
      Promise.resolve(
        svc().from("manutencao_estado").select(SELECT_MANUTENCAO).eq("id", 1).maybeSingle(),
      ),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TIMEOUT_MS); }),
    ]);
    if (!resultado || resultado.error || !resultado.data) return null;
    return resultado.data as LinhaEstado;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function guardManutencao(
  req: Request,
  opts: {
    cors?: Record<string, string>;
    /** false = leitura (passa; drenagem). Default true. */
    escrita?: boolean;
    /** tick/cron: bloqueia mesmo chamada interna. */
    sistema?: boolean;
    ident?: Identidade | null;
    /** admin já conhecido pelo chamador (evita resolver de novo). */
    admin?: boolean;
  } = {},
): Promise<Response | null> {
  if (req.method === "OPTIONS") return null;
  const linha = await lerLinhaManutencao();
  // Atalho: sem bloqueio possível, nem resolve identidade (custo zero
  // no caminho normal — só paga identidade fora do normal).
  const previa = decidirBloqueio({ linha, escrita: opts.escrita ?? true, sistema: opts.sistema });
  if (!previa.bloquear) return null;

  let admin = opts.admin;
  if (admin === undefined && !opts.sistema) {
    const ident = opts.ident !== undefined
      ? opts.ident
      : await resolverIdentidade(req).catch(() => null);
    admin = ident ? ehAdmin(ident) : false;
  }
  const decisao = decidirBloqueio({
    linha, escrita: opts.escrita ?? true, sistema: opts.sistema, admin: admin === true,
  });
  if (!decisao.bloquear) return null;

  return new Response(
    JSON.stringify({
      ok: false,
      erro: decisao.modo === "manutencao"
        ? "O SKYNETchat está em manutenção. Tente de novo mais tarde."
        : "O SKYNETchat está em modo somente leitura. Envios estão pausados.",
      error: decisao.modo === "manutencao" ? "maintenance" : "read_only",
      erro_codigo: decisao.modo,
      modo: decisao.modo,
      mensagem: decisao.mensagem,
      previsao_retorno: decisao.previsaoRetorno,
      retry_after: decisao.retryAfter,
    }),
    {
      status: 503,
      headers: {
        ...(opts.cors ?? {}),
        "Content-Type": "application/json",
        "Retry-After": String(decisao.retryAfter),
        "Cache-Control": "no-store",
      },
    },
  );
}
