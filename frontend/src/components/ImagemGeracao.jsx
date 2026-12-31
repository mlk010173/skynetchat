// Bolha da geração de imagem: skeleton com a fase real e o tempo
// decorrido (sem % inventado), cancelamento na própria bolha e, no
// erro/cancelamento, retry com o mesmo prompt — sem redigitar.
// O cancelamento aborta o fetch em curso (Home.jsx); o texto não promete
// que o provedor parou do lado dele, só que nada mais será exibido aqui.
import { useEffect, useState } from "react";
import { podeRetentarImagem, rotuloDecorrido, rotuloFaseImagem } from "../imagem-estado.js";

export default function ImagemGeracao({ message, aoCancelar, aoRetentar }) {
  const estado = message?.imagemEstado;
  const gerando = estado === "gerando";
  const [agora, setAgora] = useState(() => Date.now());

  // relógio real do decorrido: só enquanto gera, 1x/s
  useEffect(() => {
    if (!gerando) return undefined;
    setAgora(Date.now());
    const t = setInterval(() => setAgora(Date.now()), 1000);
    return () => clearInterval(t);
  }, [gerando, message?.imagemInicio]);

  if (!estado || estado === "pronta") return null;

  if (gerando) {
    const decorrido = rotuloDecorrido(message.imagemInicio, agora);
    return (
      <div className="img-geracao" data-estado="gerando">
        <div
          className="img-skeleton"
          role="status"
          aria-label={`Gerando imagem: ${message.imagemPrompt || ""}`}
        >
          <span className="img-skeleton-brilho" aria-hidden="true" />
          <span className="img-skeleton-icone" aria-hidden="true">▣</span>
        </div>
        <p className="img-geracao-fase" aria-live="polite">
          {rotuloFaseImagem(message.imagemFase)}
          {decorrido ? <span className="img-geracao-tempo"> {decorrido}</span> : null}
        </p>
        {message.imagemPrompt ? (
          <p className="img-geracao-prompt">“{message.imagemPrompt}”</p>
        ) : null}
        <button type="button" className="img-geracao-cancelar" onClick={aoCancelar}>
          Cancelar geração
        </button>
      </div>
    );
  }

  const cancelada = estado === "cancelada";
  const bloqueada = message.imagemCodigo === "permissao_bloqueada";
  return (
    <div className="img-geracao" data-estado={estado}>
      <p className="img-geracao-erro" role="alert">
        {cancelada
          ? "Geração cancelada nesta tela. Se o provedor concluir em segundo plano, o resultado não entra aqui."
          : (message.imagemErro || "Falha ao gerar imagem.")}
      </p>
      <div className="img-geracao-acoes">
        {podeRetentarImagem(message) && (
          <button type="button" className="img-geracao-retry" onClick={aoRetentar}>
            {cancelada ? "Gerar de novo" : "Tentar de novo"}
          </button>
        )}
        {bloqueada && (
          <a className="img-geracao-link" href="#/permissoes">Abrir Permissões</a>
        )}
      </div>
    </div>
  );
}
