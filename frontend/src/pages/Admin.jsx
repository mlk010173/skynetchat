import { useCallback, useEffect, useState } from "react";
import { getSession, contaAuth, api } from "../lib.js";
import {
  ROLES,
  TIERS,
  aplicarMudancaNaLista,
  mensagemConfirmacao,
  rotuloCampo,
  rotuloConta,
  validarMudancaAdminUI,
} from "../admin-acoes.js";

/**
 * /admin — contas + ações de plano/papel (backend exige role=admin;
 * normal recebe 403). Toda mudança pede confirmação mostrando de → para
 * e é gravada na auditoria do servidor (quem/quando/de→para), listada
 * abaixo. Ninguém se auto-rebaixa nem rebaixa o último admin — a UI
 * espelha a recusa, o servidor (RPC) é quem decide.
 */
export default function Admin() {
  const [estado, setEstado] = useState("carregando");
  const [contas, setContas] = useState([]);
  const [euId, setEuId] = useState(null);
  const [auditoria, setAuditoria] = useState(null); // null = carregando
  const [auditoriaErro, setAuditoriaErro] = useState("");
  const [pendente, setPendente] = useState(null); // {alvo, campo, de, para}
  const [busca, setBusca] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [erro, setErro] = useState("");
  const [manut, setManut] = useState(null); // estado real GET /manutencao
  const [manutModo, setManutModo] = useState("manutencao");
  const [manutMensagem, setManutMensagem] = useState("");
  const [manutPrazo, setManutPrazo] = useState(""); // minutos, opcional, teto 7d
  const [manutConfirmar, setManutConfirmar] = useState(false);
  const [manutBusy, setManutBusy] = useState(false);

  const carregarAuditoria = useCallback(async (token) => {
    const d = await contaAuth("admin-auditoria", {}, token);
    if (d?.ok) { setAuditoria(d.auditoria ?? []); setAuditoriaErro(""); }
    else { setAuditoria([]); setAuditoriaErro(d?.error || "Auditoria indisponível."); }
  }, []);

  useEffect(() => { (async () => {
    const s = await getSession();
    const token = s?.access_token ?? null;
    const d = await contaAuth("admin-contas", {}, token);
    if (d?.ok) {
      setContas(d.contas ?? []);
      setEuId(d.eu ?? null);
      setEstado("ok");
      carregarAuditoria(token);
    } else setEstado(d?.error || "Sem permissão de admin.");
  })(); }, [carregarAuditoria]);

  const carregarManutencao = useCallback(async () => {
    const d = await api("manutencao");
    setManut(d && typeof d === "object" ? d : { medido: false });
  }, []);
  useEffect(() => { if (estado === "ok") carregarManutencao(); }, [estado, carregarManutencao]);

  async function aplicarManutencao() {
    if (manutBusy) return;
    setManutBusy(true); setErro(""); setMsg("");
    const corpo = manutModo === "normal"
      ? { modo: "normal" }
      : {
          modo: manutModo,
          mensagem: manutMensagem.trim(),
          ...(manutPrazo ? { prazo_minutos: Math.min(7 * 24 * 60, Math.max(1, Number(manutPrazo) || 0)) } : {}),
        };
    const d = await api("manutencao", { method: "POST", body: corpo });
    setManutBusy(false); setManutConfirmar(false);
    if (d?.ok) {
      setMsg(d.alterado ? `Manutenção: modo agora é ${d.estado?.modo ?? manutModo}.` : "Manutenção já estava exatamente assim — nada mudou.");
      carregarManutencao();
    } else setErro(d?.erro || d?.error || "Não foi possível mudar a manutenção. Nada foi alterado.");
  }

  function pedirMudanca(alvo, campo, para) {
    setMsg(""); setErro("");
    const regra = validarMudancaAdminUI({ euId, contas, alvo, campo, para });
    if (!regra.ok) { setErro(regra.erro); return; }
    setPendente({ alvo, campo, de: regra.de, para });
  }

  async function confirmarMudanca() {
    if (!pendente || busy) return;
    setBusy(true); setErro(""); setMsg("");
    const s = await getSession();
    const token = s?.access_token ?? null;
    const acao = pendente.campo === "tier" ? "admin-set-tier" : "admin-set-role";
    const d = await contaAuth(acao, {
      accountId: pendente.alvo.id,
      [pendente.campo]: pendente.para,
    }, token);
    setBusy(false);
    if (d?.ok) {
      setContas((lista) => aplicarMudancaNaLista(lista, {
        id: pendente.alvo.id, campo: pendente.campo, para: pendente.para,
      }));
      setMsg(d.unchanged
        ? `${rotuloConta(pendente.alvo)} já estava assim — nada mudou.`
        : `${rotuloCampo(pendente.campo)} de ${rotuloConta(pendente.alvo)}: ${d.from ?? pendente.de} → ${d.to ?? pendente.para} (registrado na auditoria).`);
      setPendente(null);
      carregarAuditoria(token);
    } else {
      setErro(d?.error || "Não foi possível aplicar a mudança. Nada foi alterado.");
      setPendente(null);
    }
  }

  return (<div className="auth-page"><main className="auth-main" style={{alignItems:"flex-start"}}>
    <section style={{width:"min(1080px,94vw)",margin:"24px auto"}}>
      <h1>Painel ADM</h1>
      {estado !== "ok" ? <p>{estado}</p> : <>
        <p>{contas.length} conta(s) listadas. Mudar plano/papel pede confirmação e fica na auditoria.</p>
        <label>
          Buscar conta{" "}
          <input
            type="search" value={busca} onChange={(e) => setBusca(e.target.value)}
            placeholder="apelido, e-mail, plano ou papel" aria-label="Buscar conta"
          />
        </label>
        {msg && <p className="aviso-ok" role="status">{msg}</p>}
        {erro && <p className="erro" role="alert">{erro}</p>}
        <div style={{overflowX:"auto"}}><table className="sk-table">
          <thead><tr>
            <th>Apelido</th><th>E-mail de recuperação</th><th>Plano</th><th>Papel</th>
            <th>Mensagens hoje</th><th>Visitas</th><th>Criada</th>
          </tr></thead>
          <tbody>{contas.filter((c) => {
            const q = busca.trim().toLowerCase();
            if (!q) return true;
            return [c.nickname, c.recoveryEmail, c.tier, c.role, c.id]
              .some((v) => String(v ?? "").toLowerCase().includes(q));
          }).map((c) => {
            const souEu = c.id === euId;
            return (<tr key={c.id}>
              <td>{c.nickname || "—"}{souEu ? " (você)" : ""}</td>
              <td>{c.recoveryEmail || "—"}{c.recoveryEmail ? (c.recoveryEmailVerified ? " ✓" : " (não verificado)") : ""}</td>
              <td>
                <select
                  aria-label={`Plano de ${rotuloConta(c)}`}
                  value={c.tier}
                  disabled={busy}
                  onChange={(e) => pedirMudanca(c, "tier", e.target.value)}
                >
                  {TIERS.map((t) => <option key={t} value={t}>{t}</option>)}
                  {!TIERS.includes(c.tier) && <option value={c.tier}>{c.tier}</option>}
                </select>
              </td>
              <td>
                <select
                  aria-label={`Papel de ${rotuloConta(c)}`}
                  value={c.role ?? "user"}
                  disabled={busy || souEu}
                  title={souEu ? "Você não pode mudar o próprio papel" : undefined}
                  onChange={(e) => pedirMudanca(c, "role", e.target.value)}
                >
                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                  {!ROLES.includes(c.role ?? "user") && <option value={c.role}>{c.role}</option>}
                </select>
              </td>
              <td>{c.mensagensHoje ?? 0}</td><td>{c.visits ?? 0}</td>
              <td>{c.createdAt ? new Date(c.createdAt).toLocaleDateString("pt-BR") : "—"}</td>
            </tr>);
          })}</tbody></table></div>

        <h2 style={{marginTop:"32px"}}>Manutenção do site</h2>
        <p>
          Estado real: {manut === null ? "carregando…"
            : manut.medido === false ? "não medido/indisponível (site segue aberto, fail-open)"
            : <><strong>{manut.modo}</strong>{manut.mensagem ? ` — ${manut.mensagem}` : ""}
              {manut.expira_em ? ` (auto-desliga em ${new Date(manut.expira_em).toLocaleString("pt-BR")})` : ""}</>}
        </p>
        <p>Defaults: prazo opcional com teto de 7 dias; só admin entra durante a manutenção; suporte/e-mail pausado para não-admin.</p>
        <label>Modo{" "}
          <select aria-label="Modo de manutenção" value={manutModo} disabled={manutBusy}
            onChange={(e) => setManutModo(e.target.value)}>
            <option value="manutencao">manutenção (bloqueia uso)</option>
            <option value="somente_leitura">somente leitura</option>
            <option value="degradado">degradado (só aviso)</option>
            <option value="normal">normal (desligar)</option>
          </select>
        </label>{" "}
        {manutModo !== "normal" && <>
          <label>Mensagem{" "}
            <input value={manutMensagem} maxLength={500} disabled={manutBusy}
              onChange={(e) => setManutMensagem(e.target.value)}
              placeholder="Estamos mexendo no código. Volte já já." aria-label="Mensagem de manutenção" />
          </label>{" "}
          <label>Prazo (min, opcional){" "}
            <input type="number" min="1" max={7 * 24 * 60} value={manutPrazo} disabled={manutBusy}
              onChange={(e) => setManutPrazo(e.target.value)} aria-label="Prazo em minutos" />
          </label>{" "}
        </>}
        <button type="button" className="pro-btn" disabled={manutBusy || (manutModo !== "normal" && !manutMensagem.trim())}
          onClick={() => setManutConfirmar(true)}>
          {manutModo === "normal" ? "DESLIGAR MANUTENÇÃO" : "APLICAR MODO"}
        </button>
        {manutConfirmar && (
          <div className="pro-modal-wrap" role="dialog" aria-modal="true" aria-label="Confirmar manutenção">
            <div className="pro-modal">
              <h2>Confirmar manutenção</h2>
              <p>Modo <strong>{manutModo}</strong>{manutModo !== "normal" ? `: “${manutMensagem.trim()}”${manutPrazo ? `, auto-desliga em ${manutPrazo} min` : ", sem prazo (só admin desliga)"}` : " — o site volta ao normal para todos"}.</p>
              <button type="button" className="pro-btn green" onClick={aplicarManutencao} disabled={manutBusy}>
                {manutBusy ? "APLICANDO…" : "CONFIRMAR"}
              </button>
              <button type="button" className="pro-btn" onClick={() => setManutConfirmar(false)} disabled={manutBusy}>CANCELAR</button>
            </div>
          </div>
        )}

        <h2 style={{marginTop:"32px"}}>Auditoria</h2>
        {auditoria === null && <p>carregando…</p>}
        {auditoriaErro && <p className="erro" role="alert">{auditoriaErro}</p>}
        {auditoria && auditoria.length === 0 && !auditoriaErro && (
          <p>Nenhuma mudança registrada ainda.</p>
        )}
        {auditoria && auditoria.length > 0 && (
          <div style={{overflowX:"auto"}}><table className="sk-table">
            <thead><tr><th>Quando</th><th>Quem</th><th>Ação</th><th>Alvo</th><th>De → para</th></tr></thead>
            <tbody>{auditoria.map((a) => (<tr key={a.id}>
              <td>{a.quando ? new Date(a.quando).toLocaleString("pt-BR") : "—"}</td>
              <td>{a.quem}</td>
              <td>{a.campo ? rotuloCampo(a.campo) : a.acao}</td>
              <td>{a.alvo}</td>
              <td>{a.de ?? "—"} → {a.para ?? "—"}</td>
            </tr>))}</tbody></table></div>
        )}
      </>}
    </section></main>

    {pendente && (
      <div className="pro-modal-wrap" role="dialog" aria-modal="true" aria-label="Confirmar mudança">
        <div className="pro-modal">
          <h2>Confirmar mudança</h2>
          <p>{mensagemConfirmacao(pendente)}</p>
          <button type="button" className="pro-btn green" onClick={confirmarMudanca} disabled={busy}>
            {busy ? "APLICANDO…" : "CONFIRMAR"}
          </button>
          <button type="button" className="pro-btn" onClick={() => setPendente(null)} disabled={busy}>
            CANCELAR
          </button>
        </div>
      </div>
    )}
  </div>);
}
