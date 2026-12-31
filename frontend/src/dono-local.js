// Dono dos dados locais (memória, arquivo, prompts, artefatos).
// Sem namespace por usuário, a próxima conta no mesmo navegador herdava
// memória/dossiês da anterior e eles iam para o prompt. Aqui a chave de
// cada dado local carrega o id do dono; legado sem dono é apagado (nunca
// migrado para quem logar primeiro) e o logout apaga as chaves do dono.

let donoExplicito; // undefined = ainda não informado pelo AuthProvider

/** AuthProvider informa quem está logado (null = visitante). */
export function definirDonoLocal(id) {
  donoExplicito = id ? String(id) : null;
}

function idDoJwt(token) {
  try {
    const parte = String(token || "").split(".")[1];
    if (!parte) return null;
    const json = atob(parte.replace(/-/g, "+").replace(/_/g, "/"));
    const sub = JSON.parse(json)?.sub;
    return sub ? String(sub) : null;
  } catch {
    return null;
  }
}

/** Id do usuário da sessão guardada, sem expor token nenhum. */
export function donoDaSessaoGuardada(storage = globalThis.localStorage) {
  try {
    const bruto = storage?.getItem("skynet-session");
    if (!bruto) return null;
    const dados = JSON.parse(bruto);
    const sessao = dados?.currentSession ?? dados?.session ?? dados;
    return sessao?.user?.id ? String(sessao.user.id) : idDoJwt(sessao?.access_token);
  } catch {
    return null;
  }
}

/** Dono atual: o informado pelo auth, ou o da sessão guardada, ou "anon". */
export function donoLocalAtual() {
  if (donoExplicito !== undefined) return donoExplicito || "anon";
  return donoDaSessaoGuardada() || "anon";
}

/** Chave namespaced: "<base>:<dono>". */
export function chavePorUsuario(base, dono = donoLocalAtual()) {
  return `${base}:${dono || "anon"}`;
}

/**
 * Apaga a chave legada (sem dono) e, se `dono` for informado, a chave
 * daquele dono. Chamado no logout/troca de conta.
 */
export function apagarChaveDoUsuario(base, dono, storage = globalThis.localStorage) {
  try {
    storage?.removeItem(base); // legado sem dono: não pode vazar p/ ninguém
    if (dono) storage?.removeItem(chavePorUsuario(base, dono));
  } catch {
    /* modo privado */
  }
}
