// Registro local de erros do navegador (console) para o painel dev mostrar
// o que quebrou nesta sessão, sem enviar nada para fora. Só mensagem curta,
// origem e hora — nunca stack completa nem dado do usuário.
const CHAVE = "skynet-erros-locais";
const MAX = 20;
let memoria = [];
let instalado = false;

const limpar = (v, n = 180) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export function registrarErroLocal(tipo, mensagem, origem = "") {
  const item = { tipo: limpar(tipo, 24) || "erro", mensagem: limpar(mensagem) || "(sem mensagem)", origem: limpar(origem, 120), em: new Date().toISOString() };
  memoria = [item, ...memoria].slice(0, MAX);
  try { sessionStorage.setItem(CHAVE, JSON.stringify(memoria)); } catch { /* sessão sem storage */ }
  return item;
}

export function listarErrosLocais() {
  if (memoria.length) return [...memoria];
  try {
    const salvo = JSON.parse(sessionStorage.getItem(CHAVE) || "[]");
    if (Array.isArray(salvo)) memoria = salvo.filter((e) => e && e.mensagem).slice(0, MAX);
  } catch { memoria = []; }
  return [...memoria];
}

export function limparErrosLocais() {
  memoria = [];
  try { sessionStorage.removeItem(CHAVE); } catch { /* idem */ }
}

/** Liga os ouvintes uma única vez (chamado no main.jsx). */
export function instalarCapturaDeErros(alvo = globalThis) {
  if (instalado || !alvo?.addEventListener) return false;
  instalado = true;
  alvo.addEventListener("error", (e) => {
    // erro de recurso (img/script) não tem message: registra a tag/URL curta
    const recurso = e?.target && e.target !== alvo ? (e.target.src || e.target.href || e.target.tagName) : "";
    registrarErroLocal(recurso ? "recurso" : "erro", e?.message || (recurso ? `não carregou: ${recurso}` : "erro desconhecido"), e?.filename || "");
  }, true);
  alvo.addEventListener("unhandledrejection", (e) => {
    registrarErroLocal("promise", e?.reason?.message || e?.reason || "promise rejeitada sem tratamento");
  });
  return true;
}
