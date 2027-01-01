import { useId, useMemo, useState } from "react";
import { useColapsavel } from "./colapsavel.js";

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

/**
 * Alertas reais que podem vir no payload (INMET via clima-api: dados.avisos.itens;
 * formato simples: dados.alertas[]). Só normaliza o que veio — nada é inventado,
 * e sem alerta no payload a seção nem aparece.
 */
function normalizarAlertas(dados) {
  const lista = Array.isArray(dados?.alertas)
    ? dados.alertas
    : Array.isArray(dados?.avisos?.itens)
      ? dados.avisos.itens
      : Array.isArray(dados?.avisos)
        ? dados.avisos
        : [];
  return lista
    .filter((a) => a && typeof a === "object")
    .map((a, i) => {
      const janela = a.janela
        ? String(a.janela)
        : a.inicio && a.fim
          ? `de ${String(a.inicio).slice(0, 16).replace("T", " ")} a ${String(a.fim).slice(0, 16).replace("T", " ")}`
          : "";
      return {
        chave: a.id ?? `${a.titulo ?? a.descricao ?? "alerta"}-${i}`,
        titulo: String(a.titulo ?? a.descricao ?? "Aviso meteorológico"),
        severidade: String(a.severidade ?? ""),
        cor: /^#[0-9a-f]{3,8}$/i.test(String(a.cor ?? "")) ? a.cor : null,
        riscos: Array.isArray(a.riscos) ? a.riscos.map(String) : [],
        instrucoes: Array.isArray(a.instrucoes) ? a.instrucoes.map(String) : [],
        janela,
        abrangencia: a.abrangencia ?? "",
        fonte: a.fonte ? String(a.fonte) : "",
      };
    });
}

/** Alertas colapsáveis: resumo sempre visível, detalhe só sob o toggle. */
function AlertasClima({ alertas }) {
  const [aberto, setAberto] = useState(false);
  const detalheId = useId().replace(/:/g, "");
  if (!alertas.length) return null;
  const primeiro = alertas[0];
  return (
    <div className="clima-alertas">
      <button
        type="button"
        className="clima-alertas-resumo"
        aria-expanded={aberto}
        aria-controls={detalheId}
        onClick={() => setAberto((v) => !v)}
      >
        <span className="clima-alertas-icone" aria-hidden="true">⚠</span>
        <span className="clima-alertas-texto">
          {alertas.length} {alertas.length === 1 ? "alerta" : "alertas"} · {primeiro.titulo}
          {primeiro.severidade ? ` · ${primeiro.severidade.toLowerCase()}` : ""}
        </span>
        <span className="clima-alertas-acao">{aberto ? "Ocultar" : "Detalhes"}</span>
        <i className="clima-alertas-seta" aria-hidden="true">{aberto ? "▴" : "▾"}</i>
      </button>
      <ul id={detalheId} className="clima-alertas-detalhe" aria-label="Alertas meteorológicos" hidden={!aberto}>
        {alertas.map((a) => (
          <li
            key={a.chave}
            style={a.cor ? { borderColor: `${a.cor}66`, background: `${a.cor}14` } : undefined}
          >
            <b style={a.cor ? { color: a.cor } : undefined}>
              {a.titulo}{a.severidade ? ` · ${a.severidade.toLowerCase()}` : ""}
            </b>
            {a.riscos.length ? <span>{a.riscos.join(" · ")}</span> : null}
            {a.instrucoes.length ? <span>{a.instrucoes.join(" · ")}</span> : null}
            {a.janela || a.abrangencia || a.fonte ? (
              <small>
                {[
                  a.janela,
                  a.abrangencia === "municipio"
                    ? "vale para esta cidade"
                    : a.abrangencia === "estado"
                      ? "aviso para o estado, pode não atingir a cidade"
                      : "",
                  a.fonte ? `fonte: ${a.fonte}` : "",
                ].filter(Boolean).join(" · ")}
              </small>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Cartão de clima com gráfico interativo (arraste o dedo/mouse para ler cada hora). */
export default function ClimaCard({ dados }) {
  const [modo, setModo] = useState("temp");
  const [ativo, setAtivo] = useState(-1);
  const { colapsado, alternar } = normalizarColapsavel(useColapsavel("clima-card"));
  const corpoId = useId().replace(/:/g, "");
  const horas = Array.isArray(dados?.horas) ? dados.horas : [];
  const agora = dados?.agora ?? {};
  const hoje = dados?.hoje ?? {};
  const alertas = normalizarAlertas(dados);
  const cidade = String(dados?.cidade ?? "");
  const local = [dados?.uf ?? dados?.estado, dados?.pais].filter(Boolean).join(" · ");

  // só valores numéricos entram no gráfico: dado faltando virava "NaN" e quebrava o SVG
  const serie = horas
    .map((h) => (modo === "temp" ? h.temp : modo === "chuva" ? h.chuva : h.vento))
    .map((v) => (typeof v === "number" && Number.isFinite(v) ? v : null));
  const temSerie = serie.length > 1 && serie.every((v) => v !== null);
  const min = Math.min(...serie, 0);
  const max = Math.max(...serie, 1);
  const L = 320, A = 110, P = 8;
  const ponto = (v, i) => {
    const x = P + (i * (L - 2 * P)) / Math.max(1, serie.length - 1);
    const y = A - P - ((v - min) / Math.max(1, max - min)) * (A - 2 * P);
    return [x, y];
  };
  const segura = (v, i) => {
    const [x, y] = ponto(v, i);
    return [Number.isFinite(x) ? x : P, Number.isFinite(y) ? y : A / 2];
  };
  const linha = temSerie ? serie.map((v, i) => `${i === 0 ? "M" : "L"}${segura(v, i).join(",")}`).join(" ") : "";
  const area = temSerie
    ? `${linha} L${segura(serie[serie.length - 1], serie.length - 1)[0]},${A - P} L${P},${A - P} Z`
    : "";
  const destaque = ativo >= 0 ? horas[ativo] : null;
  const cor = modo === "temp" ? "#ff5757" : modo === "chuva" ? "#38bdf8" : "#a3e635";
  const unidade = modo === "temp" ? "°C" : modo === "chuva" ? "%" : " km/h";

  const resumo = useMemo(() => {
    if (!serie.length) return "";
    const maxS = Math.max(...serie), minS = Math.min(...serie);
    return `mín ${minS}${unidade} · máx ${maxS}${unidade}`;
  }, [serie, unidade]);

  function mover(e) {
    const caixa = e.currentTarget.getBoundingClientRect();
    const x = (e.touches?.[0]?.clientX ?? e.clientX) - caixa.left;
    const i = Math.round(((x / caixa.width) * (serie.length - 1)));
    setAtivo(Math.max(0, Math.min(serie.length - 1, i)));
  }

  return (
    <div className={`clima-card${colapsado ? " clima-card--minimizado" : ""}`}>
      <div className="clima-topo">
        <div className="clima-titulo">
          {/* nome inteiro, sem ellipsis: cidade quebra de linha e o local vai
              como sufixo secundário; title carrega o nome completo p/ tooltip */}
          <p className="clima-cidade" title={local ? `${cidade} · ${local}` : cidade}>
            <span className="clima-cidade-nome">{cidade}</span>
            {local ? <span className="clima-cidade-local">{local}</span> : null}
          </p>
          <p className="clima-temp">{agora.temp}°<span>{agora.descricao}</span></p>
          {colapsado && alertas.length ? (
            <p className="clima-alertas-selo" role="status">
              ⚠ {alertas.length} {alertas.length === 1 ? "alerta ativo" : "alertas ativos"}
            </p>
          ) : null}
        </div>
        <div className="clima-controles" role="group" aria-label="Resumo e ações do clima">
          <div className="clima-nums">
            <span>máx <b>{hoje.max}°</b></span>
            <span>mín <b>{hoje.min}°</b></span>
            <span>umid. <b>{agora.umidade}%</b></span>
            <span>vento <b>{agora.vento} km/h</b></span>
          </div>
          <button
            type="button"
            className="clima-minimizar"
            aria-expanded={!colapsado}
            aria-controls={corpoId}
            aria-label={colapsado ? "Expandir widget de clima" : "Minimizar widget de clima"}
            title={colapsado ? "Expandir" : "Minimizar"}
            onClick={alternar}
          >
            <span aria-hidden="true">{colapsado ? "+" : "–"}</span>
          </button>
        </div>
      </div>

      <div id={corpoId} className="clima-corpo" hidden={colapsado}>
        <AlertasClima alertas={alertas} />

        <div className="clima-abas">
          <div className="clima-abas-grupo" role="group" aria-label="Tipo de gráfico">
            {[["temp", "Temperatura"], ["chuva", "Chuva"], ["vento", "Vento"]].map(([k, rotulo]) => (
              <button
                key={k}
                type="button"
                className={modo === k ? "ativo" : ""}
                aria-pressed={modo === k}
                onClick={() => { setModo(k); setAtivo(-1); }}
              >
                {rotulo}
              </button>
            ))}
          </div>
          <span className="clima-resumo">{destaque ? `${destaque.hora} · ${serie[ativo]}${unidade}` : resumo}</span>
        </div>

        <div className="clima-grafico" onMouseMove={mover} onTouchMove={mover} onMouseLeave={() => setAtivo(-1)}>
          <svg viewBox={`0 0 ${L} ${A}`} preserveAspectRatio="none" role="img" aria-label={`Gráfico de ${modo} nas próximas 24 horas`}>
            <defs>
              <linearGradient id="climaGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={cor} stopOpacity="0.45" />
                <stop offset="100%" stopColor={cor} stopOpacity="0" />
              </linearGradient>
            </defs>
            {[0.25, 0.5, 0.75].map((f) => (
              <line key={f} x1={P} x2={L - P} y1={A * f} y2={A * f} className="clima-grade" />
            ))}
            <path d={area} fill="url(#climaGrad)" className="clima-area" />
            <path d={linha} fill="none" stroke={cor} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className="clima-linha" />
            {ativo >= 0 && (
              <>
                <line x1={ponto(serie[ativo], ativo)[0]} x2={ponto(serie[ativo], ativo)[0]} y1={P} y2={A - P} className="clima-guia" />
                <circle cx={ponto(serie[ativo], ativo)[0]} cy={ponto(serie[ativo], ativo)[1]} r="4.5" fill={cor} className="clima-ponto" />
              </>
            )}
          </svg>
          <div className="clima-horas">
            {horas.filter((_, i) => i % 4 === 0).map((h) => <span key={h.hora}>{h.hora}</span>)}
          </div>
        </div>

        {Array.isArray(dados?.dias) && dados.dias.length > 1 && (
          <div className="clima-dias">
            {dados.dias.slice(0, 5).map((d) => (
              <div key={d.data} className="clima-dia">
                <span>{new Date(`${d.data}T12:00:00`).toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "")}</span>
                <b>{d.max}°</b>
                <i>{d.min}°</i>
                <em>{d.chuva}%</em>
              </div>
            ))}
          </div>
        )}
        <p className="clima-fonte">Dados ao vivo · {dados?.fonte ?? "Open-Meteo"} · nascer {hoje.nascer} · pôr {hoje.por}</p>
      </div>
    </div>
  );
}
