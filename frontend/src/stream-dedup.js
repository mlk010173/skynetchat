// SKYNET · deduplicação dos quadros do stream do chat.
//
// O backend entrega o MESMO token duas vezes, em dois protocolos no mesmo
// stream: o evento canônico da Responses API
// (`data: {"type":"response.output_text.delta","delta":"…"}`) e o quadro
// do AI SDK (`0:"…"`, ou `data: {"delta":"…"}` no legado). Sem filtro, a
// interface concatenava os dois e a resposta saía duplicada token a token.
// O mesmo vale para o fim (`response.completed` + `d:{…}`) e para o erro
// (`data: {"type":"error"}` + `3:"…"`): onDone/onError disparavam 2x.
//
// Filtro puro e com estado mínimo: o delta canônico é entregue e fica
// "pendente"; o quadro simples imediatamente seguinte com o mesmo texto é
// a cópia e é descartado. Qualquer outro quadro limpa o pendente, então
// token repetido de verdade ("a" + "a") e stream só-canônico ou
// só-simples continuam entregando tudo. Fim e erro só entregam uma vez.

export function criarFiltroDuplicadosStream() {
  let pendente = null; // texto do último delta canônico aguardando a cópia
  let terminou = false;
  let errou = false;
  return {
    /** Delta canônico (response.output_text.delta): entrega sempre. */
    deltaCanonico(texto) {
      pendente = String(texto ?? "");
      return true;
    },
    /** Delta simples (0:… / data:{delta}): descarta a cópia do canônico. */
    deltaSimples(texto) {
      const t = String(texto ?? "");
      const copia = pendente !== null && t === pendente;
      pendente = null;
      return !copia;
    },
    /** Qualquer outro quadro: a cópia, se existia, já passou. */
    outroQuadro() {
      pendente = null;
    },
    /** Fim do stream: só a primeira entrega vale. */
    done() {
      pendente = null;
      if (terminou) return false;
      terminou = true;
      return true;
    },
    /** Erro do stream: só a primeira entrega vale. */
    erro() {
      pendente = null;
      if (errou) return false;
      errou = true;
      return true;
    },
  };
}
