import { useEffect, useId, useRef, useState } from "react";
import "./Dropdown.css";

/**
 * Dropdown personalizado único do SKYNETchat (substitui <select> nativo,
 * que no app mobile abre a lista feia do sistema e quebra a identidade).
 * API espelha o select: value + onChange(valor) + opcoes [{value,label,desc?}]
 * ou children <option>. Acessível: listbox, setas, Enter/Esc, clique fora.
 */
export default function Dropdown({
  value: valorControlado, defaultValue, onChange, opcoes, children, ariaLabel, label, disabled = false,
  className = "", placeholder = "Selecionar", name,
}) {
  const [aberto, setAberto] = useState(false);
  const [valorInterno, setValorInterno] = useState(defaultValue);
  const value = valorControlado !== undefined ? valorControlado : valorInterno;
  const [foco, setFoco] = useState(0);
  const raiz = useRef(null);
  const id = useId().replace(/[:]/g, "");
  const achatar = (n) => (Array.isArray(n) ? n.flatMap(achatar) : [n]);
  const lista = opcoes ?? achatar(children)
    .filter(Boolean)
    .map((o) => ({ value: o.props.value, label: o.props.children, disabled: o.props.disabled }));
  const atual = lista.find((o) => String(o.value) === String(value));

  useEffect(() => {
    if (!aberto) return undefined;
    const fora = (e) => { if (!raiz.current?.contains(e.target)) setAberto(false); };
    document.addEventListener("pointerdown", fora);
    return () => document.removeEventListener("pointerdown", fora);
  }, [aberto]);

  const escolher = (o) => {
    if (o.disabled) return;
    setValorInterno(o.value);
    onChange?.(o.value);
    setAberto(false);
    raiz.current?.querySelector(".dd-botao")?.focus();
  };

  const tecla = (e) => {
    if (disabled) return;
    if (!aberto && ["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
      e.preventDefault();
      setFoco(Math.max(0, lista.findIndex((o) => String(o.value) === String(value))));
      setAberto(true);
      return;
    }
    if (!aberto) return;
    if (e.key === "Escape") { e.preventDefault(); setAberto(false); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setFoco((f) => Math.min(lista.length - 1, f + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setFoco((f) => Math.max(0, f - 1)); }
    else if (e.key === "Home") { e.preventDefault(); setFoco(0); }
    else if (e.key === "End") { e.preventDefault(); setFoco(lista.length - 1); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (lista[foco]) escolher(lista[foco]); }
    else if (e.key === "Tab") setAberto(false);
  };

  return (
    <span className={`dd ${className}`} ref={raiz}>
      {name ? <input type="hidden" name={name} value={value ?? ""} /> : null}
      <button
        type="button"
        className="dd-botao"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={aberto}
        aria-label={ariaLabel || label}
        aria-controls={`dd-${id}`}
        onClick={() => { setFoco(Math.max(0, lista.findIndex((o) => String(o.value) === String(value)))); setAberto((v) => !v); }}
        onKeyDown={tecla}
      >
        <span className="dd-valor">{atual ? atual.label : placeholder}</span>
        <span className="dd-seta" aria-hidden="true">▾</span>
      </button>
      {aberto && (
        <span className="dd-lista" role="listbox" id={`dd-${id}`} aria-label={ariaLabel || label}>
          {lista.map((o, i) => (
            <button
              key={String(o.value)}
              type="button"
              role="option"
              aria-selected={String(o.value) === String(value)}
              disabled={o.disabled}
              className={`dd-opcao${String(o.value) === String(value) ? " on" : ""}${i === foco ? " foco" : ""}`}
              onMouseEnter={() => setFoco(i)}
              onClick={() => escolher(o)}
            >
              <span className="dd-opcao-txt">
                <span>{o.label}</span>
                {o.desc ? <small>{o.desc}</small> : null}
              </span>
              {String(o.value) === String(value) ? <span className="dd-check" aria-hidden="true">✓</span> : null}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

/** Seção recolhível personalizada (dropdown de seção/janela): título + chevron. */
export function SecaoDropdown({ titulo, abertoInicial = false, children, className = "", contador }) {
  const [aberto, setAberto] = useState(abertoInicial);
  return (
    <section className={`secao-dd ${className}`}>
      <button type="button" className="secao-dd-topo" aria-expanded={aberto} onClick={() => setAberto((v) => !v)}>
        <span>{titulo}</span>
        {contador != null ? <span className="secao-dd-cont">{contador}</span> : null}
        <span className={`secao-dd-seta${aberto ? " aberto" : ""}`} aria-hidden="true">▾</span>
      </button>
      {aberto ? <div className="secao-dd-corpo">{children}</div> : null}
    </section>
  );
}
