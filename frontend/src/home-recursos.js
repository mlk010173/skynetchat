// Recursos da Home com ciclo de vida próprio (auditoria 30, agente 01):
// chave estável de mensagem, revogação de object URLs e encerramento de
// stream/mídia/microfone na desmontagem. Puro/testável: quem chama passa
// os refs; nada aqui conhece React.

/**
 * Identidade estável da mensagem para key/estado por mensagem.
 * mid (local) e id (servidor) vencem; taskId do replay é reserva;
 * sem nenhum, cai para posição (último recurso, declarado no prefixo).
 */
export function chaveMensagem(message, index) {
  const id = message?.mid ?? message?.id ?? message?.atividadeEventos?.taskId;
  if (id != null && id !== "") return String(id);
  const quando = message?.started ?? message?.ts;
  if (quando != null) return `${message?.role ?? "msg"}-${quando}`;
  return `pos-${index}`;
}

/** Revoga só blob: (data:/https: não são object URLs). Devolve se revogou. */
export function revogarUrlObjeto(url, revogar) {
  if (typeof url !== "string" || !url.startsWith("blob:")) return false;
  const fn = revogar ?? (typeof URL !== "undefined" ? URL.revokeObjectURL?.bind(URL) : null);
  if (!fn) return false;
  try { fn(url); return true; } catch { return false; }
}

/** Todas as object URLs vivas da Home: áudio gravado + anexos (composer e bolhas). */
export function urlsObjetoDaHome({ audioUrl, prints, messages } = {}) {
  const urls = new Set();
  const juntar = (u) => { if (typeof u === "string" && u.startsWith("blob:")) urls.add(u); };
  juntar(audioUrl);
  for (const p of prints ?? []) juntar(p?.url);
  for (const m of messages ?? []) for (const a of m?.anexos ?? []) juntar(a?.url);
  return [...urls];
}

/**
 * Desmontagem da Home: nada sobrevive à troca de rota.
 * Aborta stream do chat e mídia, cancela a pesquisa em segundo plano,
 * para o microfone (tracks) e o timer, revoga as object URLs.
 * Cada passo é isolado: um recurso que lança não impede os outros.
 */
export function encerrarRecursosHome(refs = {}, { revogar, limparIntervalo } = {}) {
  const tentar = (fn) => { try { fn?.(); } catch { /* recurso já encerrado */ } };
  if (refs.pesquisaTokenRef?.current) refs.pesquisaTokenRef.current.cancelada = true;
  tentar(() => refs.abortRef?.current?.abort());
  tentar(() => refs.midiaAbortRef?.current?.abort());
  tentar(() => refs.gravadorRef?.current?.cancelar());
  if (refs.gravadorRef) refs.gravadorRef.current = null;
  const limpar = limparIntervalo ?? ((id) => clearInterval(id));
  if (refs.micTimer?.current != null) tentar(() => limpar(refs.micTimer.current));
  if (refs.micTimer) refs.micTimer.current = null;
  for (const url of urlsObjetoDaHome(refs.estadoAtual ?? {})) revogarUrlObjeto(url, revogar);
}
