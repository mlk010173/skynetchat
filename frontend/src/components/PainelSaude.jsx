// Saúde ao vivo da infraestrutura (função pública `status`) + erros recentes
// deste navegador. Atualiza a cada 30s com a aba visível; erro de rede vira
// estado visível com botão de tentar de novo, nunca tela vazia silenciosa.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib.js";
import { formatarMs, resumirStatus } from "../painel-saude.js";
import { limparErrosLocais, listarErrosLocais } from "../erros-locais.js";

const ROTULO = { ok: "online", alerta: "atenção", falha: "falha", desconhecido: "sem dado" };

export default function PainelSaude() {
  const [resumo, setResumo] = useState(null);
  const [erro, setErro] = useState("");
  const [carregando, setCarregando] = useState(true);
  const [erros, setErros] = useState(() => listarErrosLocais());
  const vivoRef = useRef(true);

  const carregar = useCallback(async () => {
    const t0 = performance.now();
    try {
      const dados = await api("status", { timeoutMs: 20000 });
      if (!vivoRef.current) return;
      if (dados?.ok) { setResumo(resumirStatus(dados, performance.now() - t0)); setErro(""); }
      else setErro(dados?.error || "A função status não respondeu como esperado.");
    } catch {
      if (vivoRef.current) setErro("Sem conexão com o Supabase para consultar o status.");
    } finally {
      if (vivoRef.current) { setCarregando(false); setErros(listarErrosLocais()); }
    }
  }, []);

  useEffect(() => {
    vivoRef.current = true;
    carregar();
    const t = setInterval(() => { if (!document.hidden) carregar(); }, 30000);
    return () => { vivoRef.current = false; clearInterval(t); };
  }, [carregar]);

  return (
    <section className="saude" aria-label="Saúde da infraestrutura">
      <div className="saude-topo">
        <h2>Saúde ao vivo</h2>
        <span className="saude-quando">
          {resumo?.verificadoEm ? `verificado ${new Date(resumo.verificadoEm).toLocaleTimeString("pt-BR")}` : "site · Render · Supabase · modelos"}
        </span>
        <button type="button" onClick={carregar} disabled={carregando}>{carregando ? "Consultando…" : "Atualizar"}</button>
      </div>

      {erro ? (
        <p className="saude-erro" role="alert">{erro} <button type="button" onClick={carregar}>Tentar de novo</button></p>
      ) : null}
      {carregando && !resumo ? <p className="saude-vazio" aria-live="polite">Consultando site, Render, Supabase e modelos…</p> : null}
      {!carregando && !resumo && !erro ? <p className="saude-vazio">Nenhum dado de status ainda.</p> : null}

      {resumo ? (
        <>
          <div className="saude-grade">
            {resumo.cartoes.map((c) => (
              <div key={c.id} className={`saude-cartao saude-${c.estado}`}>
                <span className="saude-nome">{c.nome}</span>
                <b>{ROTULO[c.estado]}{c.ms !== null && c.ms !== undefined ? ` · ${formatarMs(c.ms)}` : ""}</b>
                <small>{c.detalhe}</small>
              </div>
            ))}
          </div>
          {resumo.uso ? (
            <p className="saude-uso">
              Últimas 24h: {resumo.uso.chamadas_api ?? 0} chamada(s) de API · {resumo.uso.erros ?? 0} erro(s)
              {resumo.uso.chamadas_api ? ` (${Math.round((resumo.uso.taxa_erro ?? 0) * 100)}%)` : ""}
            </p>
          ) : null}
          {resumo.modelos.length ? (
            <details className="saude-modelos">
              <summary>Modelos medidos ({resumo.modelos.length} mais rápidos)</summary>
              <ul>
                {resumo.modelos.map((m) => (
                  <li key={m.modelo}><span className={`saude-ponto saude-${m.estado}`} aria-hidden="true" /> {m.modelo} <small>{m.detalhe} · {formatarMs(m.ms)}</small></li>
                ))}
              </ul>
            </details>
          ) : <p className="saude-vazio">Nenhum modelo medido ainda — a medição nasce do uso no chat.</p>}
        </>
      ) : null}

      <details className="saude-erros" open={erros.length > 0}>
        <summary>Erros recentes neste navegador ({erros.length})</summary>
        {erros.length ? (
          <>
            <ul>
              {erros.map((e, i) => (
                <li key={`${e.em}-${i}`}><small>{new Date(e.em).toLocaleTimeString("pt-BR")} · {e.tipo}</small> {e.mensagem}</li>
              ))}
            </ul>
            <button type="button" onClick={() => { limparErrosLocais(); setErros([]); }}>Limpar registro</button>
          </>
        ) : <p className="saude-vazio">Nenhum erro de console capturado nesta sessão.</p>}
      </details>
    </section>
  );
}
