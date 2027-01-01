// SKYNET · clima na experiência inicial: abrir, minimizar (vira pílula) e remover, com
// restauração. A escolha fica salva no navegador. A posição é "antes/depois" dos atalhos,
// ajustável por botões (teclado e toque) ou arrastando.
import { Component, useCallback, useEffect, useRef, useState } from "react";
import ClimaGoogle, { IconeTempo } from "./ClimaGoogle.jsx";
import { carregarClima, formatarTemperatura, lerPreferenciasClima, tempoDoCodigo } from "./clima-api.js";
import "./widgets-novos.css";
import { gravarLocal } from "../consentimento.js";
import { useColapsavel } from "../colapsavel.js";

/**
 * Normaliza o retorno do useColapsavel (frente dona do hook) sem presumir o
 * formato: aceita [colapsado, alternar|setColapsado] ou
 * { colapsado|fechado|minimizado, alternar|toggle|setColapsado }.
 * `alternar` chama a função com o próximo valor: um toggle sem argumento
 * ignora o valor, um setter usa o valor — os dois contratos funcionam.
 */
function normalizarColapsavel(bruto) {
  const colapsado = Array.isArray(bruto)
    ? Boolean(bruto[0])
    : Boolean(bruto?.colapsado ?? bruto?.fechado ?? bruto?.minimizado ?? false);
  const fn = Array.isArray(bruto)
    ? bruto[1]
    : bruto?.alternar ?? bruto?.toggle ?? bruto?.setColapsado ?? bruto?.setFechado;
  return { colapsado, alternar: () => { if (typeof fn === "function") fn(!colapsado); } };
}

export const CHAVE_CLIMA_HOME = "skynet.widget.clima.home.v1";
const ESTADOS = ["aberto", "minimizado", "removido"];

export function lerEstadoClimaHome() {
  try {
    const bruto = JSON.parse(globalThis.localStorage?.getItem(CHAVE_CLIMA_HOME) || "null");
    return {
      estado: ESTADOS.includes(bruto?.estado) ? bruto.estado : "aberto",
      posicao: bruto?.posicao === "depois" ? "depois" : "antes",
    };
  } catch {
    return { estado: "aberto", posicao: "antes" };
  }
}

export function salvarEstadoClimaHome(patch) {
  const novo = { ...lerEstadoClimaHome(), ...patch };
  gravarLocal(CHAVE_CLIMA_HOME, JSON.stringify(novo));
  globalThis.dispatchEvent?.(new CustomEvent("skynet:clima-home", { detail: novo }));
  return novo;
}

export function restaurarClimaHome() {
  return salvarEstadoClimaHome({ estado: "aberto" });
}

/** Hook: estado compartilhado entre o widget e o botão de restaurar. */
export function useClimaHome() {
  const [s, setS] = useState(lerEstadoClimaHome);
  useEffect(() => {
    const aoMudar = (e) => setS(e.detail ?? lerEstadoClimaHome());
    globalThis.addEventListener("skynet:clima-home", aoMudar);
    return () => globalThis.removeEventListener("skynet:clima-home", aoMudar);
  }, []);
  const mudar = useCallback((patch) => setS(salvarEstadoClimaHome(patch)), []);
  return [s, mudar];
}

/** Pílula minimizada: temperatura real, clique para abrir. */
function Pilula({ onAbrir, onRemover }) {
  const [resumo, setResumo] = useState(null);
  useEffect(() => {
    let vivo = true;
    const p = lerPreferenciasClima();
    carregarClima({ lat: p.lat, lon: p.lon, unidade: p.unidade, local: { nome: p.cidade, lat: p.lat, lon: p.lon } }).then((r) => {
      if (vivo && r.ok) setResumo({ nome: r.local.nome, temp: formatarTemperatura(r.agora.tempC, p.unidade), icone: tempoDoCodigo(r.agora.codigo, r.agora.isDia).icone });
    });
    return () => { vivo = false; };
  }, []);
  return (
    <div className="wx-pilula" role="group" aria-label="Clima minimizado">
      <button type="button" onClick={onAbrir} aria-expanded="false" aria-label="Abrir widget de clima">
        {resumo ? <IconeTempo nome={resumo.icone} tamanho={24} /> : <span aria-hidden="true">☁</span>}
        <b>{resumo ? resumo.temp : "Clima"}</b>
        {resumo ? <span className="wx-pilula-cidade" title={resumo.nome}>{resumo.nome}</span> : null}
      </button>
      <button type="button" className="wx-pilula-x" onClick={onRemover} aria-label="Remover widget de clima">×</button>
    </div>
  );
}

/** Botão discreto para trazer o clima de volta depois de removido. */
export function RestaurarClima() {
  const [s, mudar] = useClimaHome();
  const { colapsado, alternar } = normalizarColapsavel(useColapsavel("clima-home"));
  if (s.estado !== "removido") return null;
  return (
    <button
      type="button"
      className="wx-restaurar"
      onClick={() => { if (colapsado) alternar(); mudar({ estado: "aberto" }); }}
    >
      Restaurar widget de clima
    </button>
  );
}

/** Se o widget quebrar por qualquer motivo, só ele some; a Home continua de pé. */
class FronteiraClima extends Component {
  state = { quebrou: false };
  static getDerivedStateFromError() { return { quebrou: true }; }
  componentDidCatch(erro) { console.error("[clima] widget falhou:", erro); }
  render() {
    if (!this.state.quebrou) return this.props.children;
    return (
      <div className="wx wx-erro" role="alert">
        <b>Clima indisponível agora</b>
        <button type="button" className="wx-btn" onClick={() => this.setState({ quebrou: false })}>Tentar de novo</button>
      </div>
    );
  }
}

export default function ClimaHome() {
  return (
    <FronteiraClima>
      <ClimaHomeInterno />
    </FronteiraClima>
  );
}

function ClimaHomeInterno() {
  const [s, mudar] = useClimaHome();
  const [confirmando, setConfirmando] = useState(false);
  // minimizar/expandir pelo hook compartilhado; o estado salvo (aberto/
  // minimizado/removido) continua existindo p/ remover/restaurar e é
  // sincronizado nos mesmos handlers, p/ as duas fontes não divergirem.
  const { colapsado, alternar } = normalizarColapsavel(useColapsavel("clima-home"));
  const arraste = useRef(null);

  if (s.estado === "removido") return null;

  const minimizado = colapsado || s.estado === "minimizado";
  const minimizar = () => {
    if (!colapsado) alternar();
    mudar({ estado: "minimizado" });
  };
  const abrir = () => {
    if (colapsado) alternar();
    mudar({ estado: "aberto" });
  };

  const iniciarArraste = (e) => {
    if (e.target.closest("button, a, input")) return; // só arrasta pela borda/fundo
    arraste.current = { y: e.clientY };
  };
  const soltarArraste = (e) => {
    if (!arraste.current) return;
    const dy = e.clientY - arraste.current.y;
    arraste.current = null;
    if (Math.abs(dy) > 60) mudar({ posicao: dy > 0 ? "depois" : "antes" });
  };

  return (
    <div
      // wx-home--compacto: gancho p/ o CSS compactar o topo do ClimaGoogle
      // (cidade sem ellipsis, .wx-acoes agrupadas) sem tocar naquele arquivo
      className="wx-home wx-home--compacto"
      data-posicao={s.posicao}
      data-estado={minimizado ? "minimizado" : "aberto"}
      onPointerDown={iniciarArraste}
      onPointerUp={soltarArraste}
      onPointerCancel={() => { arraste.current = null; }}
    >
      {minimizado ? (
        <Pilula onAbrir={abrir} onRemover={() => setConfirmando(true)} />
      ) : (
        <>
          <ClimaGoogle onMinimizar={minimizar} onRemover={() => setConfirmando(true)} />
          {/* um controle só (antes eram Subir+Descer): alterna a posição */}
          <div className="wx-mover" role="group" aria-label="Posição do widget de clima">
            <button
              type="button"
              className="wx-mover-btn"
              aria-label={
                s.posicao === "antes"
                  ? "Widget antes dos atalhos. Mover para depois dos atalhos"
                  : "Widget depois dos atalhos. Mover para antes dos atalhos"
              }
              title={s.posicao === "antes" ? "Mover para depois dos atalhos" : "Mover para antes dos atalhos"}
              onClick={() => mudar({ posicao: s.posicao === "antes" ? "depois" : "antes" })}
            >
              <span aria-hidden="true">{s.posicao === "antes" ? "↓" : "↑"}</span>
              {s.posicao === "antes" ? " depois" : " antes"}
            </button>
          </div>
        </>
      )}
      {confirmando ? (
        <div className="wx-confirma" role="alertdialog" aria-label="Remover widget de clima">
          <p>Remover o clima da tela inicial? Você pode restaurar depois.</p>
          <div className="wx-confirma-acoes">
            <button type="button" onClick={() => { setConfirmando(false); mudar({ estado: "removido" }); }}>Remover</button>
            <button type="button" onClick={() => setConfirmando(false)}>Cancelar</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
