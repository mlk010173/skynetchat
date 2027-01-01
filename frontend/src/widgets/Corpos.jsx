// Corpos dos widgets: cada tipo sabe buscar seus dados e se desenhar.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Marca } from "../marcas.jsx";
import { api, askOnce, SUPA_URL, SUPA_ANON } from "../lib.js";
import MediaPlayer from "../media.jsx";
import { ImagemIaBody, Lightbox } from "./avancado.jsx";
import ClimaCard from "../clima.jsx";

/* ---------- utilidades ---------- */

export function useRelogio(intervalo, ativo = true) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!ativo || !intervalo) return;
    const t = setInterval(() => setTick((n) => n + 1), intervalo * 1000);
    return () => clearInterval(t);
  }, [intervalo, ativo]);
  return tick;
}

function quando(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

function Skeleton({ linhas = 3 }) {
  return (
    <div className="wg-skel" aria-hidden="true">
      {Array.from({ length: linhas }).map((_, i) => <span key={i} />)}
    </div>
  );
}

/* ---------- status do sistema ---------- */

export function StatusBody({ config, tick }) {
  const [dados, setDados] = useState(null);
  const [erro, setErro] = useState("");
  const buscar = useCallback(async () => {
    const d = await api("status");
    if (d?.ok) { setDados(d); setErro(""); } else setErro(d?.error || "sem resposta");
  }, []);
  useEffect(() => { buscar(); }, [buscar, tick]);

  if (!dados && !erro) return <Skeleton />;
  if (erro && !dados) return <p className="wg-erro" role="alert">{erro} <button type="button" onClick={buscar}>Tentar de novo</button></p>;
  const linhas = [
    { nome: "banco", ok: dados.banco === "ok", nota: dados.banco },
    ...((dados.servicos?.length ? dados.servicos.map((s) => ({ nome: s.nome || s.id, ok: s.ok, nota: s.ok === null || s.ok === undefined ? "Não medido" : s.ms ? `${s.ms}ms` : s.erro || s.status }))
      : (dados.integracoes ?? []).map((i) => ({ nome: i.motor, ok: i.ok, nota: i.ms ? `${i.ms}ms` : i.erro })))),
  ];
  return (
    <div className="wg-status">
      {linhas.map((l) => (
        <div key={l.nome} className="wg-linha">
          <span className={`wg-dot ${l.ok === true ? "on" : l.ok === false ? "off" : ""}`} aria-hidden="true" />
          <span className="wg-nome">{l.nome}</span>
          <span className="wg-nota">{String(l.nota ?? "").slice(0, 26)}</span>
        </div>
      ))}
      {dados.numeros ? (
        <p className="wg-pe">{dados.numeros.contas} contas · {dados.numeros.conversas} conversas · {dados.numeros.mensagens} mensagens</p>
      ) : null}
      {erro ? <p className="wg-erro" role="alert">Último dado mantido; atualização falhou: {erro} <button type="button" onClick={buscar}>Tentar de novo</button></p> : null}
      <p className="wg-pe">verificado {quando(dados.verificado_em)}</p>
    </div>
  );
}

/* ---------- métricas com gráfico ---------- */

const CODIGO_CLIMA = (c) => {
  const n = Number(c);
  if ([0].includes(n)) return "céu limpo";
  if ([1, 2].includes(n)) return "parcialmente nublado";
  if (n === 3) return "nublado";
  if ([45, 48].includes(n)) return "nevoeiro";
  if (n >= 51 && n <= 57) return "garoa";
  if (n >= 61 && n <= 67) return "chuva";
  if (n >= 71 && n <= 77) return "neve";
  if (n >= 80 && n <= 82) return "pancadas de chuva";
  if (n >= 95) return "tempestade";
  return "tempo estável";
};

/** Monta o formato que o ClimaCard desenha a partir do open-meteo. */
async function climaAberto(cidade) {
  const geo = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cidade)}&count=1&language=pt&format=json`).then((r) => r.json());
  const local = geo?.results?.[0];
  if (!local) return null;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${local.latitude}&longitude=${local.longitude}`
    + "&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code"
    + "&hourly=temperature_2m,precipitation_probability,wind_speed_10m"
    + "&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1";
  const d = await fetch(url).then((r) => r.json());
  if (!d?.current) return null;
  const horas = (d.hourly?.time ?? []).slice(0, 24).map((hora, i) => ({
    hora: String(hora).slice(11, 16),
    temp: Number(d.hourly.temperature_2m?.[i]),
    chuva: Number(d.hourly.precipitation_probability?.[i] ?? 0),
    vento: Number(d.hourly.wind_speed_10m?.[i] ?? 0),
  })).filter((h) => Number.isFinite(h.temp));
  return {
    ok: true,
    cidade: local.name,
    pais: local.country_code,
    agora: {
      temp: Math.round(d.current.temperature_2m),
      sensacao: Math.round(d.current.apparent_temperature),
      umidade: Math.round(d.current.relative_humidity_2m),
      vento: Math.round(d.current.wind_speed_10m),
      descricao: CODIGO_CLIMA(d.current.weather_code),
    },
    hoje: { min: Math.round(d.daily?.temperature_2m_min?.[0]), max: Math.round(d.daily?.temperature_2m_max?.[0]) },
    horas,
  };
}

export function ClimaBody({ config, tick }) {
  const cidade = config?.cidade || "São Paulo";
  const [dados, setDados] = useState(null);
  const [erro, setErro] = useState("");
  const [tentando, setTentando] = useState(false);
  const carregar = useCallback(async () => {
    setErro("");
    setTentando(true);
    try {
    // 1) open-meteo: dado aberto, com horas para o gráfico (1 repeticao em falha)
    let aberto = await climaAberto(cidade).catch(() => null);
    if (!aberto) {
      await new Promise((r) => setTimeout(r, 400));
      aberto = await climaAberto(cidade).catch(() => null);
    }
    if (aberto) { setDados(aberto); return; }
    // 2) plano B: a ponte do agente (sem horas, só o resumo)
    const r = await api("agent", { method: "POST", body: { tool: "clima", payload: { cidade } } }).catch(() => null);
    const b = r?.resultado ?? r;
    if (b?.cidade) {
      const num = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : undefined);
      setDados({
        ok: true,
        cidade: b.cidade,
        agora: { temp: num(b.temperatura_c), sensacao: num(b.sensacao_c), umidade: num(b.umidade), vento: num(b.vento_kmh), descricao: b.descricao },
        hoje: { min: num(b.min), max: num(b.max) },
        horas: [],
      });
      return;
    }
    setErro(b?.error || "não consegui consultar o clima agora: Open-Meteo (2 tentativas) e a ponte do agente não responderam.");
    } finally { setTentando(false); }
  }, [cidade]);
  useEffect(() => { carregar(); }, [carregar, tick]);
  if (erro) return (
    <div className="wg-erro" role="alert">
      <p>{erro}</p>
      <button type="button" className="wx-btn" disabled={tentando} onClick={carregar}>{tentando ? "Tentando de novo…" : "Tentar de novo"}</button>
    </div>
  );
  if (!dados) return <Skeleton linhas={3} />;
  return (
    <>
      {!dados.horas?.length && (
        <p className="wg-clima-linha">
          {[dados.agora?.temp !== undefined ? `${dados.agora.temp}°C` : null, dados.agora?.descricao, dados.agora?.sensacao !== undefined ? `sensação ${dados.agora.sensacao}°C` : null, dados.agora?.umidade !== undefined ? `umidade ${dados.agora.umidade}%` : null].filter(Boolean).join(" · ")}
        </p>
      )}
      <ClimaCard dados={dados} />
    </>
  );
}

export function MetricasBody({ config, tick }) {
  const [serie, setSerie] = useState([]);
  const [erro, setErro] = useState("");
  useEffect(() => {
    let ativo = true;
    (async () => {
      const d = await api("status");
      if (!ativo) return;
      if (!d?.ok) { setErro(d?.error || "sem resposta"); return; }
      const valor = config.metrica === "chamadas" ? d.uso_24h?.chamadas_api
        : config.metrica === "erros" ? d.uso_24h?.erros
        : d.resposta_ms;
      if (!Number.isFinite(Number(valor))) { setErro("Não medido nesta consulta"); return; }
      setSerie((s) => [...s.slice(-39), { t: Date.now(), v: Number(valor) }]);
      setErro("");
    })();
    return () => { ativo = false; };
  }, [config.metrica, tick]);

  const max = Math.max(1, ...serie.map((p) => p.v));
  const min = Math.min(...serie.map((p) => p.v), 0);
  const pontos = useMemo(() => {
    if (serie.length < 2) return "";
    const larg = 100, alt = 34;
    return serie.map((p, i) => {
      const x = (i / (serie.length - 1)) * larg;
      const y = alt - ((p.v - min) / Math.max(1, max - min)) * alt;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");
  }, [serie, max, min]);

  const ultimo = serie[serie.length - 1]?.v;
  return (
    <div className="wg-metricas">
      <div className="wg-num">
        <strong>{ultimo === undefined ? "Não medido" : ultimo}</strong>
        <span>{config.rotulo || config.metrica}</span>
      </div>
      {pontos ? (
        <svg viewBox="0 0 100 34" preserveAspectRatio="none" className="wg-spark" role="img" aria-label={`série temporal: mínima ${min}, máxima ${max}, última ${ultimo ?? "não medida"}`}>
          <polyline points={pontos} fill="none" stroke="var(--wg-accent, #ff4d4d)" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
        </svg>
      ) : <p className="wg-pe">coletando…</p>}
      <p className="wg-pe">{serie.length} amostra(s)</p>
      {erro ? <p className="wg-erro">{erro}</p> : null}
    </div>
  );
}

/* ---------- notícias ao vivo ---------- */

export function NoticiasBody({ config, tick }) {
  const [itens, setItens] = useState(null);
  const [erro, setErro] = useState("");
  useEffect(() => {
    let ativo = true;
    (async () => {
      const r = await api("agent", { method: "POST", body: { tool: "web_pesquisar", payload: { consulta: config.consulta } } });
      if (!ativo) return;
      const lista = r?.resultado?.resultados ?? r?.resultados ?? [];
      if (Array.isArray(lista) && lista.length) {
        setItens(lista.slice(0, Number(config.limite) || 5).map((x) => ({ titulo: x.titulo || x.title, url: x.url || x.link })));
        setErro("");
      } else setErro(r?.error || r?.resultado?.erro || "sem manchetes agora");
    })();
    return () => { ativo = false; };
  }, [config.consulta, config.limite, tick]);

  if (erro) return <p className="wg-erro">{erro}</p>;
  if (!itens) return <Skeleton linhas={4} />;
  return (
    <ul className="wg-noticias">
      {itens.map((n, i) => (
        <li key={i}>
          <a href={n.url} target="_blank" rel="noopener noreferrer">{n.titulo}</a>
        </li>
      ))}
    </ul>
  );
}

/* ---------- GitHub ---------- */

export function GithubBody({ config, tick }) {
  const [dados, setDados] = useState(null);
  const [erro, setErro] = useState("");
  useEffect(() => {
    let ativo = true;
    (async () => {
      const repo = String(config.repo || "").trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { setErro("use o formato dono/repositório"); return; }
      const base = visao => `https://api.github.com/repos/${repo}${visao}`;
      const alvo = config.visao === "arquivos" ? "/contents/" + (config.caminho || "") : config.visao === "commits" ? "/commits?per_page=6" : "";
      try {
        const r = await fetch(base(alvo), { headers: { Accept: "application/vnd.github+json" } });
        const d = await r.json();
        if (!ativo) return;
        if (!r.ok) { setErro(d?.message || `HTTP ${r.status}`); return; }
        setDados(d); setErro("");
      } catch (e) { setErro(String(e).slice(0, 70)); }
    })();
    return () => { ativo = false; };
  }, [config.repo, config.visao, config.caminho, tick]);

  if (erro) return <p className="wg-erro">{erro}</p>;
  if (!dados) return <Skeleton />;
  const cabeca = (
    <a className="wg-repo" href={`https://github.com/${config.repo}`} target="_blank" rel="noopener noreferrer">
      <Marca slug="github" size={13} /> {config.repo}
    </a>
  );

  if (config.visao === "commits") {
    return (<>{cabeca}
      <ul className="wg-lista">
        {dados.map((c) => (
          <li key={c.sha}>
            <a href={c.html_url} target="_blank" rel="noopener noreferrer">{String(c.commit?.message || "").split("\n")[0].slice(0, 70)}</a>
            <small>{c.commit?.author?.name} · {quando(c.commit?.author?.date)}</small>
          </li>
        ))}
      </ul></>
    );
  }
  if (config.visao === "arquivos") {
    return (<>{cabeca}
      <ul className="wg-lista">
        {dados.slice(0, 30).map((f) => (
          <li key={f.path}>
            <a href={f.html_url} target="_blank" rel="noopener noreferrer">{f.type === "dir" ? "▸ " : ""}{f.name}</a>
          </li>
        ))}
      </ul></>
    );
  }
  return (
    <div className="wg-repo">
      <a className="wg-repo-nome" href={dados.html_url} target="_blank" rel="noopener noreferrer">
        <Marca slug="github" size={14} /> {dados.full_name}
      </a>
      <p className="wg-pe">{dados.description || "sem descrição"}</p>
      <p className="wg-pe">★ {dados.stargazers_count} · forks {dados.forks_count} · {dados.language || "—"} · atualizado {quando(dados.updated_at)}</p>
    </div>
  );
}

/* ---------- vídeo / live ---------- */

export function VideoBody({ config }) {
  const url = String(config.url || "");
  const yt = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/live\/)([\w-]{6,})/i);
  const vimeo = url.match(/vimeo\.com\/(\d+)/i);
  const src = yt ? `https://www.youtube.com/embed/${yt[1]}` : vimeo ? `https://player.vimeo.com/video/${vimeo[1]}` : null;
  if (src) {
    return (
      <div className="wg-embed">
        <iframe src={src} title={config.titulo || "vídeo"} allow="accelerometer; autoplay; clipboard-write; encrypted-media; picture-in-picture" allowFullScreen />
      </div>
    );
  }
  if (/\.(mp4|webm)(\?|$)/i.test(url)) return <video className="wg-video" src={url} controls playsInline />;
  return <p className="wg-erro">cole um link do YouTube, Vimeo ou um arquivo .mp4</p>;
}

/* ---------- player de mídia ---------- */

export function MidiaBody({ config, atualizarConfig }) {
  return (
    <MediaPlayer
      provedor={config.provedor || "youtube"}
      url={config.url || ""}
      titulo={config.titulo || ""}
      onTocar={(r) => atualizarConfig({ provedor: r.provedor, url: r.url, titulo: r.titulo || "" })}
    />
  );
}

/* ---------- imagem por IA ---------- */

export function ImagemBody({ config, atualizarConfig, tick }) {
  return <ImagemIaBody config={{ ...config, __tick: tick }} atualizarConfig={atualizarConfig} />;
}

/* ---------- galeria multimídia ---------- */

const HOSTS_IMAGEM = /(picsum\.photos|images\.unsplash\.com|source\.unsplash\.com|i\.imgur\.com|res\.cloudinary\.com|cdn\.pixabay\.com|media\.giphy\.com)/i;
const ehImagem = (u) => /\.(png|jpe?g|gif|webp|avif|svg)(\?|$)/i.test(u) || /^data:image\//i.test(u) || HOSTS_IMAGEM.test(String(u || ""));

export function GaleriaBody({ config, atualizarConfig }) {
  const itens = Array.isArray(config.itens) ? config.itens : [];
  const [novo, setNovo] = useState("");
  const [modo, setModo] = useState("auto");
  const [zoom, setZoom] = useState("");

  const adicionar = () => {
    const v = novo.trim();
    if (!v) return;
    atualizarConfig({ itens: [...itens, v].slice(0, 12) });
    setNovo("");
  };
  const remover = (i) => atualizarConfig({ itens: itens.filter((_, j) => j !== i) });

  return (
    <div className="wg-galeria">
      <div className="wg-galeria-add">
        <input
          value={novo}
          onChange={(e) => setNovo(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") adicionar(); }}
          placeholder="cole um link de vídeo, música ou imagem"
        />
        <button type="button" className="botao" onClick={adicionar} disabled={!novo.trim()}>Adicionar</button>
      </div>
      {itens.length === 0 ? (
        <p className="wg-pe">Nada na galeria ainda. YouTube, Spotify, SoundCloud, Vimeo, MP4, MP3 e imagens entram aqui, em grade.</p>
      ) : (
        <div className={`wg-galeria-grade ${modo === "video" ? "so-video" : ""}`}>
          {itens.map((url, i) => (
            <figure key={`${url}-${i}`} className="wg-galeria-item">
              <button type="button" className="wg-galeria-x" title="Remover" onClick={() => remover(i)}>×</button>
              {ehImagem(url) ? (
                <button type="button" className="wg-galeria-zoom" onClick={() => setZoom(url)} title="Ampliar">
                  <img src={url} alt="" loading="lazy" />
                </button>
              ) : (
                <MediaPlayer compacto url={url} titulo={url.split("/").pop()} />
              )}
            </figure>
          ))}
        </div>
      )}
      {zoom ? <Lightbox url={zoom} alt="mídia ampliada" onFechar={() => setZoom("")} /> : null}
      {itens.length > 1 ? (
        <button type="button" className="wg-galeria-modo" onClick={() => setModo(modo === "video" ? "auto" : "video")}>
          {modo === "video" ? "mostrar tudo" : "só o primeiro em destaque"}
        </button>
      ) : null}
    </div>
  );
}

/* ---------- terminal (com aprovação) ---------- */

export function TerminalBody({ config, pedirAprovacao, tick }) {
  const [saida, setSaida] = useState("");
  const [estado, setEstado] = useState("parado");
  const executar = useCallback(async () => {
    const cmd = String(config.comando || "").trim();
    if (!cmd) return;
    const isolado = config.sandbox !== false;
    const alvo = isolado
      ? `mkdir -p /tmp/skynet-sandbox && cd /tmp/skynet-sandbox && ${cmd}`
      : cmd;
    const liberado = await pedirAprovacao({
      titulo: isolado ? "Executar no sandbox isolado" : "Executar comando no servidor",
      detalhe: cmd,
    });
    if (!liberado) return;
    setEstado("rodando"); setSaida("");
    const r = await api("agent", { method: "POST", body: { tool: "terminal", payload: { cmd: alvo } } });
    const out = r?.resultado?.saida ?? r?.resultado?.stdout ?? r?.error ?? "";
    setSaida(String(out).slice(0, 4000) || "(sem saída)");
    setEstado("pronto");
  }, [config.comando, pedirAprovacao]);

  return (
    <div className="wg-terminal">
      <div className="wg-term-top">
        <code>$ {config.comando || "—"}</code>
        <button type="button" onClick={executar} disabled={estado === "rodando"}>{estado === "rodando" ? "…" : "executar"}</button>
      </div>
      <pre className="wg-saida">{saida || "aguardando execução"}</pre>
      <p className="wg-pe">{config.sandbox === false ? "roda no diretório do agente" : "sandbox: pasta temporária /tmp/skynet-sandbox por execução"} · cada execução pede aprovação</p>
    </div>
  );
}

/* ---------- widget de IA ---------- */

export function IaBody({ config, tick }) {
  const [texto, setTexto] = useState("");
  const [erro, setErro] = useState("");
  const [carregando, setCarregando] = useState(false);
  const ultimoTick = useRef(-1);
  useEffect(() => {
    if (tick === ultimoTick.current) return;
    ultimoTick.current = tick;
    let ativo = true;
    setCarregando(true);
    (async () => {
      const r = await askOnce({ content: config.pergunta });
      if (!ativo) return;
      setCarregando(false);
      if (r?.ok === false) { setErro(r.erro || "falha ao perguntar"); return; }
      setTexto(String(r?.texto ?? r ?? "").slice(0, 1200));
      setErro("");
    })();
    return () => { ativo = false; };
  }, [config.pergunta, tick]);

  return (
    <div className="wg-ia">
      <p className="wg-pe">{config.pergunta}</p>
      {carregando && !texto ? <Skeleton linhas={3} /> : <p className="wg-texto">{texto || "…"}</p>}
      {erro ? <p className="wg-erro">{erro}</p> : null}
    </div>
  );
}

/* ---------- nota ---------- */

export function TextoBody({ config, onChange }) {
  const [valor, setValor] = useState(config.texto || "");
  return (
    <textarea
      className="wg-nota"
      value={valor}
      placeholder="sua anotação…"
      onChange={(e) => setValor(e.target.value)}
      onBlur={() => onChange({ texto: valor })}
    />
  );
}

export { Skeleton, quando, SUPA_URL, SUPA_ANON };
