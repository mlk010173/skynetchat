// SKYNET · organização de conversas (núcleo puro): fixar, arquivar, pastas.
//
// Colunas (migration 20261231070000_conversas_organizacao.sql):
//   pinned_at timestamptz, archived_at timestamptz, folder text
// Sem a migration aplicada, a edge `conversations` cai para a lista básica
// (organizacaoDisponivel:false) e o PATCH de organização responde 503
// honesto — nunca finge que fixou/arquivou.

export const COLUNAS_ORGANIZACAO = "pinned_at, archived_at, folder";
export const SELECT_CONVERSAS = `id, title, updated_at, ${COLUNAS_ORGANIZACAO}`;
export const SELECT_CONVERSAS_BASICO = "id, title, updated_at";

export interface PatchConversa {
  title?: string;
  pinned_at?: string | null;
  archived_at?: string | null;
  folder?: string | null;
}

/** Erro do PostgREST indicando coluna inexistente (migration pendente). */
export function ehErroColunaAusente(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  if (!e) return false;
  if (e.code === "42703" || e.code === "PGRST204") return true;
  return /pinned_at|archived_at|folder/.test(String(e.message ?? "")) &&
    /does not exist|not found|schema cache/i.test(String(e.message ?? ""));
}

export function limparPasta(bruto: unknown): string | null {
  if (bruto === null) return null;
  const pasta = String(bruto ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  return pasta || null;
}

/**
 * Corpo do PATCH -> update válido. Aceita { title?, fixada?, arquivada?,
 * pasta? } (nomes da tela) e também os nomes das colunas. Pelo menos um
 * campo precisa vir; tipo errado é erro, não coerção silenciosa.
 */
export function validarPatchConversa(
  body: unknown,
  agora: string = new Date().toISOString(),
): { ok: true; patch: PatchConversa; organizacao: boolean } | { ok: false; erro: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, erro: "Corpo inválido." };
  }
  const b = body as Record<string, unknown>;
  const patch: PatchConversa = {};
  let organizacao = false;

  if ("title" in b || "titulo" in b) {
    const title = typeof (b.title ?? b.titulo) === "string"
      ? String(b.title ?? b.titulo).trim().slice(0, 120)
      : "";
    if (!title) return { ok: false, erro: "Título inválido." };
    patch.title = title;
  }
  const booleano = (chaves: string[], campo: "pinned_at" | "archived_at", rotulo: string) => {
    for (const chave of chaves) {
      if (!(chave in b)) continue;
      if (typeof b[chave] !== "boolean") return `${rotulo} precisa ser true ou false.`;
      patch[campo] = b[chave] ? agora : null;
      organizacao = true;
      return null;
    }
    return null;
  };
  const erroFixada = booleano(["fixada", "pinned"], "pinned_at", "fixada");
  if (erroFixada) return { ok: false, erro: erroFixada };
  const erroArquivada = booleano(["arquivada", "archived"], "archived_at", "arquivada");
  if (erroArquivada) return { ok: false, erro: erroArquivada };

  if ("pasta" in b || "folder" in b) {
    const bruto = "pasta" in b ? b.pasta : b.folder;
    if (bruto !== null && typeof bruto !== "string") {
      return { ok: false, erro: "Pasta inválida." };
    }
    patch.folder = limparPasta(bruto);
    organizacao = true;
  }

  if (!Object.keys(patch).length) {
    return { ok: false, erro: "Nada para atualizar: envie title, fixada, arquivada ou pasta." };
  }
  return { ok: true, patch, organizacao };
}

/** Linha do banco -> contrato da tela (com organização quando existe). */
export function conversaParaTela(row: Record<string, unknown>) {
  return {
    id: row.id,
    title: row.title,
    updated_at: row.updated_at,
    fixada: Boolean(row.pinned_at),
    arquivada: Boolean(row.archived_at),
    pasta: limparPasta(row.folder),
  };
}

/** Fixadas primeiro (mais recente no topo), depois por updated_at desc. */
export function ordenarConversas<T extends Record<string, unknown>>(rows: T[]): T[] {
  const tempo = (v: unknown) => {
    const t = Date.parse(String(v ?? ""));
    return Number.isFinite(t) ? t : 0;
  };
  return [...rows].sort((a, b) => {
    const fixA = a.pinned_at ? 1 : 0;
    const fixB = b.pinned_at ? 1 : 0;
    if (fixA !== fixB) return fixB - fixA;
    if (fixA && tempo(a.pinned_at) !== tempo(b.pinned_at)) {
      return tempo(b.pinned_at) - tempo(a.pinned_at);
    }
    return tempo(b.updated_at) - tempo(a.updated_at);
  });
}
