// admin-acoes — regras puras do painel /admin (tier/role).
// O servidor (RPC admin_aplicar_mudanca) repete todas as recusas e grava
// a auditoria; aqui é só para a interface não oferecer/confimar uma
// mudança que o servidor vai recusar, e para montar a confirmação.

export const TIERS = ["free", "pro"];
export const ROLES = ["user", "dev", "admin"];

export function rotuloCampo(campo) {
  return campo === "tier" ? "plano" : "papel";
}

export function rotuloConta(conta) {
  if (!conta) return "conta";
  return conta.nickname || conta.recoveryEmail || `conta ${String(conta.id ?? "").slice(0, 8)}`;
}

/**
 * Pode pedir esta mudança? Espelho das guardas do backend:
 * só admin, valor válido, sem auto-rebaixamento, sem rebaixar o
 * último admin (contado na lista carregada; o servidor recounta).
 */
export function validarMudancaAdminUI({ euId, contas, alvo, campo, para }) {
  if (!alvo || !campo || !para) return { ok: false, erro: "Mudança incompleta." };
  const validos = campo === "tier" ? TIERS : ROLES;
  if (!validos.includes(para)) return { ok: false, erro: "Valor inválido." };
  const de = campo === "tier" ? alvo.tier : (alvo.role ?? "user");
  if (de === para) return { ok: false, erro: "Nada muda: já está assim." };
  if (campo === "role" && para !== "admin") {
    if (alvo.id === euId) return { ok: false, erro: "Você não pode rebaixar a si mesmo." };
    const admins = (contas ?? []).filter((c) => (c.role ?? "user") === "admin").length;
    if ((alvo.role ?? "user") === "admin" && admins <= 1) {
      return { ok: false, erro: "Não é possível rebaixar o último admin." };
    }
  }
  return { ok: true, de, para };
}

/** Texto da confirmação antes de aplicar (de → para, quem é afetado). */
export function mensagemConfirmacao({ alvo, campo, de, para }) {
  const base = `Mudar o ${rotuloCampo(campo)} de ${rotuloConta(alvo)} de "${de}" para "${para}"?`;
  if (campo === "role" && para === "admin") {
    return `${base} Admin enxerga todas as contas e pode mudar plano/papel de qualquer pessoa. A mudança fica registrada na auditoria.`;
  }
  if (campo === "role" && de === "admin") {
    return `${base} A conta perde o acesso ao painel ADM na hora. A mudança fica registrada na auditoria.`;
  }
  return `${base} A mudança fica registrada na auditoria (quem, quando, de → para).`;
}

/** Aplica o resultado confirmado na lista local (sem recarregar tudo). */
export function aplicarMudancaNaLista(contas, { id, campo, para }) {
  return (contas ?? []).map((c) => (c.id === id ? { ...c, [campo]: para } : c));
}
