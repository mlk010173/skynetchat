import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { getSession, supabase, contaAuth } from "../lib.js";
import { mensagemErroRede } from "../auth-helpers.js";

// Verificação de e-mail pendente: guardamos SÓ {email, expiraEm} em
// sessionStorage para o campo do código de 8 dígitos sobreviver a um
// reload. O código digitado NUNCA é persistido (é um segredo de uso
// único); a marca some após sucesso ou expiração (15 min).
const CHAVE_VERIF_PENDENTE = "skynet-verificacao-email-pendente";
function guardarVerifPendente(email) {
  try { sessionStorage.setItem(CHAVE_VERIF_PENDENTE, JSON.stringify({ email, expiraEm: Date.now() + 15 * 60 * 1000 })); } catch { /* best-effort */ }
}
function limparVerifPendente() {
  try { sessionStorage.removeItem(CHAVE_VERIF_PENDENTE); } catch { /* best-effort */ }
}
function lerVerifPendente() {
  try {
    const d = JSON.parse(sessionStorage.getItem(CHAVE_VERIF_PENDENTE) || "null");
    if (!d || !d.expiraEm || Date.now() > d.expiraEm) { limparVerifPendente(); return null; }
    return d;
  } catch { return null; }
}

/** /account — modal de conta: abas Conta/Segurança/Assinatura. */
export default function Account() {
  const [tab, setTab] = useState("conta");
  const [user, setUser] = useState(null);
  const [saved, setSaved] = useState("");
  const [erro, setErro] = useState("");
  const [busy, setBusy] = useState(false);
  const [proMsg, setProMsg] = useState("");
  const [params] = useSearchParams();
  const navigate = useNavigate();

  useEffect(() => { if (params.get("tab")) setTab(params.get("tab")); }, [params]);
  const [guest, setGuest] = useState(false);
  const [nick, setNick] = useState("");
  const [nickBusy, setNickBusy] = useState(false);
  const [nickMsg, setNickMsg] = useState("");
  const [myCode, setMyCode] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);
  const [confirmandoNovoCodigo, setConfirmandoNovoCodigo] = useState(false);
  const [codigoCopiado, setCodigoCopiado] = useState(false);
  const [avisoRecuperacao, setAvisoRecuperacao] = useState("");

  // --- e-mail de recuperacao com verificacao por codigo de 8 digitos ---
  const [email, setEmail] = useState("");
  const [verificado, setVerificado] = useState(null); // null = desconhecido
  const [codigoEnviado, setCodigoEnviado] = useState(false);
  const [code8, setCode8] = useState("");
  const [verificando, setVerificando] = useState(false);

  // --- chaves de API (função auth v36+) ---
  const [chaves, setChaves] = useState(null); // null = carregando
  const [chaveNome, setChaveNome] = useState("");
  const [chaveNova, setChaveNova] = useState("");
  const [chaveBusy, setChaveBusy] = useState(false);
  const [chaveMsg, setChaveMsg] = useState("");
  const [chaveErro, setChaveErro] = useState("");

  useEffect(() => {
    const pendente = lerVerifPendente();
    if (pendente) { setCodigoEnviado(true); if (pendente.email) setEmail(pendente.email); }
    try {
      const aviso = sessionStorage.getItem("skynet-aviso-recuperacao");
      if (aviso) { setAvisoRecuperacao(aviso); sessionStorage.removeItem("skynet-aviso-recuperacao"); }
    } catch { /* best-effort */ }
  }, []);

  useEffect(() => {
    getSession().then((s) => {
      if (s?.user) { setUser(s.user); setNick(String(s.user.user_metadata?.nickname ?? "")); }
      else setGuest(true);
    });
  }, []);

  useEffect(() => {
    let vivo = true;
    (async () => {
      const s = await getSession().catch(() => null);
      if (!s?.access_token) return;
      const d = await contaAuth("session", {}, s.access_token).catch(() => null);
      if (!vivo || !d?.ok || !d.user) return;
      setEmail(String(d.user.recoveryEmail ?? ""));
      if (typeof d.user.recoveryEmailVerified === "boolean") setVerificado(d.user.recoveryEmailVerified);
    })();
    return () => { vivo = false; };
  }, [user]);

  async function salvarNick() {
    if (nickBusy) return;
    setNickBusy(true); setNickMsg("");
    try {
      const { error } = await supabase.auth.updateUser({ data: { nickname: nick.trim() } });
      setNickMsg(error ? "falha ao salvar" : "// salvo — a IA vai te chamar assim");
    } catch (e) {
      setNickMsg(mensagemErroRede(e));
    } finally {
      setNickBusy(false);
    }
  }

  async function gerarNovoCodigo() {
    if (codeBusy) return;
    setCodeBusy(true); setErro(""); setSaved("");
    try {
      const s = await getSession();
      const d = await contaAuth("new-code", {}, s?.access_token ?? null);
      if (d?.ok && (d.newCode || d.code)) {
        setMyCode(d.newCode || d.code);
        setConfirmandoNovoCodigo(false);
        const partes = [d.sentToEmail
          ? "novo código gerado e enviado para " + d.sentToEmail
          : "novo código gerado. Guarde agora: ele não aparece de novo."];
        // campos novos do backend, tolerantes à ausência
        if (typeof d.sessoesRevogadas === "number") {
          partes.push(d.sessoesRevogadas > 0
            ? `${d.sessoesRevogadas} sessão(ões) antiga(s) revogada(s); entre de novo com o código novo.`
            : "Nenhuma sessão antiga para revogar.");
        } else if (d.sessoesRevogadas === true) {
          partes.push("Sessões antigas revogadas; entre de novo com o código novo.");
        } else if (d.sessoesRevogadas === false || d.revogacaoParcial) {
          partes.push("Aviso: nem todas as sessões antigas puderam ser revogadas. Se desconfiar de acesso indevido, fale com o suporte.");
        }
        if (typeof d.aviso === "string" && d.aviso) partes.push(d.aviso);
        setSaved(partes.join(" "));
      } else {
        setErro(d?.error || "Não foi possível gerar um novo código.");
        if (d?.error && /verifique seu e-mail/i.test(d.error)) setVerificado(false);
      }
    } catch (e) {
      setErro(mensagemErroRede(e));
    } finally {
      setCodeBusy(false);
    }
  }

  async function copiarNovoCodigo() {
    try {
      await navigator.clipboard.writeText(myCode);
      setCodigoCopiado(true);
      setTimeout(() => setCodigoCopiado(false), 2500);
    } catch {
      setErro("Não foi possível copiar automaticamente. Anote o código manualmente.");
    }
  }

  /** Salva o e-mail de recuperacao e dispara o codigo de verificacao de 8 digitos. */
  async function salvarEmail() {
    if (busy || !/.+@.+\..+/.test(email)) return;
    setBusy(true); setSaved(""); setErro("");
    try {
      const s = await getSession();
      const d = await contaAuth("recovery-email", { email: email.trim().toLowerCase() }, s?.access_token ?? null);
      if (d?.ok) {
        setVerificado(false);
        setCodigoEnviado(true);
        guardarVerifPendente(email.trim().toLowerCase());
        setSaved(d.aviso || "Código enviado. Verifique sua caixa de entrada.");
      } else {
        setErro(d?.error || "Não foi possível salvar o e-mail.");
      }
    } catch (e) {
      setErro(mensagemErroRede(e));
    } finally {
      setBusy(false);
    }
  }

  /** Confirma o codigo de 8 digitos e marca o e-mail como verificado. */
  async function confirmarCodigo() {
    if (verificando || code8.length !== 8) return;
    setVerificando(true); setErro(""); setSaved("");
    try {
      const s = await getSession();
      const d = await contaAuth("recovery-email-verify", { code: code8 }, s?.access_token ?? null);
      if (d?.ok && d.verified) {
        setVerificado(true);
        setCodigoEnviado(false);
        setCode8("");
        limparVerifPendente();
        setSaved("e-mail verificado — recuperação por e-mail liberada");
      } else {
        setErro(d?.error || "Código inválido.");
        if (/expirad|limite de tentativas/i.test(d?.error || "")) limparVerifPendente();
      }
    } catch (e) {
      setErro(mensagemErroRede(e));
    } finally {
      setVerificando(false);
    }
  }

  async function carregarChaves() {
    try {
      const s = await getSession();
      if (!s?.access_token) { setChaves([]); return; }
      const d = await contaAuth("apikey-list", {}, s.access_token);
      if (d?.ok) setChaves(d.chaves ?? []);
      else { setChaves([]); setChaveErro(d?.error || "Não consegui listar suas chaves."); }
    } catch (e) {
      setChaves([]); setChaveErro(mensagemErroRede(e));
    }
  }

  async function gerarChave() {
    if (chaveBusy) return;
    setChaveBusy(true); setChaveErro(""); setChaveMsg(""); setChaveNova("");
    try {
      const s = await getSession();
      const d = await contaAuth("apikey-new", { nome: chaveNome.trim() || "chave" }, s?.access_token ?? null);
      if (d?.ok && d.chave) {
        setChaveNova(d.chave);
        setChaveNome("");
        setChaveMsg(d.aviso || "Guarde agora: ela não aparece de novo.");
        carregarChaves();
      } else {
        setChaveErro(d?.error || "Não consegui criar a chave.");
      }
    } catch (e) {
      setChaveErro(mensagemErroRede(e));
    } finally {
      setChaveBusy(false);
    }
  }

  async function revogarChave(id) {
    if (chaveBusy) return;
    setChaveBusy(true); setChaveErro(""); setChaveMsg("");
    try {
      const s = await getSession();
      const d = await contaAuth("apikey-revoke", { id }, s?.access_token ?? null);
      if (d?.ok) { setChaveMsg("chave revogada"); carregarChaves(); }
      else setChaveErro(d?.error || "Não consegui revogar a chave.");
    } catch (e) {
      setChaveErro(mensagemErroRede(e));
    } finally {
      setChaveBusy(false);
    }
  }

  useEffect(() => {
    if (tab === "api" && user && chaves === null) carregarChaves();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, user]);

  async function sair() {
    try { await contaAuth("logout"); } catch { /* sessão por JWT não usa token opaco */ }
    try { await supabase.auth.signOut(); } catch { /* segue para a home mesmo assim */ }
    navigate("/", { replace: true });
  }

  if (!user && !guest) return <div className="pro-modal-wrap"><p className="hint">carregando…</p></div>;
  const desde = user ? new Date(user.created_at).toLocaleDateString("pt-BR") : "";

  return (
    <div className="pro-modal-wrap">
      <div className="pro-modal">
        <button className="pro-close" onClick={() => navigate("/")} aria-label="Fechar">✕</button>

        <div className="pro-head">
          <div className="pro-badge">{user ? (user.email ? user.email[0].toUpperCase() : "S") : "?"}</div>
          <h2>Conta FREE</h2>
          <small>Plano gratuito</small>
        </div>

        <div className="pro-tabs" role="tablist">
          <button className={"pro-tab" + (tab === "conta" ? " on" : "")} onClick={() => setTab("conta")}>👤 Conta</button>
          <button className={"pro-tab" + (tab === "seguranca" ? " on" : "")} onClick={() => setTab("seguranca")}>🛡 Segurança</button>
          <button className={"pro-tab" + (tab === "api" ? " on" : "")} onClick={() => setTab("api")}>🔑 API</button>
          <button className={"pro-tab" + (tab === "assinatura" ? " on" : "")} onClick={() => setTab("assinatura")}>✦ Assinatura</button>
        </div>

        {tab === "conta" && (
          <div className="pro-body">
            {avisoRecuperacao && <p className="aviso-ok" role="status">{avisoRecuperacao}</p>}
            {guest && <p className="hint">Entre na sua conta para ver seus dados.</p>}
            {guest && <Link to="/login" className="pro-btn green" style={{ textAlign: "center" }}>ENTRAR</Link>}
            {user && (
            <>
              <label className="pro-lbl">APELIDO</label>
              <div className="nick-box">
                <input value={nick} onChange={(e) => setNick(e.target.value)} placeholder="Definir apelido" aria-label="Apelido" maxLength={40} />
                <small>A IA vai te chamar pelo nome</small>
                <button type="button" className="pro-btn" onClick={salvarNick} disabled={nickBusy}>{nickBusy ? "salvando…" : "salvar apelido"}</button>
                {nickMsg && <small className="nick-msg">{nickMsg}</small>}
              </div>

              <label className="pro-lbl green">CÓDIGO DE ACESSO</label>
              <div className="code-box">
                {myCode ? (
                  <>
                    <b className="code-digits">{myCode.replace(/(\d{4})(?=\d)/g, "$1 ")}</b>
                    <small>Use este código para fazer login. Anote: ele não aparece de novo.</small>
                    <button type="button" className="pro-btn green-outline" onClick={copiarNovoCodigo}>{codigoCopiado ? "✓ Código copiado" : "⧉ Copiar código"}</button>
                  </>
                ) : (
                  <>
                    {confirmandoNovoCodigo ? (
                      <>
                        <small>
                          Gerar um código novo <b>revoga o código antigo e encerra as sessões</b> abertas.
                          Você precisará entrar de novo com o código novo — guarde-o assim que ele aparecer.
                        </small>
                        <button type="button" className="pro-btn danger" onClick={gerarNovoCodigo} disabled={codeBusy}>{codeBusy ? "GERANDO…" : "SIM, REVOGAR E GERAR NOVO"}</button>
                        <button type="button" className="pro-btn" onClick={() => setConfirmandoNovoCodigo(false)} disabled={codeBusy}>cancelar</button>
                      </>
                    ) : (
                      <button type="button" className="pro-btn green-outline" onClick={() => setConfirmandoNovoCodigo(true)} disabled={codeBusy || verificado !== true}>gerar novo código</button>
                    )}
                    {verificado !== true && <small>Verifique o e-mail de recuperação abaixo antes de gerar um código novo.</small>}
                  </>
                )}
              </div>
            </>
          )}
          {user && <div className="pro-row"><span>Membro desde</span><b>{desde}</b></div>}
            {user && <div className="pro-row"><span>Identidade</span><b>{user.id.slice(0, 8)}</b></div>}
            {user && <label className="code-label">EMAIL DE RECUPERAÇÃO</label>}
            {user && (
              <div className="nick-box">
                <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="email@exemplo.com" aria-label="Email de recuperação" autoComplete="email" />
                <small>Recebe o código de verificação e o seu código de acesso.</small>
                <button type="button" className="pro-btn" onClick={salvarEmail} disabled={busy}>{busy ? "ENVIANDO…" : "SALVAR E ENVIAR CÓDIGO"}</button>
              </div>
            )}
            {user && verificado === true && <p className="aviso-ok" role="status">✓ e-mail verificado — recuperação por e-mail ativa</p>}
            {user && verificado === false && !codigoEnviado && <p className="hint">e-mail salvo, aguardando verificação</p>}
            {user && codigoEnviado && (
              <div className="code-box">
                <small>Digite o código de 8 dígitos que chegou no e-mail</small>
                <input
                  value={code8}
                  onChange={(e) => setCode8(e.target.value.replace(/\D/g, "").slice(0, 8))}
                  inputMode="numeric"
                  maxLength={8}
                  placeholder="00000000"
                  aria-label="Código de verificação de 8 dígitos"
                  style={{ letterSpacing: "6px", textAlign: "center" }}
                />
                <button type="button" className="pro-btn green-outline" onClick={confirmarCodigo} disabled={verificando || code8.length !== 8}>
                  {verificando ? "CONFERINDO…" : "CONFIRMAR CÓDIGO"}
                </button>
                <small>O código expira em 15 minutos e aceita 5 tentativas.</small>
              </div>
            )}
            {saved && <p className="aviso-ok" role="status">// {saved}</p>}
            {erro && <p className="erro" role="alert">{erro}</p>}
            <p className="hint">Seu código de 12 dígitos é a única chave da conta. Guarde-o.</p>
            {user && <button className="pro-btn danger" onClick={sair}>SAIR DA CONTA</button>}
          </div>
        )}

        {tab === "seguranca" && (
          <div className="pro-body">
            {guest && <p className="hint">Sessão e segurança ficam visíveis após entrar. Autenticação por código de 12 dígitos, sem senha.</p>}
            {guest && <Link to="/login" className="pro-btn green" style={{ textAlign: "center" }}>ENTRAR</Link>}
            {user && <div className="pro-row"><span>Sessão</span><b>ativa (persistente)</b></div>}
            {user && <div className="pro-row"><span>Autenticação</span><b>código de 12 dígitos</b></div>}
            {user && <div className="pro-row"><span>E-mail de recuperação</span><b>{verificado === true ? "verificado" : verificado === false ? "não verificado" : "—"}</b></div>}
            {user && <div className="pro-row"><span>Limite de tentativas</span><b>10 por hora</b></div>}
            <p className="hint">Sem senha: a conta é acessada apenas pelo seu código. Sessão expira conforme a política do Supabase.</p>
            {user && verificado !== true && <p className="hint">Gerar um novo código só é possível com o e-mail de recuperação verificado.</p>}
            {user && <button className="pro-btn danger" onClick={sair}>ENCERRAR SESSÃO</button>}
          </div>
        )}

        {tab === "api" && (
          <div className="pro-body">
            {guest && <p className="hint">Entre na conta para criar chaves de API.</p>}
            {guest && <Link to="/login" className="pro-btn green" style={{ textAlign: "center" }}>ENTRAR</Link>}
            {user && (
              <>
                <label className="pro-lbl green">NOVA CHAVE</label>
                <div className="nick-box">
                  <input value={chaveNome} onChange={(e) => setChaveNome(e.target.value)} placeholder="nome da chave (ex: meu script)" aria-label="Nome da chave de API" maxLength={60} />
                  <small>Usada no /api e no /mcp com o header x-api-key. A chave aparece uma vez só.</small>
                  <button type="button" className="pro-btn green-outline" onClick={gerarChave} disabled={chaveBusy}>{chaveBusy ? "GERANDO…" : "GERAR CHAVE"}</button>
                </div>
                {chaveNova && (
                  <div className="code-box">
                    <b className="code-digits" style={{ fontSize: "13px", letterSpacing: "1px", wordBreak: "break-all" }}>{chaveNova}</b>
                    <small>{chaveMsg}</small>
                    <button type="button" className="pro-btn" onClick={() => navigator.clipboard?.writeText(chaveNova)}>⧉ Copiar chave</button>
                  </div>
                )}
                {!chaveNova && chaveMsg && <p className="aviso-ok" role="status">// {chaveMsg}</p>}
                {chaveErro && <p className="erro" role="alert">{chaveErro}</p>}

                <label className="pro-lbl">SUAS CHAVES</label>
                {chaves === null && <p className="hint">carregando…</p>}
                {chaves && chaves.length === 0 && <p className="hint">Nenhuma chave ainda. Gere a primeira acima.</p>}
                {chaves && chaves.map((k) => (
                  <div className="pro-row" key={k.id} style={{ alignItems: "center", gap: "8px" }}>
                    <span>
                      <b>{k.name}</b> <code style={{ fontSize: "11px" }}>{k.prefix}…</code>
                      <br />
                      <small className="hint">{k.calls ?? 0} chamadas{k.last_used ? " · último uso " + new Date(k.last_used).toLocaleDateString("pt-BR") : ""}</small>
                    </span>
                    {k.revoked ? (
                      <b className="hint">revogada</b>
                    ) : (
                      <button type="button" className="pro-btn danger" style={{ width: "auto", padding: "6px 10px", fontSize: "11px" }} onClick={() => revogarChave(k.id)} disabled={chaveBusy}>revogar</button>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
        )}

        {tab === "assinatura" && (
          <div className="pro-body">
            <div className="pro-cta">
              <b>Seja PRO</b>
              <small>Desbloqueie todo o potencial</small>
            </div>
            <ul className="pro-list">
              <li><span className="check">✓</span> Mensagens ilimitadas</li>
              <li><span className="check">✓</span> Geração de imagens com IA</li>
              <li><span className="check">✓</span> 4.5 MAX com pesquisa profunda</li>
              <li><span className="check">✓</span> Memória da IA</li>
            </ul>
            <button className="pro-btn green" onClick={() => setProMsg("Pagamentos ainda não configurados neste projeto. Enquanto isso, tudo o que está na lista que já funciona (memória da IA, histórico) está ativo na sua conta.")}>ASSINAR PRO</button>
            {proMsg && <p className="hint">{proMsg}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
