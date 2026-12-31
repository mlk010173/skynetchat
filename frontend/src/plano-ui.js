// plano-ui — espelho de UI do portão de plano do backend
// (supabase/functions/_shared/plano.ts): Computador/Inspecionar/Codex são
// PRO/dev/admin; free tem cota 0 e o backend recusa com 403
// plano_sem_acesso. A sidebar usa isto para rotular/desabilitar
// honestamente em vez de prometer a função e só falhar na página.
// Fail-closed igual ao backend: tier/role desconhecido ou ausente NÃO
// libera — mas "ainda não sei" (carregando/erro de rede) é estado
// próprio: a UI não desabilita quem pode ser PRO, só mantém o selo PRO
// e deixa o backend decidir (ele é a autoridade).

export const ITENS_AVANCADOS = new Set(["Computador", "Inspecionar", "Codex"]);

const TIERS_LIBERADOS = new Set(["pro", "admin"]);
const ROLES_LIBERADAS = new Set(["dev", "admin", "owner", "dono"]);

const norm = (v) => String(v ?? "").trim().toLowerCase();

/** true só para PRO/admin (tier) ou dev/admin/owner/dono (role). */
export function podeAvancadoUI({ tier, role } = {}) {
  return TIERS_LIBERADOS.has(norm(tier)) || ROLES_LIBERADAS.has(norm(role));
}

/**
 * Estado do acesso avançado para a UI:
 * - "liberado": plano confirmado com acesso;
 * - "bloqueado": sem login ou plano confirmado sem acesso (free/user);
 * - "desconhecido": logado mas plano ainda não confirmado (carregando
 *   ou falha ao consultar) — não prometer nem desabilitar.
 * `plano` = { tier, role } do backend ou null.
 */
export function estadoAvancado({ logged, plano } = {}) {
  if (!logged) return "bloqueado";
  if (!plano) return "desconhecido";
  return podeAvancadoUI(plano) ? "liberado" : "bloqueado";
}

/** Rótulo/descrição honestos de um item avançado conforme o estado. */
export function rotuloAvancado(label, estado, { logged } = {}) {
  if (estado === "liberado") return { tag: "PRO", desc: null, bloqueado: false };
  if (estado === "desconhecido") {
    return { tag: "PRO", desc: "Recurso PRO/dev/admin — o plano free não inclui", bloqueado: false };
  }
  return {
    tag: "PRO · bloqueado",
    desc: logged
      ? "Não incluído no seu plano free — recurso PRO/dev/admin"
      : "Recurso PRO/dev/admin — entre e veja o plano PRO",
    bloqueado: true,
  };
}

/** Teto diário de mensagens (espelho de limiteDiario em _shared/sessao.ts).
 * dev/owner/dono não consomem cota no chat (papel dev pula consumirMensagem):
 * null = sem teto exibível. Desconhecido cai no free (40), igual ao backend. */
export function limiteDiarioUI({ tier, role } = {}) {
  const r = norm(role);
  if (["dev", "owner", "dono"].includes(r)) return null;
  const t = norm(tier);
  if (t === "pro") return 400;
  if (t === "admin" || r === "admin") return 2000;
  return 40;
}

/**
 * Rótulo da cota para o composer. Nunca inventa uso: sem `cota` real do
 * backend (campo cota do evento done/429 do chat) mostra só o teto do
 * plano; com cota, mostra usado/limite medidos pelo servidor.
 */
export function rotuloCota({ logged, plano, cota } = {}) {
  if (!logged) return "Sem login: limite por IP · entre para ter 40 mensagens/dia no plano gratuito";
  const teto = limiteDiarioUI(plano ?? {});
  if (teto === null) return null; // dev: selo próprio já diz sem limites
  const usado = Number(cota?.usado);
  const limite = Number(cota?.limite);
  if (Number.isFinite(usado) && Number.isFinite(limite) && limite > 0) {
    const restam = Math.max(0, limite - usado);
    return `${usado} de ${limite} mensagens hoje · restam ${restam}`;
  }
  if (!plano) return "Plano gratuito: até 40 mensagens/dia";
  return `Até ${teto} mensagens/dia no seu plano`;
}
