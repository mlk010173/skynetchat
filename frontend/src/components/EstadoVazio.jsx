import React from "react";
import "./EstadoVazio.css";

/**
 * EstadoVazio — estado vazio compartilhado (missão §14).
 *
 * Contrato: ícone (opcional), título, descrição objetiva e ação somente
 * quando existe uma ação real. Sem ação válida, nenhum botão/link é
 * renderizado — nunca um botão decorativo.
 *
 * Props (API inalterada):
 *  - icone: nó React já dimensionado (ex.: <IconSearch width={26} height={26} />)
 *  - titulo: string obrigatória (só espaços = não renderiza nada)
 *  - descricao: string opcional (orientação contextual)
 *  - acao: { rotulo, onClick } ou { rotulo, href } — opcional; só renderiza
 *    com rótulo não-vazio e `onClick` função ou `href` não-vazio
 *    (`onClick` tem precedência se os dois vierem)
 *  - compacto: versão menor para painéis/sidebar
 */
export default function EstadoVazio({ icone = null, titulo, descricao = null, acao = null, compacto = false }) {
  const tituloLimpo = typeof titulo === "string" ? titulo.trim() : titulo;
  if (!tituloLimpo) return null;

  const descricaoLimpa = typeof descricao === "string" ? descricao.trim() : descricao;
  const rotulo = typeof acao?.rotulo === "string" ? acao.rotulo.trim() : null;
  const onClick = rotulo && typeof acao.onClick === "function" ? acao.onClick : null;
  const href = rotulo && !onClick && typeof acao.href === "string" ? acao.href.trim() : null;

  return (
    <div className={`estado-vazio${compacto ? " estado-vazio-compacto" : ""}`} role="status">
      {icone ? (
        <span className="estado-vazio-icone" aria-hidden="true">
          {icone}
        </span>
      ) : null}
      <p className="estado-vazio-titulo">{tituloLimpo}</p>
      {descricaoLimpa ? <p className="estado-vazio-descricao">{descricaoLimpa}</p> : null}
      {onClick ? (
        <button type="button" className="estado-vazio-acao" onClick={onClick}>
          {rotulo}
        </button>
      ) : href ? (
        <a className="estado-vazio-acao" href={href}>
          {rotulo}
        </a>
      ) : null}
    </div>
  );
}
