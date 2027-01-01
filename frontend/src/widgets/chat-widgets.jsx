// SKYNET · cartões de widget dentro da conversa (clima/conversor/relógio).
// Dado sempre real: o quadro vem do backend (ferramenta executada) e o
// "atualizar" busca de novo na fonte sem chave. Estados explícitos:
// carregando (aria-busy), erro honesto com "Tentar de novo", sucesso.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Dropdown from "../components/Dropdown.jsx";
import ClimaCard from "../clima.jsx";
import {
  MOEDAS_CONVERSOR, agoraDoServidor, buscarClimaCidade, buscarTaxa,
  converterValor, formatarMoeda, formatarRelogio, normalizarConversor, normalizarRelogio, resumoClimaTexto,
} from "./chat-widgets.js";
import "./widgets-novos.css";

function ErroWidget({ erro, tentando, aoTentar }) {
  return (
    <div className="wx-chat-erro" role="alert">
      <p>{erro}</p>
      <button type="button" className="wx-btn" aria-disabled={tentando || undefined} onClick={() => { if (!tentando) aoTentar(); }}>
        {tentando ? "Tentando de novo…" : "Tentar de novo"}
      </button>
    </div>
  );
}

/** Copia um texto real do cartão (resultado/hora/resumo) com retorno visual. */
export function BotaoCopiar({ texto, rotulo = "Copiar" }) {
  const [copiado, setCopiado] = useState(false);
  const vivoRef = useRef(true);
  useEffect(() => () => { vivoRef.current = false; }, []);
  if (!texto) return null;
  return (
    <button
      type="button"
      className="wx-btn"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(texto);
          if (!vivoRef.current) return;
          setCopiado(true);
          setTimeout(() => { if (vivoRef.current) setCopiado(false); }, 2500);
        } catch { if (vivoRef.current) setCopiado(false); }
      }}
    >
      {copiado ? "Copiado" : rotulo}
    </button>
  );
}

/** Conversor de moeda com taxa real: editar valor/par recalcula na hora;
 *  trocar o par ou "Atualizar taxa" busca a cotação de novo na fonte. */
export function WidgetConversor({ dados }) {
  const inicial = useMemo(() => normalizarConversor(dados), [dados]);
  const [estado, setEstado] = useState(inicial);
  const [valorTexto, setValorTexto] = useState(() => String(inicial?.valor ?? 1));
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState("");
  const vivoRef = useRef(true);
  useEffect(() => () => { vivoRef.current = false; }, []);

  const atualizar = useCallback(async (de, para) => {
    setCarregando(true);
    setErro("");
    try {
      const taxa = await buscarTaxa(de, para);
      if (!vivoRef.current) return;
      setEstado((atual) => {
        const valor = Number(String(valorTexto).replace(",", ".")) || atual?.valor || 1;
        return { ...taxa, valor, resultado: converterValor(valor, taxa.taxa) };
      });
    } catch (e) {
      if (vivoRef.current) setErro(e?.message || "não consegui atualizar a cotação agora.");
    } finally {
      if (vivoRef.current) setCarregando(false);
    }
  }, [valorTexto]);

  if (!inicial) {
    return (
      <div className="wx-chat" role="alert">
        <p className="wx-chat-erro-txt">A cotação não veio com dados válidos do servidor.</p>
      </div>
    );
  }
  const atual = estado ?? inicial;
  const valor = Number(String(valorTexto).replace(",", "."));
  const resultado = Number.isFinite(valor) ? converterValor(valor, atual.taxa) : null;
  const opcoes = [...new Set([atual.de, atual.para, ...MOEDAS_CONVERSOR])];

  return (
    <div className="wx-chat" aria-busy={carregando} aria-label={`Conversor de moeda ${atual.de} para ${atual.para}`}>
      <div className="wx-chat-topo">
        <b>Conversor</b>
        <span>1 {atual.de} = {formatarMoeda(atual.taxa, atual.para)}</span>
      </div>
      <div className="wx-chat-linha">
        <label className="wx-chat-campo">
          <span>Valor</span>
          <input
            inputMode="decimal"
            value={valorTexto}
            onChange={(e) => setValorTexto(e.target.value.replace(/[^0-9.,]/g, ""))}
            aria-label={`Valor em ${atual.de}`}
          />
        </label>
        <label className="wx-chat-campo">
          <span>De</span>
          <Dropdown value={atual.de} disabled={carregando} onChange={(v) => atualizar(v, atual.para)} ariaLabel="Moeda de origem">
            {opcoes.map((c) => <option key={c} value={c}>{c}</option>)}
          </Dropdown>
        </label>
        <button
          type="button" className="wx-chat-inverter" disabled={carregando}
          aria-label="Inverter moedas" title="Inverter"
          onClick={() => atualizar(atual.para, atual.de)}
        >⇄</button>
        <label className="wx-chat-campo">
          <span>Para</span>
          <Dropdown value={atual.para} disabled={carregando} onChange={(v) => atualizar(atual.de, v)} ariaLabel="Moeda de destino">
            {opcoes.map((c) => <option key={c} value={c}>{c}</option>)}
          </Dropdown>
        </label>
      </div>
      <p className="wx-chat-resultado">
        {carregando ? "Consultando a cotação…" : resultado === null ? "Informe um valor válido." : formatarMoeda(resultado, atual.para)}
      </p>
      {erro
        ? <ErroWidget erro={erro} tentando={carregando} aoTentar={() => atualizar(atual.de, atual.para)} />
        : (
          <div className="wx-chat-pe">
            <span>Taxa · {atual.fonte}{atual.atualizado ? ` · ${new Date(atual.atualizado).toLocaleString("pt-BR")}` : " · hora não registrada"}</span>
            <BotaoCopiar
              rotulo="Copiar resultado"
              texto={resultado === null ? null : `${formatarMoeda(valor, atual.de)} = ${formatarMoeda(resultado, atual.para)} (1 ${atual.de} = ${formatarMoeda(atual.taxa, atual.para)}, fonte ${atual.fonte})`}
            />
            <button type="button" className="wx-btn" aria-disabled={carregando || undefined} onClick={() => { if (!carregando) atualizar(atual.de, atual.para); }}>
              {carregando ? "Atualizando…" : "Atualizar taxa"}
            </button>
          </div>
        )}
    </div>
  );
}

/** Relógio ao vivo a partir do instante que o servidor informou. */
export function WidgetRelogio({ dados, aoPedirDeNovo }) {
  const relogio = useMemo(() => normalizarRelogio(dados), [dados]);
  const chegadaRef = useRef(Date.now());
  const [agoraLocal, setAgoraLocal] = useState(Date.now());
  useEffect(() => {
    chegadaRef.current = Date.now();
    setAgoraLocal(Date.now());
    // tique de 1s só com a aba visível; ao voltar, ressincroniza na hora
    const t = setInterval(() => {
      if (document.visibilityState !== "hidden") setAgoraLocal(Date.now());
    }, 1000);
    const aoVoltar = () => { if (document.visibilityState !== "hidden") setAgoraLocal(Date.now()); };
    document.addEventListener("visibilitychange", aoVoltar);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", aoVoltar); };
  }, [relogio?.timestamp]);

  if (!relogio) {
    return (
      <div className="wx-chat" role="alert">
        <p className="wx-chat-erro-txt">O servidor não informou um horário válido.</p>
        {aoPedirDeNovo && (
          <button type="button" className="wx-btn" onClick={() => aoPedirDeNovo("que horas são?")}>Tentar de novo</button>
        )}
      </div>
    );
  }
  const instante = agoraDoServidor(relogio, chegadaRef.current, agoraLocal);
  const { hora, data } = formatarRelogio(instante, relogio.fuso);
  return (
    <div className="wx-chat" aria-label="Relógio ao vivo, horário de Brasília">
      <div className="wx-chat-topo"><b>Relógio</b><span>horário de Brasília</span></div>
      <p className="wx-chat-hora">{hora}</p>
      <p className="wx-chat-data">{data}</p>
      <div className="wx-chat-pe">
        <span>Base do {relogio.fonte}, andando aqui a partir dela</span>
        <BotaoCopiar rotulo="Copiar hora" texto={`${hora} — ${data} (horário de Brasília)`} />
      </div>
    </div>
  );
}

/** Clima na conversa: cartão existente + atualizar real (Open-Meteo) com
 *  carregando/erro/retry sem apagar o dado que já estava na tela. */
export function WidgetClimaChat({ dados }) {
  const [atual, setAtual] = useState(dados);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState("");
  const vivoRef = useRef(true);
  useEffect(() => () => { vivoRef.current = false; }, []);
  useEffect(() => { setAtual(dados); }, [dados]);

  const atualizar = useCallback(async () => {
    const cidade = atual?.cidade || dados?.cidade;
    setCarregando(true);
    setErro("");
    try {
      const novo = await buscarClimaCidade(cidade);
      if (vivoRef.current) setAtual(novo);
    } catch (e) {
      if (vivoRef.current) setErro(e?.message || "não consegui atualizar o clima agora.");
    } finally {
      if (vivoRef.current) setCarregando(false);
    }
  }, [atual?.cidade, dados?.cidade]);

  return (
    <div aria-busy={carregando}>
      <ClimaCard dados={atual} />
      {erro
        ? <ErroWidget erro={erro} tentando={carregando} aoTentar={atualizar} />
        : (
          <div className="wx-chat-pe wx-chat-pe-clima">
            <span>{carregando ? "Atualizando o clima…" : "Open-Meteo · use Atualizar p/ dado novo"}</span>
            <BotaoCopiar rotulo="Copiar resumo" texto={resumoClimaTexto(atual)} />
            <button type="button" className="wx-btn" aria-disabled={carregando || undefined} onClick={() => { if (!carregando) atualizar(); }}>
              {carregando ? "Atualizando…" : "Atualizar clima"}
            </button>
          </div>
        )}
    </div>
  );
}

/** Despacha o quadro estruturado da conversa para o cartão certo. */
export default function WidgetChat({ quadro, aoPedirDeNovo }) {
  if (!quadro) return null;
  if (quadro.tipo === "conversor") return <WidgetConversor dados={quadro.dados} />;
  if (quadro.tipo === "relogio") return <WidgetRelogio dados={quadro.dados} aoPedirDeNovo={aoPedirDeNovo} />;
  if (quadro.tipo === "clima") return <WidgetClimaChat dados={quadro.dados} />;
  return null;
}
