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

// ---- payload: allowlist + teto de tamanho (frente conversations 2026-12-31) ----
// O payload só existe para reabrir player de mídia / quadro de clima no
// histórico (frontend/src/conversas.js lê payload.midia e payload.quadro).
// Sem teto, um extra gigante (resposta de provedor, URL com dados embutidos)
// inflava a linha e toda abertura de histórico. Acima do teto o extra é
// descartado — o texto da mensagem NUNCA é perdido por causa do extra.
export const PAYLOAD_MAX_BYTES = 32_768;
const CHAVES_PAYLOAD = ["midia", "quadro"] as const;

function payloadEnxuto(extra: unknown): Record<string, unknown> | undefined {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return undefined;
  const fonte = extra as Record<string, unknown>;
  const saida: Record<string, unknown> = {};
  for (const chave of CHAVES_PAYLOAD) {
    const valor = fonte[chave];
    if (valor && typeof valor === "object" && !Array.isArray(valor)) saida[chave] = valor;
  }
  if (!Object.keys(saida).length) return undefined;
  try {
    if (new TextEncoder().encode(JSON.stringify(saida)).length > PAYLOAD_MAX_BYTES) return undefined;
  } catch {
    return undefined; // circular/BigInt: descarta o extra, mantém o texto
  }
  return saida;
}

/** Extra pronto para gravar em messages.payload (undefined = gravar sem extra). */
export function payloadParaGravar(extra: unknown): Record<string, unknown> | undefined {
  return payloadEnxuto(extra);
}

/** Payload lido do banco, seguro para devolver no histórico ({} se inválido/gigante). */
export function payloadParaHistorico(payload: unknown): Record<string, unknown> {
  return payloadEnxuto(payload) ?? {};
}

// ---- paginação do histórico ----
// Antes: order asc + limit 500 devolvia as 500 PRIMEIRAS mensagens — numa
// conversa longa, reabrir perdia justamente as mais recentes. Agora a página
// padrão é a mais recente (desc + reverse na função) e `antes=<cursor>`
// busca páginas anteriores. Cursor = "<created_at ISO>|<id>" da mensagem
// mais antiga da página atual (desempate por id: created_at pode repetir).
export const LIMITE_HISTORICO_PADRAO = 500;
export const LIMITE_HISTORICO_MAX = 500;
export const LIMITE_LISTA_PADRAO = 100;
export const LIMITE_LISTA_MAX = 200;

export function parseLimite(
  raw: string | null,
  padrao: number,
  max: number,
): { ok: true; limite: number } | { ok: false; erro: string } {
  if (raw === null || raw === "") return { ok: true, limite: padrao };
  if (!/^\d{1,6}$/.test(raw)) return { ok: false, erro: "Parâmetro limite inválido." };
  const n = Number(raw);
  if (n < 1) return { ok: false, erro: "Parâmetro limite inválido." };
  return { ok: true, limite: Math.min(n, max) };
}

export function parseOffset(
  raw: string | null,
): { ok: true; offset: number } | { ok: false; erro: string } {
  if (raw === null || raw === "") return { ok: true, offset: 0 };
  if (!/^\d{1,9}$/.test(raw)) return { ok: false, erro: "Parâmetro offset inválido." };
  return { ok: true, offset: Math.min(Number(raw), 100_000) };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function cursorHistorico(m: { created_at?: unknown; id?: unknown }): string | null {
  if (typeof m?.created_at !== "string" || typeof m?.id !== "string") return null;
  if (!UUID_RE.test(m.id) || Number.isNaN(Date.parse(m.created_at))) return null;
  return `${m.created_at}|${m.id}`;
}

export function parseCursorHistorico(
  raw: string | null,
): { ok: true; cursor: { createdAt: string; id: string } | null } | { ok: false; erro: string } {
  if (raw === null || raw === "") return { ok: true, cursor: null };
  const [createdAt, id, ...resto] = raw.split("|");
  if (resto.length || !createdAt || !id || !UUID_RE.test(id) || Number.isNaN(Date.parse(createdAt))) {
    return { ok: false, erro: "Parâmetro antes inválido." };
  }
  // Normaliza p/ ISO UTC: o filtro PostgREST compara timestamptz, e a forma
  // canônica evita ambiguidade de fuso vinda do cliente.
  return { ok: true, cursor: { createdAt: new Date(createdAt).toISOString(), id } };
}

/** True quando a RPC apagar_conversa ainda não existe (migration não aplicada). */
export function ehErroRpcAusente(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as ErroPostgrest;
  const texto = `${e.message ?? ""} ${e.details ?? ""} ${e.hint ?? ""}`.toLowerCase();
  if (!texto.includes("apagar_conversa")) return false;
  // PGRST202 = função fora do schema cache; 42883 = undefined_function.
  return e.code === "PGRST202" || e.code === "42883" ||
    texto.includes("could not find") || texto.includes("does not exist");
}
