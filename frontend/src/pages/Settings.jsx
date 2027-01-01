import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import AuthShell from "../components/AuthShell.jsx";
import { getSession, supabase } from "../lib.js";
import { MODOS_INTELIGENCIA, lerModoInteligencia, salvarModoInteligencia } from "../inteligencia.js";
import { gravarLocal } from "../consentimento.js";
import Dropdown, { SecaoDropdown } from "../components/Dropdown.jsx";
import "./Settings.css";

/** /settings — preferências reais persistidas no servidor (user_settings). */
export default function Settings() {
  const navigate = useNavigate();
  const [theme, setTheme] = useState("black");
  const [notifs, setNotifs] = useState(true);
  const [status, setStatus] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [inteligencia, setInteligencia] = useState(() => lerModoInteligencia());

  useEffect(() => {
    getSession().then(async (session) => {
      if (!session) { navigate("/login", { replace: true }); return; }
      const current = document.documentElement.dataset.theme || "black";
      setTheme(current);
      const { data } = await supabase.from("user_settings").select("notifications_enabled").eq("user_id", session.user.id).maybeSingle();
      if (data) setNotifs(data.notifications_enabled ?? true);
      setLoaded(true);
    });
  }, [navigate]);

  async function persist(patch) {
    const session = await getSession();
    if (!session) return;
    setStatus("salvando…");
    const { error } = await supabase.from("user_settings").upsert({
      user_id: session.user.id,
      ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
      ...(patch.notifications_enabled !== undefined ? { notifications_enabled: patch.notifications_enabled } : {}),
      updated_at: new Date().toISOString(),
    });
    setStatus(error ? "Falha ao salvar: " + error.message : "// salvo no servidor");
  }

  function trocarTema(next) {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    gravarLocal("skynet-theme-bg", next);
    persist({ theme: next });
  }

  if (!loaded) {
    return <AuthShell title="CONFIGURAÇÕES" links={<Link to="/">VOLTAR AO CHAT</Link>}><p className="hint">carregando…</p></AuthShell>;
  }

  return (
    <AuthShell title="CONFIGURAÇÕES" links={<Link to="/">VOLTAR AO CHAT</Link>}>
      <div className="config-secoes">
        <SecaoDropdown titulo="Geral" abertoInicial>
          <label className="config-linha">
            <span className="config-rotulo">Tema de fundo</span>
            <Dropdown className="config-dd" ariaLabel="Tema de fundo" value={theme} onChange={trocarTema}
              opcoes={[{ value: "black", label: "Escuro" }, { value: "white", label: "Claro" }]} />
          </label>
          <label className="config-linha">
            <span className="config-rotulo">Notificações</span>
            <Dropdown className="config-dd" ariaLabel="Notificações" value={notifs ? "on" : "off"}
              onChange={(v) => { const on = v === "on"; setNotifs(on); persist({ notifications_enabled: on }); }}
              opcoes={[{ value: "on", label: "Ativadas" }, { value: "off", label: "Desativadas" }]} />
          </label>
        </SecaoDropdown>

        <SecaoDropdown titulo="Inteligência">
          <label className="config-linha">
            <span className="config-rotulo">Modo</span>
            <Dropdown className="config-dd" ariaLabel="Modo de inteligência" value={inteligencia}
              onChange={(v) => setInteligencia(salvarModoInteligencia(v))}
              opcoes={MODOS_INTELIGENCIA.map((m) => ({ value: m.id, label: m.rotulo, desc: m.desc }))} />
          </label>
          <p className="hint config-dica">A preferência vale para o chat neste navegador e é enviada ao servidor a cada pedido.</p>
        </SecaoDropdown>

        <SecaoDropdown titulo="Conta e painel">
          <Link className="drawer-item plain" to="/account"><span className="di-title">Minha conta</span></Link>
          <Link className="drawer-item plain" to="/dashboard"><span className="di-title">Meu painel</span></Link>
          <Link className="drawer-item plain" to="/permissoes"><span className="di-title">Permissões do agente</span></Link>
        </SecaoDropdown>
        <SecaoDropdown titulo="Privacidade e ajuda">
          <Link className="drawer-item plain" to="/privacidade"><span className="di-title">Privacidade</span></Link>
          <Link className="drawer-item plain" to="/cookies"><span className="di-title">Cookies</span></Link>
          <Link className="drawer-item plain" to="/terms"><span className="di-title">Termos</span></Link>
        </SecaoDropdown>
      </div>
      {status && <p className="hint config-status">{status}</p>}
      <p className="hint config-status">Preferências salvas no servidor e sincronizadas entre dispositivos.</p>
    </AuthShell>
  );
}
