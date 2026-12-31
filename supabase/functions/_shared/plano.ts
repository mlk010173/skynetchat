// plano — RBAC/cota dos recursos avançados (Computador e Codex), núcleo puro.
//
// Decisão do dono (2026-12-31): conta free NÃO tem Computador nem Codex
// (terminal do agente + sandbox). Não é "cota baixa": a cota do free é 0 e o
// backend recusa com 403 honesto antes de executar qualquer coisa. Liberado:
// tier pro/admin OU role dev/admin/owner/dono (e admin por e-mail verificado,
// via ehAdmin em identidade.ts). Qualquer outro valor — free, user, tier
// desconhecido, ausente — é fechado (fail-closed), nunca liberado por omissão.
//
// Codex aqui = terminal (agent/agent-exec/chat /terminal) + sandbox
// (/codex no frontend, chat /sandbox). Devtool (json/base64/hash/…) é
// utilitário puro sem execução no servidor e NÃO entra neste fechamento.

export type RecursoAvancado = "computador" | "codex";

const TIERS_LIBERADOS = new Set(["pro", "admin"]);
const ROLES_LIBERADAS = new Set(["dev", "admin", "owner", "dono"]);

const norm = (v: unknown): string => String(v ?? "").trim().toLowerCase();

/** true só para PRO/admin (tier) ou dev/admin/owner/dono (role). */
export function podeAvancado(p: {
  tier?: string | null;
  role?: string | null;
  admin?: boolean;
}): boolean {
  if (p?.admin === true) return true;
  return TIERS_LIBERADOS.has(norm(p?.tier)) || ROLES_LIBERADAS.has(norm(p?.role));
}

/**
 * Cota diária honesta do recurso: free = 0 (fechado). Quem é liberado não tem
 * cota diária própria aqui (null) — valem os limites de taxa já existentes
 * (ex.: computer 90 ações/min). Não inventar número que o backend não conta.
 */
export function cotaDiariaAvancado(p: { tier?: string | null; role?: string | null; admin?: boolean }): number | null {
  return podeAvancado(p) ? null : 0;
}

const ROTULO: Record<RecursoAvancado, string> = {
  computador: "Computador",
  codex: "Codex (terminal e sandbox)",
};

/** Corpo padrão da recusa 403: motivo, plano atual e o que libera. */
export function negacaoAvancado(recurso: RecursoAvancado, tier?: string | null) {
  const planoAtual = norm(tier) || "free";
  const motivo =
    `${ROTULO[recurso]} não está incluído no plano ${planoAtual}: ` +
    `a cota do plano free para este recurso é 0. ` +
    `Disponível para contas PRO, dev e admin.`;
  return {
    ok: false as const,
    codigo: "plano_sem_acesso",
    recurso,
    plano_atual: planoAtual,
    plano_necessario: "pro",
    cota_diaria: 0,
    motivo,
    erro: motivo,
    error: motivo,
  };
}

/** Ferramenta do chat/servidor que executa Computador/Codex (ou infra/deploy). */
const FERRAMENTAS_AVANCADAS = new Map<string, RecursoAvancado>([
  ["computer", "computador"],
  ["computador", "computador"],
  ["terminal", "codex"],
  ["sandbox", "codex"],
  ["codex", "codex"],
  ["agent-exec", "codex"],
]);

export function recursoDaFerramenta(nome: string): RecursoAvancado | null {
  return FERRAMENTAS_AVANCADAS.get(norm(nome)) ?? null;
}

/**
 * Plano EFETIVO para repassar ao servidor do Render (x-skynet-tier/role).
 * Admin por e-mail verificado (ADMIN_EMAILS) tem tier/role "free/user" na
 * conta, mas acessoAvancado libera na edge; sem isto o servidor recusava
 * terminal/computer do ADM com 403 (a edge liberava, o Render barrava).
 */
export function planoEfetivo(p: {
  tier?: string | null;
  role?: string | null;
  admin?: boolean;
}): { tier: string; role: string } {
  if (p?.admin === true) return { tier: "admin", role: "admin" };
  return { tier: norm(p?.tier) || "free", role: norm(p?.role) || "user" };
}

const FORCA_ROLE: Record<string, number> = {
  user: 0, dev: 1, dono: 2, owner: 2, admin: 3,
};

/**
 * Role efetiva entre a da conta (accounts.role) e a do app_metadata do JWT
 * (só o servidor grava app_metadata; user_metadata NUNCA entra aqui).
 * Vale a mais forte das duas — antes o chat honrava app_metadata=dev mas
 * computer/sandbox/agent ignoravam, e o mesmo dev era liberado num
 * caminho e recusado no outro.
 */
export function roleEfetiva(
  roleConta?: string | null,
  roleAppMetadata?: string | null,
): string {
  const a = norm(roleConta) || "user";
  const b = norm(roleAppMetadata);
  if (!(b in FORCA_ROLE)) return a;
  return (FORCA_ROLE[b] ?? 0) > (FORCA_ROLE[a] ?? 0) ? b : a;
}

export type ModoConta = "novato" | "cliente" | "pro" | "adm";

/**
 * Modo efetivo da conta para a matriz de permissões. Tem que concordar com
 * podeAvancado: role dev/owner/dono/admin é ADM mesmo com tier free
 * (antes caía em "cliente" e a página dizia avançadas fechadas para quem
 * o backend libera).
 */
export function modoDaConta(opts: {
  logado: boolean;
  papel?: string;
  tier?: string;
  role?: string;
}): ModoConta {
  if (!opts.logado) return "novato";
  const tier = norm(opts.tier);
  const role = norm(opts.role);
  if (opts.papel === "dev" || tier === "admin" || ROLES_LIBERADAS.has(role)) return "adm";
  if (tier === "pro") return "pro";
  return "cliente";
}
