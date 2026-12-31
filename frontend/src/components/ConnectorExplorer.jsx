import React, { useMemo, useState } from "react";
import catalog from "../data/connectors.json";
import { api } from "../lib.js";
import "./ConnectorExplorer.css";

const LABELS = {
  api_key: "API key",
  oauth2_or_api_key: "OAuth 2.0 / API key",
  api_key_or_oauth2: "API key / OAuth 2.0",
  webhook_http_mcp: "Webhook / HTTP / MCP",
  public_api_no_key: "API pública · sem chave",
  public_read: "Leitura pública sem chave",
  conditional_terms: "Sem chave, com condição de uso",
  capability: "Capacidade genérica",
};

// Status honesto de cada entrada (auditoria 2026-12-31, docs/conectores-publicos.md)
const STATUS = {
  ativo: { rotulo: "ATIVO · SEM CHAVE", classe: "ativo" },
  requer_chave: { rotulo: "REQUER CHAVE", classe: "chave" },
  requer_instancia: { rotulo: "REQUER INSTÂNCIA", classe: "instancia" },
  invalido: { rotulo: "INVÁLIDO", classe: "invalido" },
  catalog_only: { rotulo: "CATÁLOGO", classe: "catalogo" },
  capacidade_interna: { rotulo: "CAPACIDADE INTERNA", classe: "catalogo" },
};
const FILTROS_STATUS = [
  ["todos", "Todos os status"],
  ["ativo", "Ativos sem chave"],
  ["requer_chave", "Requerem chave"],
  ["requer_instancia", "Requerem instância"],
  ["invalido", "Inválidos"],
  ["catalog_only", "Só catálogo"],
  ["capacidade_interna", "Capacidade interna"],
];

/**
 * Catálogo de conectores com status real: ativo (adaptador testado, botão
 * Testar faz a chamada de verdade via função conectores), requer chave /
 * instância (não conectado), inválido (encerrado/duplicado) e catálogo.
 * Props: onClose?: () => void
 */
export default function ConnectorExplorer({ onClose }) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("Todas as categorias");
  const [status, setStatus] = useState("todos");
  const [onlyWithDocs, setOnlyWithDocs] = useState(false);
  const [limite, setLimite] = useState(60);
  const [testando, setTestando] = useState(null);
  const [resultados, setResultados] = useState({});

  const contagem = catalog.contagem ?? {};
  const categories = useMemo(
    () => ["Todas as categorias", ...new Set(catalog.connectors.map((c) => c.category))].sort((a, b) => {
      if (a === "Todas as categorias") return -1;
      if (b === "Todas as categorias") return 1;
      return a.localeCompare(b, "pt-BR");
    }),
    [],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("pt-BR");
    return catalog.connectors.filter((item) => {
      const matchesText = !q || `${item.name} ${item.category} ${item.integrationMode} ${item.kind || ""} ${item.access || ""} ${item.usageNote || ""}`.toLocaleLowerCase("pt-BR").includes(q);
      const matchesCategory = category === "Todas as categorias" || item.category === category;
      const matchesStatus = status === "todos" || item.status === status;
      const matchesDocs = !onlyWithDocs || Boolean(item.officialDocsUrl);
      return matchesText && matchesCategory && matchesStatus && matchesDocs;
    });
  }, [query, category, status, onlyWithDocs]);

  async function testar(item) {
    setTestando(item.id);
    try {
      const data = await api("conectores", { method: "POST", body: { id: item.id, params: item.exemplo ?? {} } });
      setResultados((r) => ({
        ...r,
        [item.id]: data?.ok
          ? { ok: true, texto: data.resumo || "Respondeu sem resumo." }
          : { ok: false, texto: data?.erro || "A função conectores não respondeu (deploy pendente ou sem login)." },
      }));
    } catch (err) {
      setResultados((r) => ({ ...r, [item.id]: { ok: false, texto: String(err?.message || err) } }));
    } finally {
      setTestando(null);
    }
  }

  return (
    <section className="skynet-connector-explorer" aria-label="Catálogo de conectores">
      <header className="skynet-connector-header">
        <div>
          <p className="skynet-connector-eyebrow">SKYNET / EXPLORAR</p>
          <h2>Catálogo de conectores</h2>
          <p className="skynet-connector-subtitle">
            {catalog.total} serviços auditados: {contagem.ativo ?? 0} ativos sem chave (adaptador real testado),{" "}
            {contagem.requer_chave ?? 0} requerem chave do usuário, {contagem.requer_instancia ?? 0} requerem instância própria,{" "}
            {contagem.invalido ?? 0} inválidos (encerrados/duplicados), {contagem.catalog_only ?? 0} só catálogo e{" "}
            {contagem.capacidade_interna ?? 0} capacidades internas (MCP/cron, não são serviços).
            Quem requer chave/instância NÃO está conectado.
          </p>
        </div>
        {onClose ? <button type="button" className="skynet-connector-close" onClick={onClose} aria-label="Fechar catálogo">×</button> : null}
      </header>

      <div className="skynet-connector-filters">
        <label className="skynet-connector-search">
          <span className="sr-only">Pesquisar serviços</span>
          <input value={query} onChange={(e) => { setQuery(e.target.value); setLimite(60); }} placeholder="Buscar serviço, categoria ou tipo…" />
        </label>
        <label className="skynet-connector-select-label">
          <span className="sr-only">Filtrar por categoria</span>
          <select value={category} onChange={(e) => { setCategory(e.target.value); setLimite(60); }}>
            {categories.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <label className="skynet-connector-select-label">
          <span className="sr-only">Filtrar por status</span>
          <select value={status} onChange={(e) => { setStatus(e.target.value); setLimite(60); }}>
            {FILTROS_STATUS.map(([valor, rotulo]) => (
              <option key={valor} value={valor}>{rotulo}{valor !== "todos" ? ` (${contagem[valor] ?? 0})` : ""}</option>
            ))}
          </select>
        </label>
        <label className="skynet-connector-check">
          <input type="checkbox" checked={onlyWithDocs} onChange={(e) => { setOnlyWithDocs(e.target.checked); setLimite(60); }} />
          <span>Com documentação</span>
        </label>
      </div>

      <div className="skynet-connector-resultline" aria-live="polite">
        <span>{filtered.length} resultado(s)</span>
        <span className="skynet-connector-count"><i /> {contagem.ativo ?? 0} ativos · resto não conectado</span>
      </div>

      <div className="skynet-connector-grid">
        {filtered.slice(0, limite).map((item) => {
          const st = STATUS[item.status] ?? STATUS.catalog_only;
          const resultado = resultados[item.id];
          return (
            <article className="skynet-connector-card" key={item.id}>
              <div className="skynet-connector-cardtop">
                <span className="skynet-connector-icon" aria-hidden="true">{item.name.slice(0, 1).toUpperCase()}</span>
                <span className={`skynet-connector-status ${st.classe}`}>{st.rotulo}</span>
              </div>
              <h3>{item.name}</h3>
              <p className="skynet-connector-category">{item.category}</p>
              <p className="skynet-connector-mode">{LABELS[item.integrationMode] || item.integrationMode}</p>
              <p className="skynet-connector-note">{item.note}</p>
              {item.condicoes ? <p className="skynet-connector-condicoes">Condições: {item.condicoes}</p>
                : item.usageNote ? <p className="skynet-connector-note">{item.usageNote}</p> : null}
              {resultado ? (
                <p className={`skynet-connector-result ${resultado.ok ? "ok" : "erro"}`} role="status">
                  {resultado.ok ? "✓ " : "✗ "}{resultado.texto}
                </p>
              ) : null}
              <div className="skynet-connector-cardbottom">
                {item.status === "ativo" && item.exemplo ? (
                  <button type="button" className="skynet-connector-test" disabled={testando === item.id} onClick={() => testar(item)}>
                    {testando === item.id ? "Testando…" : "Testar de verdade"}
                  </button>
                ) : (
                  <span>{item.status === "capacidade_interna" ? "Já opera no produto" : item.credentialsExpected ? "Não conectado" : "Sem adaptador"}</span>
                )}
                {item.officialDocsUrl ? (
                  <a href={item.officialDocsUrl} target="_blank" rel="noopener noreferrer">Documentação ↗</a>
                ) : <span className="skynet-connector-no-docs">Link não cadastrado</span>}
              </div>
            </article>
          );
        })}
        {filtered.length > limite ? (
          <button type="button" className="skynet-connector-empty" onClick={() => setLimite((n) => n + 60)}>
            Mostrar mais ({filtered.length - limite} restantes de {filtered.length})
          </button>
        ) : null}
        {!filtered.length ? <div className="skynet-connector-empty">Nenhum serviço corresponde à pesquisa. Tente outro termo ou categoria.</div> : null}
      </div>

      <p className="skynet-connector-disclaimer">
        Segurança: credenciais de API e tokens devem ficar no backend/secret manager, nunca no navegador nem no repositório.
        Os ativos sem chave chamam APIs públicas pelo backend (função conectores, exige login); os demais não fazem chamada nenhuma até o usuário configurar chave/instância.
      </p>
    </section>
  );
}
