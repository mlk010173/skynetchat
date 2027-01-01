import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { getSession, supabase, contaAuth, excluirConta } from "../lib.js";
import { CONFIRMACAO_EXCLUIR, podeExcluir } from "../excluir-conta.js";

/** /account — modal de conta: abas Conta/Segurança/Assinatura. */
export default function Account() {
  const [tab, setTab] = useState("conta");
  const [user, setUser] = useState(null);
  const [saved, setSaved] = useState("");
  const [erro, setErro] = useState("");
  const [busy, setBusy] = useState(false);
  const [proMsg, setProMsg] = useState("");
  const [plano, setPlano] = useState(null); // {tier, role} vindos do backend
  const [planoErro, setPlanoErro] = useState("");
  const [params] = useSearchParams();
  const navigate = useNavigate();

  useEffect(() => { const t=params.get("tab"); if (["conta","seguranca","api","assinatura"].includes(t)) setTab(t); }, [params]);

  useEffect(() => {
    if (tab !== "assinatura") return undefined;
    let vivo = true;
    (async () => {
      const s = await getSession();
      if (!s?.access_token) { if (vivo) setPlanoErro("Entre na sua conta para ver o plano atual."); return; }
      const d = await contaAuth("session", {}, s.access_token);
      if (!vivo) return;
      if (d?.ok && d.user) {
        setPlano({ tier: String(d.user.tier ?? "free"), role: String(d.user.role ?? "user") });
        setPlanoErro("");
      } else {
        setPlanoErro(d?.error || "Não consegui confirmar seu plano agora.");
      }
    })();
    return () => { vivo = false; };
  }, [tab]);
  const [guest, setGuest] = useState(false);
  const [nick, setNick] = useState("");
  const [nickBusy, setNickBusy] = useState(false);
  const [nickMsg, setNickMsg] = useState("");
  const [myCode, setMyCode] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);

  // --- e-mail de recuperacao com verificacao por codigo de 8 digitos ---
  // Troca segura: `emailAtual`/`verificado` só mudam após confirmar o
  // código; o e-mail novo fica em `pendenteEmail` até lá.
  const [email, setEmail] = useState("");
  const [emailAtual, setEmailAtual] = useState("");
  const [pendenteEmail, setPendenteEmail] = useState("");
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

  // --- zona de perigo: excluir a própria conta ---
  const [excluirAberto, setExcluirAberto] = useState(false);
  const [excluirTexto, setExcluirTexto] = useState("");
  const [excluirBusy, setExcluirBusy] = useState(false);
  const [excluirErro, setExcluirErro] = useState("");

  useEffect(() => {
    getSession().then((s) => {
      if (s?.user) { setUser(s.user); setNick(String(s.user.user_metadata?.nickname ?? s.user.user_metadata?.nome ?? "")); }
      else setGuest(true);
    });
  }, []);

  useEffect(() => {
    let vivo = true;
    (async () => {
      const s = await getSession();
      if (!s?.access_token) return;
      const d = await contaAuth("session", {}, s.access_token);
      if (!vivo || !d?.ok || !d.user) return;
      setEmailAtual(String(d.user.recoveryEmail ?? ""));
      setEmail(String(d.user.pendingRecoveryEmail ?? d.user.recoveryEmail ?? ""));
      if (d.user.pendingRecoveryEmail) {
        setPendenteEmail(String(d.user.pendingRecoveryEmail));
        setCodigoEnviado(true);
      }
      if (typeof d.user.recoveryEmailVerified === "boolean") setVerificado(d.user.recoveryEmailVerified);
      setPlano({ tier: String(d.user.tier ?? "free"), role: String(d.user.role ?? "user") });
    })();
    return () => { vivo = false; };
  }, [user]);

  async function salvarNick() {
    if (nickBusy) return;
    setNickBusy(true); setNickMsg("");
    const { error } = await supabase.auth.updateUser({ data: { nickname: nick.trim() } });
    setNickBusy(false);
    setNickMsg(error ? "falha ao salvar" : "// salvo — a IA vai te chamar assim");
  }

  async function gerarNovoCodigo() {
    if (codeBusy) return;
    setCodeBusy(true); setErro(""); setSaved("");
    const s = await getSession();
    const d = await contaAuth("new-code", {}, s?.access_token ?? null);
    setCodeBusy(false);
    if (d?.ok && d.newCode) {
      setMyCode(d.newCode);
      setSaved((d.sentToEmail ? "novo codigo gerado e enviado para " + d.sentToEmail : "novo codigo gerado. Guarde agora: ele nao aparece de novo." + (d.entrega ? " E-mail: " + d.entrega : "")) + (d.sessoesInvalidadas ? " Sessoes anteriores encerradas: entre de novo com o codigo novo." : ""));
    } else {
      setErro(d?.error || "Nao foi possivel gerar um novo codigo.");
      if (d?.error && /verifique seu e-mail/i.test(d.error)) setVerificado(false);
    }
  }

  /** Salva o e-mail de recuperacao e dispara o codigo de verificacao de 8 digitos. */
  async function salvarEmail() {
    if (busy || !/.+@.+\..+/.test(email)) return;
    setBusy(true); setSaved(""); setErro("");
    const s = await getSession();
    const d = await contaAuth("recovery-email", { email: email.trim().toLowerCase() }, s?.access_token ?? null);
    setBusy(false);
    if (d?.ok && d.alreadyVerified) {
      setEmailAtual(d.currentEmail || email.trim().toLowerCase());
      setVerificado(true);
      setPendenteEmail("");
      setCodigoEnviado(false);
      setSaved(d.aviso || "Este e-mail já está verificado.");
    } else if (d?.ok) {
      // NÃO desverifica o atual: ele continua valendo até a confirmação.
      setPendenteEmail(d.pendingEmail || email.trim().toLowerCase());
      if (typeof d.currentVerified === "boolean") setVerificado(d.currentVerified);
      if (d.currentEmail !== undefined) setEmailAtual(d.currentEmail || "");
      setCodigoEnviado(true);
      setSaved(d.aviso || "Codigo enviado ao e-mail novo. O atual continua valendo até confirmar.");
    } else {
      setErro(d?.error || "Nao foi possivel salvar o e-mail.");
    }
  }

  /** Confirma o codigo de 8 digitos e marca o e-mail como verificado. */
  async function confirmarCodigo() {
    if (verificando || code8.length !== 8) return;
    setVerificando(true); setErro(""); setSaved("");
    const s = await getSession();
    const d = await contaAuth("recovery-email-verify", { code: code8, email: pendenteEmail || email.trim().toLowerCase() }, s?.access_token ?? null);
    setVerificando(false);
    if (d?.ok && d.verified) {
      setVerificado(true);
      setEmailAtual(d.email || pendenteEmail);
      setEmail(d.email || pendenteEmail);
      setPendenteEmail("");
      setCodigoEnviado(false);
      setCode8("");
      setSaved("e-mail verificado — recuperacao por e-mail liberada");
    } else {
      setErro(d?.error || "Codigo invalido.");
      // Status terminais: o código digitado não confirma mais (expirou,
      // travou, não há pendência ou o e-mail pendente mudou). Limpa o
      // campo e a pendência para a tela não mandar redigitar o mesmo
      // código — o caminho é "SALVAR E ENVIAR CÓDIGO" de novo. Em
      // 'invalid'/'email_in_use'/'erro_interno' a pendência continua.
      if (["expired", "locked", "not_found", "email_changed"].includes(d?.codigo)) {
        setCode8("");
        setCodigoEnviado(false);
        setPendenteEmail("");
      }
    }
  }

  async function carregarChaves() {
    const s = await getSession();
    if (!s?.access_token) { setChaves([]); return; }
    const d = await contaAuth("apikey-list", {}, s.access_token);
    if (d?.ok) setChaves(d.chaves ?? []);
    else { setChaves([]); setChaveErro(d?.error || "Não consegui listar suas chaves."); }
  }

  async function gerarChave() {
    if (chaveBusy) return;
    setChaveBusy(true); setChaveErro(""); setChaveMsg(""); setChaveNova("");
    const s = await getSession();
    const d = await contaAuth("apikey-new", { nome: chaveNome.trim() || "chave" }, s?.access_token ?? null);
    setChaveBusy(false);
    if (d?.ok && d.chave) {
      setChaveNova(d.chave);
      setChaveNome("");
      setChaveMsg(d.aviso || "Guarde agora: ela não aparece de novo.");
      carregarChaves();
    } else {
      setChaveErro(d?.error || "Não consegui criar a chave.");
    }
  }

  async function revogarChave(id) {
    if (chaveBusy) return;
    setChaveBusy(true); setChaveErro(""); setChaveMsg("");
    const s = await getSession();
    const d = await contaAuth("apikey-revoke", { id }, s?.access_token ?? null);
    setChaveBusy(false);
    if (d?.ok) { setChaveMsg("chave revogada"); carregarChaves(); }
    else setChaveErro(d?.error || "Não consegui revogar a chave.");
  }

  useEffect(() => {
    if (tab === "api" && user && chaves === null) carregarChaves();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, user]);

  async function excluirMinhaConta() {
    if (!podeExcluir({ logado: Boolean(user), confirmacao: excluirTexto, ocupado: excluirBusy })) return;
    setExcluirBusy(true); setExcluirErro("");
    let d;
    try { d = await excluirConta(excluirTexto.trim()); }
    catch { d = { ok: false, error: "Sem conexão com o servidor. Nada foi apagado." }; }
    if (d?.ok && d.excluido) {
      // conta apagada no servidor: encerra a sessão local e volta ao início
      try { await supabase.auth.signOut(); } catch { /* sessão já não existe */ }
      navigate("/", { replace: true });
      return;
    }
    setExcluirBusy(false);
    setExcluirErro(d?.error || "Não consegui excluir a conta agora. Nada foi apagado.");
  }

  async function sair() {
    try { await contaAuth("logout"); } catch { /* sessão por JWT não usa token opaco */ }
    try { await supabase.auth.signOut(); } catch { /* AuthProvider limpa os dados locais */ }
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
          <h2>Minha conta</h2>
          <small>Plano e limites reais no painel</small>
        </div>

        <div className="pro-tabs" role="tablist">
          <button className={"pro-tab" + (tab === "conta" ? " on" : "")} onClick={() => setTab("conta")}>👤 Conta</button>
          <button className={"pro-tab" + (tab === "seguranca" ? " on" : "")} onClick={() => setTab("seguranca")}>🛡 Segurança</button>
          <button className={"pro-tab" + (tab === "api" ? " on" : "")} onClick={() => setTab("api")}>🔑 API</button>
          <button className={"pro-tab" + (tab === "assinatura" ? " on" : "")} onClick={() => setTab("assinatura")}>✦ Assinatura</button>
        </div>

        {tab === "conta" && (
          <div className="pro-body">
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
                    <button type="button" className="pro-btn green-outline" onClick={async () => { try { await navigator.clipboard.writeText(myCode); setSaved("Código copiado. Guarde num lugar seguro."); } catch { setErro("Não foi possível copiar automaticamente. Anote o código acima."); } }}>⧉ Copiar código</button>
                  </>
                ) : (
                  <>
                    <button type="button" className="pro-btn green-outline" onClick={gerarNovoCodigo} disabled={codeBusy || verificado !== true}>{codeBusy ? "…" : "gerar novo código"}</button>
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
                <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" inputMode="email" autoComplete="email" placeholder="email@exemplo.com" aria-label="Email de recuperação" autoComplete="email" />
                <small>Recebe o código de verificação e o seu código de acesso.</small>
                <button type="button" className="pro-btn" onClick={salvarEmail} disabled={busy}>{busy ? "ENVIANDO…" : "SALVAR E ENVIAR CÓDIGO"}</button>
              </div>
            )}
            {user && verificado === true && <p className="aviso-ok" role="status">✓ {emailAtual || "e-mail"} verificado — recuperação por e-mail ativa</p>}
            {user && pendenteEmail && <p className="hint">troca pendente para {pendenteEmail}: o e-mail atual continua valendo até você confirmar o código</p>}
            {user && verificado === false && !codigoEnviado && emailAtual && <p className="hint">e-mail atual aguardando verificação</p>}
            {user && codigoEnviado && (
              <div className="code-box">
                <small>Digite o código de 8 dígitos que chegou no e-mail</small>
                <input
                  value={code8}
                  onChange={(e) => setCode8(e.target.value.replace(/\D/g, "").slice(0, 8))}
                  inputMode="numeric"
                  autoComplete="one-time-code"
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
            {user && (
              <p className="hint">
                Excluir uma conversa: abra o Histórico no menu do chat e toque no ✕ da conversa.
              </p>
            )}
            {user && (
              <div className="code-box" style={{ borderColor: "rgba(255,107,107,.45)" }}>
                <b style={{ color: "#ff6b6b" }}>ZONA DE PERIGO — EXCLUIR MINHA CONTA</b>
                <small>
                  Apaga a conta e os dados dela no servidor (conversas, memórias,
                  lembretes, CRM, arquivos do sandbox e chaves de API). É irreversível:
                  não há como recuperar depois.
                </small>
                {!excluirAberto ? (
                  <button type="button" className="pro-btn danger" onClick={() => { setExcluirAberto(true); setExcluirErro(""); }}>
                    EXCLUIR MINHA CONTA
                  </button>
                ) : (
                  <>
                    <small>Para confirmar, digite <b>{CONFIRMACAO_EXCLUIR}</b> abaixo:</small>
                    <input
                      value={excluirTexto}
                      onChange={(e) => setExcluirTexto(e.target.value)}
                      placeholder={CONFIRMACAO_EXCLUIR}
                      aria-label={`Digite ${CONFIRMACAO_EXCLUIR} para confirmar a exclusão da conta`}
                      autoComplete="off"
                      style={{ textAlign: "center", letterSpacing: "3px" }}
                    />
                    <button
                      type="button"
                      className="pro-btn danger"
                      onClick={excluirMinhaConta}
                      disabled={!podeExcluir({ logado: Boolean(user), confirmacao: excluirTexto, ocupado: excluirBusy })}
                    >
                      {excluirBusy ? "EXCLUINDO…" : "EXCLUIR PARA SEMPRE"}
                    </button>
                    <button
                      type="button"
                      className="pro-btn"
                      onClick={() => { setExcluirAberto(false); setExcluirTexto(""); setExcluirErro(""); }}
                      disabled={excluirBusy}
                    >
                      CANCELAR
                    </button>
                  </>
                )}
                {excluirErro && <p className="erro" role="alert">{excluirErro}</p>}
              </div>
            )}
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
              {plano?.role === "admin" || plano?.tier === "admin" ? (
                <><b>Conta ADM</b><small>Sem limite de mensagens e com as ferramentas avançadas liberadas</small></>
              ) : plano?.tier === "pro" ? (
                <><b>Você é PRO</b><small>Plano ativo na sua conta — até 400 mensagens por dia</small></>
              ) : (
                <><b>Seja PRO</b><small>{plano ? "Você está no plano gratuito (40 mensagens por dia)" : "Desbloqueie todo o potencial"}</small></>
              )}
            </div>
            {planoErro && <p className="hint" role="alert">{planoErro}</p>}
            <ul className="pro-list">
              <li><span className="check">✓</span> Até 400 mensagens por dia</li>
              <li><span className="check">✓</span> Geração de imagens com IA</li>
              <li><span className="check">✓</span> 4.5 MAX com pesquisa profunda</li>
              <li><span className="check">✓</span> Memória da IA</li>
            </ul>
            {plano?.tier === "pro" || plano?.role === "admin" || plano?.tier === "admin" ? (
              <button className="pro-btn green" disabled>PLANO ATIVO</button>
            ) : (
              <button className="pro-btn green" onClick={() => setProMsg("Pagamentos ainda não configurados neste projeto. Enquanto isso, tudo o que está na lista que já funciona (memória da IA, histórico) está ativo na sua conta.")}>ASSINAR PRO</button>
            )}
            {proMsg && <p className="hint">{proMsg}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
