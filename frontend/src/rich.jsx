// Renderização rica das respostas: transforma o texto em blocos visuais.
// Suporta markdown completo (títulos, tabelas, citações, listas/checklist,
// separador, fórmula), imagem, galeria, vídeo (YouTube/Vimeo/MP4), áudio,
// código e artefatos HTML/SVG. O parsing é o de markdown-blocos.js (puro,
// sem HTML cru: texto sempre vira texto, sem caminho de XSS).
import { Suspense, lazy, memo, useMemo, useState } from "react";
// Frame de artefato HTML/SVG: só baixa quando uma resposta traz um.
const ArtefatoFrame = lazy(() => import("./artefato.jsx").then((m) => ({ default: m.ArtefatoFrame })));
import { CitationReference } from "./components/Streaming.jsx";
import { CORES, parseBlocos, parseInline, tabelaParaCsv, textoPuro } from "./markdown-blocos.js";
import { embedDeMidia } from "./media-embed.js";
import { tokenizarCodigo } from "./highlight.js";

const RE_URL = /(https?:\/\/[^\s<>"')]+)/gi;

const ehImagem = (u) => /\.(png|jpe?g|gif|webp|avif|svg)(\?|$)/i.test(u) || /^data:image\//i.test(u);
const ehVideo = (u) => /\.(mp4|webm|mov|m3u8)(\?|$)/i.test(u);
const ehAudio = (u) => /\.(mp3|wav|ogg|m4a|flac)(\?|$)/i.test(u);
const youtube = (u) => {
  const m = u.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([\w-]{6,})/i);
  return m ? `https://www.youtube.com/embed/${m[1]}` : null;
};
const vimeo = (u) => {
  const m = u.match(/vimeo\.com\/(\d+)/i);
  return m ? `https://player.vimeo.com/video/${m[1]}` : null;
};

/** Texto puro com URLs soltas clicáveis (imagem/vídeo/áudio soltos viram mídia). */
function textoComUrls(texto, chave) {
  const partes = [];
  let ultimo = 0;
  let m;
  let i = 0;
  RE_URL.lastIndex = 0;
  while ((m = RE_URL.exec(texto))) {
    if (m.index > ultimo) partes.push(texto.slice(ultimo, m.index));
    const url = m[1];
    if (ehImagem(url)) {
      partes.push(<img key={`${chave}-img${i}`} src={url} alt="" className="rich-img" loading="lazy" />);
    } else if (ehVideo(url)) {
      partes.push(<video key={`${chave}-vid${i}`} src={url} controls playsInline className="rich-video" />);
    } else if (ehAudio(url)) {
      partes.push(<audio key={`${chave}-aud${i}`} src={url} controls className="rich-audio" />);
    } else {
      partes.push(
        <a key={`${chave}-a${i}`} href={url} target="_blank" rel="noopener noreferrer" className="rich-link">{url.replace(/^https?:\/\//, "").slice(0, 60)}</a>,
      );
    }
    ultimo = m.index + url.length;
    i += 1;
  }
  if (ultimo < texto.length) partes.push(texto.slice(ultimo));
  return partes;
}

/** Nós inline de markdown-blocos.js -> React. */
function renderNos(nos, chave, fontes = []) {
  return (nos ?? []).map((n, i) => {
    const k = `${chave}-${i}`;
    switch (n.tipo) {
      case "texto": return <span key={k}>{textoComUrls(n.valor, k)}</span>;
      case "codigo": return <code key={k} className="inline-code">{n.valor}</code>;
      case "formula": return <code key={k} className="inline-code rich-formula">{n.valor}</code>;
      case "negrito": return <strong key={k}>{renderNos(n.filhos, k, fontes)}</strong>;
      case "italico": return <em key={k}>{renderNos(n.filhos, k, fontes)}</em>;
      case "sublinhado": return <u key={k}>{renderNos(n.filhos, k, fontes)}</u>;
      case "tachado": return <del key={k}>{renderNos(n.filhos, k, fontes)}</del>;
      case "destaque": return <mark key={k} className="rich-destaque">{renderNos(n.filhos, k, fontes)}</mark>;
      case "cor": return <span key={k} style={{ color: CORES[n.cor] }}>{renderNos(n.filhos, k, fontes)}</span>;
      case "link":
        return (
          <a key={k} href={n.url} target="_blank" rel="noopener noreferrer" className="rich-link">
            {renderNos(n.filhos, k, fontes)}
          </a>
        );
      case "imagem": return <img key={k} src={n.url} alt={n.alt || ""} className="rich-img" loading="lazy" />;
      case "mencao": return <span key={k} className="rich-mencao">@{n.nome}</span>;
      case "citacao": {
        const fonte = fontes.find((f) => Number(f.indice) === n.indice);
        return <CitationReference key={k} indice={n.indice} fonte={fonte} />;
      }
      default: return <span key={k}>{textoPuro([n])}</span>;
    }
  });
}

const LINGUAGENS_DE_INTERFACE = ["html", "htm", "svg", "xhtml"];

function BlocoCodigo({ linguagem, codigo }) {
  const [copiado, setCopiado] = useState(false);
  const l = String(linguagem || "").toLowerCase();
  // código de interface vira artefato rodando; nunca despejamos HTML cru na tela
  if (LINGUAGENS_DE_INTERFACE.includes(l) && String(codigo).length > 240) {
    return <Suspense fallback={null}><ArtefatoFrame html={codigo} linguagem={l === "svg" ? "svg" : "html"} /></Suspense>;
  }
  return (
    <div className="rich-code">
      <div className="rich-code-top">
        <span>{linguagem || "código"}</span>
        <button
          type="button"
          onClick={async () => {
            try { await navigator.clipboard.writeText(codigo); setCopiado(true); setTimeout(() => setCopiado(false), 1500); } catch { /* ignorado */ }
          }}
        >{copiado ? "copiado" : "copiar"}</button>
      </div>
      <pre><code className={`ling-${String(linguagem || "texto").toLowerCase()}`}>
        {tokenizarCodigo(codigo, linguagem).map((t, i) => (
          <span key={i} className={`tok-${t.tipo}`}>{t.valor}</span>
        ))}
      </code></pre>
    </div>
  );
}

const ALINHO = { esquerda: "left", centro: "center", direita: "right" };

/** Tabela markdown responsiva (rola na horizontal no mobile) + copiar CSV. */
function BlocoTabela({ cabecalho, alinhar, linhas, fontes }) {
  const [copiado, setCopiado] = useState(false);
  const celula = (texto, chave) => renderNos(parseInline(texto), chave, fontes);
  return (
    <div className="rich-tabela-bloco">
      <div className="rich-tabela-top">
        <span>tabela</span>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(tabelaParaCsv(cabecalho, linhas));
              setCopiado(true); setTimeout(() => setCopiado(false), 1500);
            } catch { /* ignorado */ }
          }}
        >{copiado ? "copiado" : "copiar CSV"}</button>
      </div>
      <div className="rich-tabela-wrap">
        <table className="rich-tabela">
          <thead>
            <tr>{cabecalho.map((c, i) => <th key={i} style={{ textAlign: ALINHO[alinhar?.[i]] }}>{celula(c, `th${i}`)}</th>)}</tr>
          </thead>
          <tbody>
            {linhas.map((linha, i) => (
              <tr key={i}>{linha.map((c, j) => <td key={j} style={{ textAlign: ALINHO[alinhar?.[j]] }}>{celula(c, `td${i}-${j}`)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function urlsDosNos(nos) {
  const urls = [];
  for (const n of nos ?? []) {
    if (n.tipo === "link") urls.push(n.url);
    if (n.tipo === "texto") urls.push(...(n.valor.match(RE_URL) || []));
    if (n.filhos) urls.push(...urlsDosNos(n.filhos));
  }
  RE_URL.lastIndex = 0;
  return urls;
}

/**
 * Converte o texto em nós. `vivo` anima o cursor no fim enquanto o stream corre.
 */
// memo: durante o stream só a última mensagem muda; as anteriores não
// re-renderizam a cada delta (comparação por texto/fontes, não por pai).
function RichText({ texto = "", vivo = false, fontes = [] }) {
  // fallback: se o modelo devolver um documento HTML solto (sem cerca), vira artefato também
  const textoOriginal = String(texto || "");
  const htmlCru = (() => {
    const bruto = textoOriginal;
    if (bruto.length < 400) return "";
    const m = bruto.match(/(<!doctype html[\s\S]*<\/html>|<html[\s>][\s\S]*<\/html>)/i);
    if (!m) return "";
    if (/```\s*(html|htm|svg)/i.test(bruto)) return "";
    return m[1];
  })();
  const blocos = useMemo(
    () => (htmlCru ? [] : parseBlocos(textoOriginal)),
    [textoOriginal, htmlCru],
  );

  const embedDe = (url) => {
    try {
      return youtube(url) || vimeo(url) || embedDeMidia(url) || "";
    } catch {
      return youtube(url) || vimeo(url) || "";
    }
  };

  const renderBloco = (b, chave) => {
    switch (b.tipo) {
      case "codigo":
        return <BlocoCodigo key={chave} linguagem={b.linguagem} codigo={b.codigo} />;
      case "figura":
        return (
          <figure key={chave} className="rich-figura">
            <a href={b.url} target="_blank" rel="noopener noreferrer"><img src={b.url} alt={b.alt || ""} loading="lazy" /></a>
            {b.alt ? <figcaption>{b.alt}</figcaption> : null}
          </figure>
        );
      case "titulo": {
        const Tag = `h${Math.min(6, b.nivel + 1)}`;
        return <Tag key={chave} className="rich-titulo">{renderNos(b.filhos, chave, fontes)}</Tag>;
      }
      case "separador":
        return <hr key={chave} className="rich-separador" />;
      case "formula":
        return <pre key={chave} className="rich-formula-bloco"><code>{b.valor}</code></pre>;
      case "citacao":
        return (
          <blockquote key={chave} className="rich-citacao">
            {b.filhos.map((filho, i) => renderBloco(filho, `${chave}-q${i}`))}
          </blockquote>
        );
      case "tabela":
        return <BlocoTabela key={chave} cabecalho={b.cabecalho} alinhar={b.alinhar} linhas={b.linhas} fontes={fontes} />;
      case "lista": {
        const Tag = b.itens[0]?.ordenada ? "ol" : "ul";
        return (
          <Tag key={chave} className="rich-lista">
            {b.itens.map((item, i) => (
              <li key={i} style={item.nivel ? { marginLeft: item.nivel * 18 } : undefined}>
                {item.marcado !== null && item.marcado !== undefined
                  ? <input type="checkbox" checked={item.marcado} disabled readOnly aria-label={item.marcado ? "feito" : "pendente"} />
                  : null}
                {renderNos(item.filhos, `${chave}-l${i}`, fontes)}
              </li>
            ))}
          </Tag>
        );
      }
      default: {
        // parágrafo: vídeo do YouTube/Vimeo vira player, mesmo citado no meio do texto
        const players = [...new Set(urlsDosNos(b.filhos).map(embedDe).filter(Boolean))];
        const soVideo = players.length === 1 && textoPuro(b.filhos).replace(RE_URL, "").trim().length < 4;
        RE_URL.lastIndex = 0;
        return (
          <div key={chave} className="rich-bloco">
            {!soVideo && <p className="rich-p">{renderNos(b.filhos, chave, fontes)}</p>}
            {players.map((src, i) => (
              <div key={`emb${i}`} className="rich-embed">
                <iframe src={src} title="vídeo" allow="accelerometer; autoplay; clipboard-write; encrypted-media; picture-in-picture" allowFullScreen loading="lazy" />
              </div>
            ))}
          </div>
        );
      }
    }
  };

  return (
    <div className={`rich${vivo ? " vivo" : ""}`}>
      {htmlCru ? <Suspense fallback={null}><ArtefatoFrame html={htmlCru} /></Suspense> : null}
      {blocos.map((b, i) => renderBloco(b, `b${i}`))}
      {vivo && <span className="caret" aria-hidden="true" />}
    </div>
  );
}

export default memo(RichText);
