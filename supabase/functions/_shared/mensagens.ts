// mensagens — contrato da tabela public.messages com o histórico.
//
// Causa raiz do HTTP 500 ao abrir conversa do histórico (2026-12-31):
// o commit 416eeb8 (2026-11-07) passou a selecionar/gravar messages.payload
// (player de mídia e quadro de clima voltando ao reabrir a conversa), mas
// nenhuma migration criou a coluna. Em produção a coluna não existe, então
// GET conversations?id= sempre falhava (Postgres 42703) e o insert da
// resposta direta com payload era descartado em silêncio.
//
// A correção completa é a migration 20261231030000_messages_payload.sql.
// Este helper é a defesa em profundidade: se a função subir antes da
// migration, o histórico abre sem payload em vez de dar 500, e a resposta
// direta é gravada sem o extra em vez de sumir.

export const SELECT_MENSAGENS = "id, role, content, created_at, payload";
export const SELECT_MENSAGENS_SEM_PAYLOAD = "id, role, content, created_at";

interface ErroPostgrest {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

/** True só quando o erro é "coluna payload não existe" (schema atrasado). */
export function ehErroPayloadAusente(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as ErroPostgrest;
  const texto = `${e.message ?? ""} ${e.details ?? ""} ${e.hint ?? ""}`.toLowerCase();
  if (!texto.includes("payload")) return false;
  // 42703 = undefined_column (Postgres); PGRST204 = coluna fora do cache
  // de schema do PostgREST (insert/update com coluna inexistente).
  if (e.code === "42703" || e.code === "PGRST204") return true;
  return texto.includes("does not exist") || texto.includes("could not find");
}

/** Código+mensagem curtos para o log do servidor (nunca para o cliente). */
export function resumoErroBanco(error: unknown): { erroCodigo: string; detalhe: string } {
  const e = (error ?? {}) as ErroPostgrest;
  return {
    erroCodigo: String(e.code ?? "sem_codigo").slice(0, 32),
    detalhe: String(e.message ?? "erro desconhecido").slice(0, 200),
  };
}
