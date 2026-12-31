// plano — espelho Node de supabase/functions/_shared/plano.ts (RBAC/cota).
// O servidor do Render só aceita o AGENT_TOKEN (chamador interno); quem sabe
// o plano do usuário é a Edge Function, que repassa x-skynet-tier/role.
// Defesa em profundidade: se esses headers vêm e dizem free/user, o servidor
// recusa Computador/terminal mesmo com token válido. Sem os headers, é
// chamada interna pura (ex.: diagnóstico do dono) e o portão foi a edge.
const TIERS_LIBERADOS = new Set(["pro", "admin"]);
const ROLES_LIBERADAS = new Set(["dev", "admin", "owner", "dono"]);
const norm = (v) => String(v ?? "").trim().toLowerCase();

export function podeAvancado({ tier, role } = {}) {
  return TIERS_LIBERADOS.has(norm(tier)) || ROLES_LIBERADAS.has(norm(role));
}

/** { presente, pode, tier, role } a partir dos headers x-skynet-*. */
export function planoDosHeaders(headers = {}) {
  const tier = headers["x-skynet-tier"];
  const role = headers["x-skynet-role"];
  const presente = tier !== undefined || role !== undefined;
  return { presente, pode: !presente || podeAvancado({ tier, role }), tier: norm(tier) || "free", role: norm(role) || "user" };
}

export function negacaoAvancado(recurso, tier) {
  const rotulo = recurso === "computador" ? "Computador" : "Codex (terminal e sandbox)";
  const motivo = `${rotulo} não está incluído no plano ${norm(tier) || "free"}: a cota do plano free para este recurso é 0. Disponível para contas PRO, dev e admin.`;
  return {
    ok: false, codigo: "plano_sem_acesso", recurso,
    plano_atual: norm(tier) || "free", plano_necessario: "pro", cota_diaria: 0,
    motivo, erro: motivo, error: motivo,
  };
}

/** Recurso avançado de uma ferramenta do servidor, ou null. */
export function recursoDaFerramenta(nome) {
  const n = norm(nome);
  if (n === "computer" || n === "computador") return "computador";
  if (n === "terminal" || n === "sandbox" || n === "codex") return "codex";
  return null;
}
