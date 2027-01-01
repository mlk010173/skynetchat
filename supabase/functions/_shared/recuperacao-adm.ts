// recuperacao-adm — regras puras da frente RECUPERAÇÃO+ADM (2026-12-31).
// Sem Deno/banco: as Edge Functions (auth, auth-code) aplicam estas regras
// e a migration 20261231060000 repete as guardas críticas no banco (RPCs
// atômicas), que é quem decide de verdade em corrida/concorrência.
//
// Recuperação: o código enviado por e-mail continua entrando UMA vez; ao
// ser usado num login com sucesso ele morre e um código novo é gerado e
// sincronizado em accounts + auth_codes (rotação pós-uso). Pedir a
// recuperação, sozinho, NÃO invalida o código atual — senão quem soubesse
// o e-mail derrubaria o dono, e e-mail que não chega trancaria a conta.
//
// Troca de e-mail: o e-mail novo fica PENDENTE (só na tabela de
// verificação) até o código de 8 dígitos confirmar. O e-mail atual —
// verificado ou não — não é tocado nem desverificado antes disso.
//
// ADM: tier/role só mudam por admin, com auditoria (quem/quando/de→para)
// gravada na mesma transação; ninguém se auto-rebaixa e o último admin
// nunca é rebaixado.

export const TIERS_ADMIN = ["free", "pro"] as const;
export const ROLES_ADMIN = ["user", "dev", "admin"] as const;

export type ResultadoRegra =
  | { ok: true }
  | { ok: false; status: number; erro: string; codigo: string };

const recusa = (status: number, codigo: string, erro: string): ResultadoRegra =>
  ({ ok: false, status, codigo, erro });

/** Formata 12 dígitos como 0000-0000-0000 (aceita já formatado). */
export function formatarCodigo12(codigo: string): string {
  const d = String(codigo ?? "").replace(/\D/g, "");
  if (d.length !== 12) return String(codigo ?? "");
  return `${d.slice(0, 4)}-${d.slice(4, 8)}-${d.slice(8, 12)}`;
}

/**
 * Há rotação pendente? `code_recovery_pending_at` é marcado quando o
 * e-mail de recuperação é ENVIADO e limpo (claim atômico na RPC) pelo
 * primeiro login que usa o código. Sem expiração de propósito: código
 * que viajou por e-mail não volta a ser código "normal" com o tempo.
 */
export function rotacaoPendente(pendingAt: unknown): boolean {
  if (!pendingAt) return false;
  return Number.isFinite(Date.parse(String(pendingAt)));
}

/**
 * Decide a troca de e-mail de recuperação ANTES de confirmar o novo.
 * Nunca desverifica o atual: ou é no-op (mesmo e-mail já verificado),
 * ou o novo entra como pendente aguardando o código de 8 dígitos.
 */
export function decidirTrocaEmail(input: {
  emailAtual?: string | null;
  emailAtualVerificado?: boolean;
  emailNovo: string;
}): { acao: "ja_verificado" | "pendente"; emailNovo: string } {
  const emailNovo = String(input.emailNovo ?? "").trim().toLowerCase();
  const atual = String(input.emailAtual ?? "").trim().toLowerCase();
  if (atual && atual === emailNovo && input.emailAtualVerificado === true) {
    return { acao: "ja_verificado", emailNovo };
  }
  return { acao: "pendente", emailNovo };
}

/**
 * Valida uma mudança de tier/role pedida no painel ADM.
 * Espelho em TypeScript da RPC admin_aplicar_mudanca: serve para erro
 * amigável antes da chamada; a RPC repete tudo com lock e é a autoridade.
 */
export function validarMudancaAdmin(input: {
  atorId: string;
  atorRole?: string | null;
  alvoId: string;
  alvoRole?: string | null;
  campo: "tier" | "role";
  valor: string;
  totalAdmins?: number;
}): ResultadoRegra {
  if (input.atorRole !== "admin") {
    return recusa(403, "not_admin", "Sem permissão de admin.");
  }
  if (!input.alvoId) {
    return recusa(400, "invalid", "Informe a conta.");
  }
  const valor = String(input.valor ?? "").trim().toLowerCase();
  if (input.campo === "tier" && !(TIERS_ADMIN as readonly string[]).includes(valor)) {
    return recusa(400, "invalid", "Informe conta e plano (free ou pro).");
  }
  if (input.campo === "role" && !(ROLES_ADMIN as readonly string[]).includes(valor)) {
    return recusa(400, "invalid", "Papel inválido.");
  }
  if (input.campo === "role" && valor !== "admin") {
    // Auto-rebaixamento é sempre recusado (regra que já existia): quem
    // quer sair do papel pede a outro admin. Isso também cobre o caso
    // "sou o último admin e me rebaixo".
    if (input.alvoId === input.atorId) {
      return recusa(400, "self_demote", "Você não pode rebaixar a si mesmo.");
    }
    // Rebaixar o ÚLTIMO admin (por outro admin) deixaria o painel sem dono.
    if (
      input.alvoRole === "admin" &&
      typeof input.totalAdmins === "number" &&
      input.totalAdmins <= 1
    ) {
      return recusa(409, "last_admin", "Não é possível rebaixar o último admin.");
    }
  }
  return { ok: true };
}

/**
 * Traduz o status da RPC confirm_recovery_email_verification para
 * HTTP + mensagem específica e honesta. Cada status diz o que
 * aconteceu e o próximo passo — nunca um genérico que faça o usuário
 * redigitar o mesmo código achando que errou a digitação.
 *
 * 'email_in_use' só chega aqui depois que o código conferiu (prova de
 * controle da caixa), então revelar que o e-mail já está verificado em
 * outra conta não vaza nada para quem não provou a caixa.
 */
export function respostaConfirmacaoEmail(
  status: string,
): { http: number; codigo: string; erro?: string } {
  switch (status) {
    case "verified":
      return { http: 200, codigo: "verified" };
    case "expired":
      return {
        http: 410,
        codigo: "expired",
        erro: "Código expirado (vale 15 minutos). Solicite um novo código.",
      };
    case "locked":
      return {
        http: 429,
        codigo: "locked",
        erro: "Limite de 5 tentativas atingido para este código. Solicite um novo código.",
      };
    case "email_in_use":
      return {
        http: 409,
        codigo: "email_in_use",
        erro: "Este e-mail já está verificado em outra conta e não pode ser usado aqui. Use outro e-mail ou entre na conta antiga.",
      };
    case "email_changed":
      return {
        http: 409,
        codigo: "email_changed",
        erro: "O e-mail pendente mudou desde o envio. Solicite um novo código para o e-mail atual.",
      };
    case "not_found":
      return {
        http: 404,
        codigo: "not_found",
        erro: "Nenhuma verificação pendente para esta conta. Solicite um novo código.",
      };
    default:
      // 'invalid' e qualquer status desconhecido da RPC.
      return {
        http: 400,
        codigo: "invalid",
        erro: "Código inválido. Confira os 8 dígitos do e-mail mais recente.",
      };
  }
}

/**
 * Erro da chamada RPC (não é status): 23505 (unique_violation) é a
 * colisão com accounts_recovery_email_unico — índice único sobre
 * lower(recovery_email) que existe em produção sem migration no repo
 * e vale também para e-mail NÃO verificado de outra conta. Com a RPC
 * antiga isso virava 500 genérico e o código correto nunca confirmava;
 * aqui vira a mesma recusa honesta de 'email_in_use', mesmo antes de a
 * migration nova ser aplicada. Qualquer outro erro é falha interna:
 * diz que o código não foi consumido, sem culpar a digitação.
 * Só o código SQLSTATE entra na decisão — mensagem/detalhe do banco
 * podem conter o e-mail e não vão para a resposta nem para o log.
 */
export function respostaErroConfirmacaoEmail(
  error: { code?: string | null } | null | undefined,
): { http: number; codigo: string; erro: string } {
  if (error?.code === "23505") {
    const r = respostaConfirmacaoEmail("email_in_use");
    return { http: r.http, codigo: r.codigo, erro: r.erro! };
  }
  return {
    http: 500,
    codigo: "erro_interno",
    erro: "Falha interna ao confirmar: o código não foi consumido. Tente de novo; se persistir, solicite um novo código.",
  };
}

/** Traduz o status da RPC admin_aplicar_mudanca para HTTP + mensagem. */
export function respostaMudancaAdmin(status: string): { http: number; erro?: string } {
  switch (status) {
    case "ok":
    case "unchanged":
      return { http: 200 };
    case "not_admin":
      return { http: 403, erro: "Sem permissão de admin." };
    case "not_found":
      return { http: 404, erro: "Conta não encontrada." };
    case "self_demote":
      return { http: 400, erro: "Você não pode rebaixar a si mesmo." };
    case "last_admin":
      return { http: 409, erro: "Não é possível rebaixar o último admin." };
    default:
      return { http: 400, erro: "Mudança inválida." };
  }
}
