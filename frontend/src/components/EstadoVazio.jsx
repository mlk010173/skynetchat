import React from "react";
import "./EstadoVazio.css";

/**
 * EstadoVazio — estado vazio compartilhado (missão §14).
 *
 * Contrato: ícone (opcional), título, descrição objetiva e ação somente
 * quando existe uma ação real. Sem `acao`, nenhum botão é renderizado —
 * nunca um botão decorativo.
 *
 * Props:
 *  - icone: nó React já dimensionado (ex.: <IconSearch width={26} height={26} />)
 *  - titulo: string obrigatória
 *  - descricao: string opcional (orientação contextual)
 *  - acao: { rotulo, onClick } ou { rotulo, href } — opcional
 *  - compacto: versão menor para painéis/sidebar
 */
export default function EstadoVazio({ icone = null, titulo, descricao = null, acao = null, compacto = false }) {
  if (!titulo) return null;
  return (
    <div className={`estado-vazio${compacto ? " estado-vazio-compacto" : ""}`} role="status">
      {icone ? (
        <span className="estado-vazio-icone" aria-hidden="true">
          {icone}
        </span>
      ) : null}
      <p className="estado-vazio-titulo">{titulo}</p>
      {descricao ? <p className="estado-vazio-descricao">{descricao}</p> : null}
      {acao?.rotulo && acao?.onClick ? (
        <button type="button" className="estado-vazio-acao" onClick={acao.onClick}>
          {acao.rotulo}
        </button>
      ) : acao?.rotulo && acao?.href ? (
        <a className="estado-vazio-acao" href={acao.href}>
          {acao.rotulo}
        </a>
      ) : null}
    </div>
  );
}
