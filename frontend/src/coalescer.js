// SKYNET · coalescedor de deltas do stream.
//
// Cada token chamava setMessages e re-renderizava a conversa inteira
// (30 mensagens = ~12ms de render por token no benchmark local). Com o
// coalescedor, os deltas acumulam e a tela atualiza no máximo a cada
// `intervaloMs` (padrão 50ms = 20fps de texto, imperceptível na leitura),
// e o flush final entrega tudo que faltava antes do onDone/onError.
// Nenhum texto é perdido: entregar() devolve o acumulado na ordem.

export function criarCoalescedor({ intervaloMs = 50, aoEntregar, agendar, cancelar } = {}) {
  const agenda = agendar ?? ((fn, ms) => setTimeout(fn, ms));
  const cancela = cancelar ?? ((id) => clearTimeout(id));
  let buffer = "";
  let timer = null;
  let entregas = 0;

  const entregar = () => {
    if (timer !== null) { cancela(timer); timer = null; }
    if (!buffer) return "";
    const texto = buffer;
    buffer = "";
    entregas += 1;
    aoEntregar?.(texto);
    return texto;
  };

  return {
    /** Acumula um delta; agenda a entrega se ainda não houver uma marcada. */
    empurrar(delta) {
      if (!delta) return;
      buffer += delta;
      if (timer === null) timer = agenda(entregar, intervaloMs);
    },
    /** Entrega já o que estiver acumulado (fim/erro/cancelamento do stream). */
    flush: entregar,
    /** Descarta sem entregar (troca de conversa no meio do stream). */
    descartar() {
      if (timer !== null) { cancela(timer); timer = null; }
      buffer = "";
    },
    get pendente() { return buffer; },
    get entregas() { return entregas; },
  };
}
