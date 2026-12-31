// excluir-conta — regras puras da exclusão da própria conta.
// Sem imports de Deno/Supabase de propósito: tests/conta-excluir.test.mts
// importa este arquivo direto no Node.
//
// Contrato: o corpo só pode trazer { confirmacao: "EXCLUIR" }. Qualquer id
// no corpo é recusado (quem manda é a sessão, nunca o cliente) — assim um
// usuário logado não apaga a conta de outro trocando um campo.

export const CONFIRMACAO_EXCLUIR = "EXCLUIR";

const CAMPOS_DE_ID = [
  "id", "account_id", "accountId", "user_id", "userId", "auth_user_id",
  "authUserId", "dono", "conta", "conta_id", "contaId", "email",
] as const;

export type PedidoExclusao =
  | { ok: true }
  | { ok: false; status: number; erro: string };

export function validarPedidoExclusao(corpo: unknown): PedidoExclusao {
  if (!corpo || typeof corpo !== "object" || Array.isArray(corpo)) {
    return { ok: false, status: 400, erro: "Corpo inválido." };
  }
  const obj = corpo as Record<string, unknown>;
  for (const campo of CAMPOS_DE_ID) {
    if (campo in obj) {
      return {
        ok: false,
        status: 400,
        erro: "Não informe id: a conta excluída é a da sua sessão.",
      };
    }
  }
  const confirmacao = typeof obj.confirmacao === "string" ? obj.confirmacao.trim() : "";
  if (confirmacao !== CONFIRMACAO_EXCLUIR) {
    return {
      ok: false,
      status: 400,
      erro: `Digite ${CONFIRMACAO_EXCLUIR} para confirmar a exclusão.`,
    };
  }
  return { ok: true };
}

/** Chamada interna (service role / x-conta-id) nunca exclui conta. */
export function ehChamadaInterna(opts: {
  authorization: string | null;
  apikey: string | null;
  xContaId: string | null;
  chaveServico: string;
}): boolean {
  if ((opts.xContaId ?? "").trim()) return true;
  const chave = (opts.chaveServico ?? "").trim();
  if (chave.length <= 20) return false;
  if ((opts.authorization ?? "").trim() === `Bearer ${chave}`) return true;
  if ((opts.apikey ?? "").trim() === chave) return true;
  return false;
}

/** Admin (role/tier ou e-mail verificado em ADMIN_EMAILS) não se autoexclui. */
export function ehContaAdmin(opts: {
  role: string | null | undefined;
  tier: string | null | undefined;
  emailVerificado: string | null | undefined;
  emailsAdmin: string[];
}): boolean {
  if (opts.role === "admin" || opts.tier === "admin") return true;
  const email = (opts.emailVerificado ?? "").trim().toLowerCase();
  if (!email) return false;
  return opts.emailsAdmin.some((e) => e.trim().toLowerCase() === email);
}
