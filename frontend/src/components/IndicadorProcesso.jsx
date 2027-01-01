// SKYNET · indicador de processamento com fases reais do pedido.
// Cada fase corresponde ao que o agente está fazendo naquele momento.
import { useEffect, useState } from "react";

const FASES = {
  pensando: { rotulo: "Agente pensando", dica: "organizando o pedido" },
  pesquisa: { rotulo: "Pesquisando na internet", dica: "abrindo fontes e comparando" },
  imagem: { rotulo: "Analisando imagem", dica: "lendo o que está no print" },
  documento: { rotulo: "Lendo documento", dica: "extraindo o texto do arquivo" },
  gerando: { rotulo: "Gerando resposta", dica: "escrevendo e conferindo" },
  enviando: { rotulo: "Processando solicitação", dica: "enviando para o motor" },
};

export default function IndicadorProcesso({ fase = "pensando", segundos }) {
  const [atual, setAtual] = useState(fase);
  useEffect(() => { setAtual(fase); }, [fase]);
  // Relógio próprio quando o pai não passa segundos: o tick de 1s fica
  // neste componente, sem re-renderizar a Home/thread (agente 01 P1-1).
  const [segundosProprios, setSegundosProprios] = useState(0);
  useEffect(() => {
    if (segundos != null) return undefined;
    const t = setInterval(() => setSegundosProprios((v) => v + 1), 1000);
    return () => clearInterval(t);
  }, [segundos]);
  const segundosExibidos = segundos ?? segundosProprios;
  const info = FASES[atual] || FASES.pensando;
  return (
    <div className={`indicador-processo fase-${atual}`} role="status" aria-live="polite">
      <span className="ip-orb" aria-hidden="true"><i /><i /><i /></span>
      <span className="ip-texto">
        <b>{info.rotulo}…</b>
        <small>{info.dica}{segundosExibidos > 2 ? ` · ${segundosExibidos}s` : ""}</small>
      </span>
      <span className="ip-barra" aria-hidden="true"><i /></span>
    </div>
  );
}
