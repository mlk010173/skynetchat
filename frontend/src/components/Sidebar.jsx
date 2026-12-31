import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  IconBell, IconBook, IconBrain, IconChat, IconClose, IconCode, IconEdit, IconFolder,
  IconGift, IconGlobe, IconHistory, IconImage, IconInstagram, IconLife, IconMail, IconMoney,
  IconPlug, IconServer, IconTheme, IconUser, IconUsers, IconZap,
  IconSpark, IconWrench, IconClock, IconDatabase,
} from "./Icons.jsx";
import { api, contaAuth, getSession } from "../lib.js";
import { gravarLocal } from "../consentimento.js";
import { ITENS_AVANCADOS, estadoAvancado, rotuloAvancado } from "../plano-ui.js";
import {
  atualizarConversa, excluirConversa, normalizarConversas,
  organizarConversas, pastasDasConversas,
} from "../conversas.js";
// Painéis pesados da gaveta: só baixam quando a view deles abre.
const AutomationsPanel = lazy(() => import("./AutomationsPanel.jsx"));
const MemoriaPanel = lazy(() => import("./MemoriaPanel.jsx"));

const GRUPOS = [
  { titulo: "Conversas", itens: ["Novo chat", "Histórico de conversas", "Prompts", "Arquivo"] },
  { titulo: "Agente", itens: ["Computador", "Inspecionar", "Codex", "Ferramentas do Agente", "Permissões"] },
  { titulo: "Criar", itens: ["Imagens", "Widgets", "Devtool"] },
  { titulo: "Dados e memória", itens: ["Memória", "CRM", "Lembretes"] },
  { titulo: "Conexões", itens: ["Integrações", "Automações", "E-mail"] },
  { titulo: "Ajuda", itens: ["Conheça o SKYNETchat", "Atualizações", "Suporte"] },
];

const items = [
  { label: "Novo chat", desc: "Inicie uma conversa do zero", icon: IconEdit },
  { label: "Histórico de conversas", desc: "Revise chats anteriores salvos", icon: IconHistory },
  { label: "Imagens", desc: "Gere imagens sob demanda com IA", icon: IconImage },
  { label: "Prompts", desc: "Diretrizes e prompts estruturados", icon: IconChat },
  { label: "Computador", tag: "PRO", desc: "Navegador real com tela ao vivo (PRO/dev/admin; free não inclui)", icon: IconServer },
  { label: "Inspecionar", tag: "PRO", desc: "DOM, console, rede e desempenho da página (PRO/dev/admin)", icon: IconCode },
  { label: "Codex", tag: "PRO", desc: "Terminal e sandbox (PRO/dev/admin; free não inclui)", icon: IconCode },
  { label: "Widgets", tag: "MODULAR", desc: "Painel extensível de widgets", icon: IconSpark },
  { label: "Ferramentas do Agente", desc: "Teste ao vivo das capacidades do modelo", icon: IconBrain },
  { label: "CRM", desc: "Contatos, pipeline e atividades", icon: IconUsers },
  { label: "Lembretes", desc: "Compromissos autônomos salvos", icon: IconBell },
  { label: "Devtool", desc: "JSON, base64, hash, JWT e conversões", icon: IconWrench },
  { label: "Permissões", desc: "Autorize as ações executadas pelo SKYNET", icon: IconServer },
  { label: "Integrações", tag: "REAL", desc: "Central de integrações e conexões ativas", icon: IconPlug },
  { label: "Automações", tag: "REAL", desc: "Rotinas agendadas e triggers no banco", icon: IconZap },
  { label: "E-mail", tag: "REAL", desc: "Painel de E-mail via Gmail API", icon: IconMail },
  { label: "Memória", tag: "REAL", desc: "Painel de Memória de Longo Prazo", icon: IconDatabase },
  { label: "Arquivo", desc: "Dossiês guardados com fontes e trechos", icon: IconFolder },
  { label: "Conheça o SKYNETchat", desc: "Arquitetura e funcionamento", icon: IconBook },
  { label: "Atualizações", desc: "Novidades e melhorias recentes", icon: IconClock },
  { label: "Suporte", desc: "Dúvidas e canal de suporte", icon: IconLife },
];

/** Drawer lateral: interface do site real com backend próprio. */
export default function Sidebar({ open, onClose, active, onSelect, logged, onLogout, say, onOpenConv, onDeleteConv, draftFill, compacta = false, onAlternarCompacta }) {
  const navigate = useNavigate();
  const [view, setView] = useState("menu");
  const [supMsg, setSupMsg] = useState("");
  const [supEmail, setSupEmail] = useState("");
  const [supBusy, setSupBusy] = useState(false);
  const [supOk, setSupOk] = useState("");
  const [supErro, setSupErro] = useState("");
  const [busca, setBusca] = useState("");
  const [fechados, setFechados] = useState(() => {
    try { return JSON.parse(localStorage.getItem("skynet-menu-fechados") || "[]"); } catch { return []; }
  });
  const gaveta = useRef(null);
  // >=1080px a sidebar e rail fixo visivel (sistema.css); tratá-la como
  // drawer fechado deixava o rail visivel porem inert/aria-hidden.
  const [desktop, setDesktop] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(min-width: 1080px)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1080px)");
    const aoMudar = (e) => setDesktop(e.matches);
    mq.addEventListener("change", aoMudar);
    return () => mq.removeEventListener("change", aoMudar);
  }, []);
  const modal = open && !desktop;
  const quemAbriu = useRef(null);
  const alternarGrupo = (t) => setFechados((atual) => {
    const novo = atual.includes(t) ? atual.filter((x) => x !== t) : [...atual, t];
    gravarLocal("skynet-menu-fechados", JSON.stringify(novo));
    return novo;
  });

  // acessibilidade do drawer: Esc fecha, foco entra ao abrir, Tab fica preso, foco volta ao fechar
  useEffect(() => {
    if (!modal) return undefined;
    quemAbriu.current = document.activeElement;
    const el = gaveta.current;
    const alvos = () => [...(el?.querySelectorAll('button:not([disabled]), a[href], input, textarea, [tabindex]:not([tabindex="-1"])') ?? [])].filter((n) => n.offsetParent !== null);
    const t = setTimeout(() => (el?.querySelector(".dl-busca") ?? alvos()[0])?.focus(), 60);
    const tecla = (e) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key !== "Tab") return;
      const lista = alvos();
      if (!lista.length) return;
      const primeiro = lista[0], ultimo = lista[lista.length - 1];
      if (e.shiftKey && document.activeElement === primeiro) { e.preventDefault(); ultimo.focus(); }
      else if (!e.shiftKey && document.activeElement === ultimo) { e.preventDefault(); primeiro.focus(); }
    };
    document.addEventListener("keydown", tecla);
    return () => {
      clearTimeout(t);
      document.removeEventListener("keydown", tecla);
      quemAbriu.current?.focus?.();
    };
  }, [modal, onClose]);
  // Plano real da conta (tier/role do backend, mesma fonte de /account):
  // Computador/Inspecionar/Codex são PRO/dev/admin e o free recebe 403
  // plano_sem_acesso — a sidebar rotula/desabilita em vez de prometer.
  // null = ainda não confirmado (carregando/erro): não desabilita ninguém.
  const [plano, setPlano] = useState(null);
  useEffect(() => {
    if (!logged) { setPlano(null); return undefined; }
    let vivo = true;
    (async () => {
      const sessao = await getSession().catch(() => null);
      if (!sessao?.access_token) return;
      const d = await contaAuth("session", {}, sessao.access_token).catch(() => null);
      if (vivo && d?.ok && d.user) {
        setPlano({ tier: String(d.user.tier ?? "free"), role: String(d.user.role ?? "user") });
      }
    })();
    return () => { vivo = false; };
  }, [logged]);
  const acessoAvancado = estadoAvancado({ logged, plano });
  const [convs, setConvs] = useState([]);
  const [buscaConv, setBuscaConv] = useState("");
  const [histEstado, setHistEstado] = useState("ocioso"); // ocioso|carregando|erro
  const [confirmandoExcluir, setConfirmandoExcluir] = useState(null);
  const [excluindoId, setExcluindoId] = useState(null);
  const [erroExcluir, setErroExcluir] = useState("");
  // organização do histórico: visão, pasta, edição inline (renomear/pasta)
  const [visaoHist, setVisaoHist] = useState("todas"); // todas|fixadas|arquivadas
  const [pastaHist, setPastaHist] = useState(null);
  const [editandoConv, setEditandoConv] = useState(null); // { id, campo: "title"|"pasta", valor }
  const [atualizandoId, setAtualizandoId] = useState(null);
  const [organizacaoDisponivel, setOrganizacaoDisponivel] = useState(true);

  // Estados do E-mail
  const [emailSubView, setEmailSubView] = useState("list"); // list, read, draft
  const [emailList, setEmailList] = useState([]);
  const [emailSearch, setEmailSearch] = useState("");
  const [emailLoading, setEmailLoading] = useState(false);
  const [emailStateMsg, setEmailStateMsg] = useState("");
  const [selectedEmail, setSelectedEmail] = useState(null);

  const [draftTo, setDraftTo] = useState("");
  const [draftSubject, setDraftSubject] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [draftId, setDraftId] = useState(null);
  const [draftStatus, setDraftStatus] = useState("");
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [sending, setSending] = useState(false);

  const loadEmails = useCallback(async (query = "") => {
    if (!logged) return;
    setEmailLoading(true);
    setEmailStateMsg("");
    try {
      const data = await api("email", {
        method: "POST",
        body: { action: query ? "search" : "list", q: query }
      });
      if (data.estado === "token_expirado") {
        setEmailStateMsg("token_expirado");
        setEmailList([]);
      } else if (data.estado === "pendente_configuracao") {
        setEmailStateMsg("pendente_configuracao");
        setEmailList([]);
      } else if (data.ok && Array.isArray(data.messages)) {
        setEmailList(data.messages);
      } else {
        setEmailStateMsg(data.error || "Erro ao carregar e-mails.");
      }
    } catch (err) {
      setEmailStateMsg(String(err?.message || err));
    } finally {
      setEmailLoading(false);
    }
  }, [logged]);

  useEffect(() => {
    if (view === "email" && emailSubView === "list") {
      loadEmails(emailSearch);
    }
  }, [view, emailSubView, loadEmails]);

  const readEmail = async (msgId) => {
    setEmailLoading(true);
    try {
      const data = await api("email", {
        method: "POST",
        body: { action: "read", id: msgId }
      });
      if (data.estado === "token_expirado") {
        setEmailStateMsg("token_expirado");
      } else if (data.ok) {
        setSelectedEmail(data);
        setEmailSubView("read");
      } else {
        alert(data.error || "Erro ao ler e-mail.");
      }
    } catch (err) {
      alert(String(err?.message || err));
    } finally {
      setEmailLoading(false);
    }
  };

  const handleCreateDraft = async (e) => {
    if (e) e.preventDefault();
    if (!draftTo.trim()) return;
    setDraftStatus("Criando rascunho...");
    try {
      const data = await api("email", {
        method: "POST",
        body: { action: "draft", to: draftTo, subject: draftSubject, body: draftBody }
      });
      if (data.estado === "token_expirado") {
        setDraftStatus("Token expirado.");
        setEmailStateMsg("token_expirado");
      } else if (data.ok) {
        setDraftId(data.id);
        setDraftStatus("Rascunho criado com sucesso! ID: " + data.id);
      } else {
        setDraftStatus("Erro: " + (data.error || "Falha ao criar rascunho"));
      }
    } catch (err) {
      setDraftStatus("Erro: " + String(err?.message || err));
    }
  };

  const handleSendDraftClick = async () => {
    if (!draftTo.trim()) {
      alert("Informe o destinatário para enviar o e-mail.");
      return;
    }
    if (!draftId) {
      setDraftStatus("Salvando rascunho antes de enviar...");
      try {
        const data = await api("email", {
          method: "POST",
          body: { action: "draft", to: draftTo, subject: draftSubject, body: draftBody }
        });
        if (data.ok) {
          setDraftId(data.id);
          setShowConfirmModal(true);
        } else {
          alert(data.error || "Falha ao salvar rascunho.");
        }
      } catch (err) {
        alert(String(err?.message || err));
      }
    } else {
      setShowConfirmModal(true);
    }
  };

  const confirmSend = async () => {
    if (!draftId) return;
    setSending(true);
    try {
      const data = await api("email", {
        method: "POST",
        body: { action: "send", id: draftId }
      });
      if (data.ok) {
        alert("E-mail enviado com sucesso!");
        setShowConfirmModal(false);
        setDraftTo("");
        setDraftSubject("");
        setDraftBody("");
        setDraftId(null);
        setDraftStatus("");
        setEmailSubView("list");
        loadEmails(emailSearch);
      } else {
        alert(data.error || "Erro ao enviar e-mail.");
      }
    } catch (err) {
      alert(String(err?.message || err));
    } finally {
      setSending(false);
    }
  };

  // Estados do Terminal
  const [termCmd, setTermCmd] = useState("ls");
  const [termStatus, setTermStatus] = useState("idle"); // idle, executando, concluido, erro
  const [termOutput, setTermOutput] = useState("");
  const [termMs, setTermMs] = useState(null);

  const loadConvs = useCallback(async (busca = "") => {
    if (!logged) { setConvs([]); setHistEstado("ocioso"); return; }
    setHistEstado("carregando");
    try {
      // api() manda apikey + sessão (a chamada crua antiga ia sem apikey);
      // normalizarConversas traduz o contrato {conversations:[{title}]}
      // e desambigua o genérico repetido "Nova conversa" com data/hora.
      const q = busca.trim() ? `?q=${encodeURIComponent(busca.trim().slice(0, 80))}` : "";
      const data = await api(`conversations${q}`);
      if (data?.ok) {
        setConvs(normalizarConversas(data));
        setOrganizacaoDisponivel(data.organizacaoDisponivel !== false);
        setHistEstado("ocioso");
      } else {
        setHistEstado("erro");
      }
    } catch {
      // sem conexão: mantém a lista que já está na tela e avisa o estado
      setHistEstado("erro");
    }
  }, [logged]);

  // Excluir conversa: rota existente DELETE conversations?id= (só a do
  // próprio dono). Confirmação em dois toques na própria linha; só sai
  // da lista quando o servidor confirma — erro mantém a conversa.
  const excluirConv = useCallback(async (conv) => {
    if (!conv?.id || excluindoId) return;
    setExcluindoId(conv.id);
    setErroExcluir("");
    const r = await excluirConversa(conv.id, api);
    setExcluindoId(null);
    if (r.ok) {
      setConvs((atual) => atual.filter((c) => c.id !== conv.id));
      setConfirmandoExcluir(null);
      onDeleteConv?.(conv.id);
    } else {
      setErroExcluir(r.erro);
    }
  }, [excluindoId, onDeleteConv]);

  // Fixar/arquivar/pasta/renomear: PATCH real; a lista só muda com o ok do
  // servidor (e com a conversa que ele devolve). Erro mantém tudo como está.
  const atualizarConv = useCallback(async (conv, patch) => {
    if (!conv?.id || atualizandoId) return;
    setAtualizandoId(conv.id);
    setErroExcluir("");
    const r = await atualizarConversa(conv.id, patch, api);
    setAtualizandoId(null);
    if (r.ok) {
      setOrganizacaoDisponivel(r.organizacaoDisponivel !== false);
      setConvs((atual) => atual.map((c) => (c.id === conv.id
        ? { ...c, ...(r.conversa ?? {}), ...(!r.conversa ? patch : {}),
            title: r.conversa?.title ?? patch.title ?? c.title }
        : c)));
      setEditandoConv(null);
    } else {
      setErroExcluir(r.erro);
    }
  }, [atualizandoId]);

  useEffect(() => { if (view === "history") loadConvs(); }, [view, loadConvs]);

  const abrirItem = (label) => {
    // Item avançado sem acesso: não navega para a página que só recusaria
    // (403 plano_sem_acesso); o upgrade fica visível logo abaixo do grupo.
    if (ITENS_AVANCADOS.has(label) && acessoAvancado === "bloqueado") return;
    onSelect(label);
    if (label === "Histórico de conversas") setView("history");
    else if (label === "Novo chat") onClose();
    else if (label === "Atualizações") setView("updates");
    else if (label === "Prompts") setView("prompts");
    else if (label === "Suporte") setView("support");
    else if (label === "Conheça o SKYNETchat") setView("about");
    else if (label === "Imagens") { draftFill?.("/imagem "); onClose(); }
    else if (label === "Computador") { navigate("/computador"); onClose(); }
    else if (label === "Inspecionar") { navigate("/inspecionar"); onClose(); }
    else if (label === "Codex") { navigate("/codex"); onClose(); }
    else if (label === "Widgets") { navigate("/widgets"); onClose(); }
    else if (label === "Ferramentas do Agente") { navigate("/ferramentas"); onClose(); }
    else if (label === "Integrações") { navigate("/integracoes"); onClose(); }
    else if (label === "Permissões") { navigate("/permissoes"); onClose(); }
    else if (label === "CRM") { navigate("/crm"); onClose(); }
    else if (label === "Lembretes") { navigate("/lembretes"); onClose(); }
    else if (label === "Devtool") { navigate("/devtool"); onClose(); }
    else if (label === "Arquivo") { navigate("/arquivo"); onClose(); }
    else if (label === "Automações") setView("automations");
    else if (label === "E-mail") setView("email");
    else if (label === "Memória") setView("memoria");
    else if (label !== "Fazer login") soon(label);
  };

  const soon = (label) => {
    say(`"${label}" está disponível através do menu de ferramentas.`);
    onClose();
  };

  const executarComando = async (e) => {
    if (e) e.preventDefault();
    const cmd = termCmd.trim();
    if (!cmd || termStatus === "executando") return;

    setTermStatus("executando");
    setTermOutput("");
    setTermMs(null);

    try {
      const data = await api("agent-exec", {
        method: "POST",
        body: { command: cmd },
      });

      if (data.ok) {
        setTermStatus("concluido");
        setTermOutput(data.stdout || data.stderr || "(comando executado sem saída)");
        setTermMs(data.ms ?? null);
      } else {
        setTermStatus("erro");
        setTermOutput(data.error || data.stderr || "Erro ao executar o comando.");
        setTermMs(data.ms ?? null);
      }
    } catch (err) {
      setTermStatus("erro");
      setTermOutput(String(err?.message || err));
    }
  };

  /** Envia a mensagem para o suporte de verdade (função auth v36+, ação support). */
  async function enviarSuporte() {
    const texto = supMsg.trim();
    if (supBusy || !texto) return;
    setSupBusy(true); setSupOk(""); setSupErro("");
    const sessao = await getSession();
    const d = await contaAuth("support", { message: texto, email: supEmail.trim() || undefined }, sessao?.access_token ?? null);
    setSupBusy(false);
    if (d?.ok) {
      const entregue = d.entrega === "enviado";
      setSupOk(
        entregue
          ? (d.protocolo ? "recebido · protocolo " + String(d.protocolo).slice(0, 8) : "recebido pelo suporte")
          : "mensagem registrada · o envio por e-mail ainda está pendente (domínio do suporte não verificado)",
      );
      setSupMsg("");
    } else {
      setSupErro(d?.error || "Não consegui enviar agora.");
    }
  }

  return (
    <>
      <div className={`scrim ${modal ? "show" : ""}`} onClick={onClose} />
      <aside id="skynet-sidebar" ref={gaveta} className={`drawer ${open ? "open" : ""} ${compacta && view === "menu" ? "compacta" : ""}`} aria-hidden={!open && !desktop} {...(modal ? { role: "dialog", "aria-modal": "true", "aria-label": "Menu principal" } : !open && !desktop ? { inert: "" } : { "aria-label": "Menu principal" })}>
        <div className="drawer-head">
          <div className="brand">
            <img src={`${import.meta.env.BASE_URL}skynet-logo-vermelha.png`} alt="" className="brand-logo" />
            <span>SKYNETchat</span>
          </div>
          {onAlternarCompacta && (
            <button
              type="button"
              className="icon-btn muted dl-recolher"
              onClick={onAlternarCompacta}
              aria-pressed={compacta}
              aria-label={compacta ? "Expandir menu" : "Recolher menu"}
              title={compacta ? "Expandir menu" : "Recolher menu"}
            >
              <span aria-hidden="true">{compacta ? "»" : "«"}</span>
            </button>
          )}
          <button type="button" className="icon-btn muted" onClick={onClose} aria-label="Fechar menu">
            <IconClose />
          </button>
        </div>

        {view === "menu" && (
          <>
          <div className="dl-busca-wrap">
            <input
              className="dl-busca"
              type="search"
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              placeholder="Buscar função…"
              aria-label="Buscar função no menu"
            />
          </div>

          <nav className="drawer-list">
            <button
              type="button"
              className="dl-cta"
              aria-label="Novo chat"
              title="Novo chat"
              data-rotulo="Novo chat"
              onClick={() => { onSelect("Novo chat"); onClose(); }}
            >
              <IconEdit width={18} height={18} />
              <span>Novo chat</span>
              <kbd>N</kbd>
            </button>

            {GRUPOS.map((grupo) => {
              const buscando = Boolean(busca.trim());
              const visiveis = grupo.itens
                .map((label) => items.find((i) => i.label === label))
                .filter(Boolean)
                .filter(({ label, desc }) => {
                  const q = busca.trim().toLowerCase();
                  if (!q) return true;
                  return `${label} ${desc || ""}`.toLowerCase().includes(q);
                });
              if (!visiveis.length) return null;
              return (
                <div className="dl-grupo-bloco" key={grupo.titulo}>
                  <button
                    type="button"
                    className="dl-grupo dl-grupo-btn"
                    aria-expanded={buscando || !fechados.includes(grupo.titulo)}
                    onClick={() => alternarGrupo(grupo.titulo)}
                  >
                    <span>{grupo.titulo}</span>
                    <span className="dl-seta" aria-hidden="true">▾</span>
                  </button>
                  {(buscando || !fechados.includes(grupo.titulo)) && visiveis.map(({ label, desc, tag, icon: Icon }) => {
                    const avancado = ITENS_AVANCADOS.has(label)
                      ? rotuloAvancado(label, acessoAvancado, { logged })
                      : null;
                    const bloqueado = Boolean(avancado?.bloqueado);
                    const tagFinal = avancado ? avancado.tag : tag;
                    const descFinal = avancado?.desc ?? desc;
                    return (
                    <button
                      key={label}
                      type="button"
                      className={`drawer-item ${active === label ? "active" : ""}${bloqueado ? " dl-bloqueado" : ""}`}
                      aria-label={bloqueado ? `${label} (bloqueado no seu plano)` : label}
                      aria-disabled={bloqueado || undefined}
                      disabled={bloqueado}
                      title={bloqueado ? `${label}: não incluído no plano free (PRO/dev/admin)` : label}
                      data-rotulo={label}
                      onClick={() => abrirItem(label)}
                    >
                      <Icon className="di-icon" />
                      <span className="di-text">
                        <span className="di-title">
                          {label}
                          {tagFinal && <em className="tag">{tagFinal}</em>}
                        </span>
                        {descFinal && <small>{descFinal}</small>}
                      </span>
                    </button>
                    );
                  })}
                  {grupo.titulo === "Agente" && acessoAvancado === "bloqueado" && (buscando || !fechados.includes(grupo.titulo)) && (
                    <Link
                      to={logged ? "/account?tab=assinatura" : "/login"}
                      className="drawer-item dl-upgrade"
                      aria-label={logged ? "Ver plano PRO" : "Entrar para ver o plano PRO"}
                      data-rotulo="Ver plano PRO"
                      onClick={onClose}
                    >
                      <IconZap className="di-icon" />
                      <span className="di-text">
                        <span className="di-title">Ver plano PRO</span>
                        <small>Computador, Inspecionar e Codex são PRO/dev/admin — o free não inclui</small>
                      </span>
                    </Link>
                  )}
                </div>
              );
            })}

            {busca.trim() && !items.some(({ label, desc }) => `${label} ${desc || ""}`.toLowerCase().includes(busca.trim().toLowerCase())) && (
              <p className="dl-vazio">Nada com “{busca.trim()}”. Tente imagem, codex, e-mail…</p>
            )}
          </nav>
          </>
        )}

                {view === "memoria" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar ao menu</span></span>
            </button>
            <p className="panel-title">PAINEL DE MEMÓRIA</p>
            <Suspense fallback={<div className="panel-card" role="status">Carregando…</div>}><MemoriaPanel logged={logged} /></Suspense>
          </div>
        )}

        {view === "automations" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar ao menu</span></span>
            </button>
            <p className="panel-title">CENTRAL DE AUTOMAÇÕES</p>
            <Suspense fallback={<div className="panel-card" role="status">Carregando…</div>}><AutomationsPanel logged={logged} /></Suspense>
          </div>
        )}

        {view === "terminal" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar ao menu</span></span>
            </button>
            <p className="panel-title">TERMINAL REAL</p>

            {!logged ? (
              <div className="panel-card">
                <p style={{ color: "#a3a3a3", fontSize: "13px", margin: 0 }}>
                  Requer login para acessar o Terminal Real. Por favor, entre na sua conta para executar comandos.
                </p>
              </div>
            ) : (
              <div className="panel-card">
                <form onSubmit={executarComando}>
                  <div style={{ marginBottom: "10px" }}>
                    <label style={{ fontSize: "11px", color: "#8d8d8d", display: "block", marginBottom: "4px" }}>Comando:</label>
                    <input
                      type="text"
                      value={termCmd}
                      onChange={(e) => setTermCmd(e.target.value)}
                      placeholder="Ex: ls, cat README.md, python3 --version..."
                      disabled={termStatus === "executando"}
                      style={{
                        width: "100%",
                        background: "#050505",
                        border: "1px solid #282828",
                        borderRadius: "6px",
                        padding: "8px 10px",
                        color: "#fff",
                        fontFamily: "var(--mono)",
                        fontSize: "13px",
                        boxSizing: "border-box"
                      }}
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={termStatus === "executando" || !termCmd.trim()}
                    style={{
                      width: "100%",
                      background: termStatus === "executando" ? "#444" : "var(--red)",
                      color: "#000",
                      fontWeight: "bold",
                      border: "none",
                      borderRadius: "6px",
                      padding: "8px 12px",
                      cursor: termStatus === "executando" ? "not-allowed" : "pointer",
                      fontFamily: "var(--mono)",
                      fontSize: "12px",
                      marginBottom: "12px"
                    }}
                  >
                    {termStatus === "executando" ? "Executando..." : "Executar"}
                  </button>
                </form>

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", fontSize: "12px" }}>
                  <span style={{ color: "#8d8d8d" }}>Estado:</span>
                  {termStatus === "idle" && <span style={{ color: "#666" }}>Aguardando</span>}
                  {termStatus === "executando" && <span style={{ color: "#eab308", fontWeight: "bold" }}>● Executando...</span>}
                  {termStatus === "concluido" && <span style={{ color: "#22c55e", fontWeight: "bold" }}>✓ Concluído {termMs !== null ? `(${termMs}ms)` : ""}</span>}
                  {termStatus === "erro" && <span style={{ color: "#ef4444", fontWeight: "bold" }}>✕ Erro</span>}
                </div>

                {termOutput !== "" && (
                  <div>
                    <span style={{ fontSize: "11px", color: "#8d8d8d", display: "block", marginBottom: "4px" }}>Saída:</span>
                    <pre
                      style={{
                        background: "#050505",
                        border: "1px solid #1f1f1f",
                        borderRadius: "6px",
                        padding: "10px",
                        color: termStatus === "erro" ? "#f87171" : "#a3e635",
                        fontFamily: "var(--mono)",
                        fontSize: "11px",
                        maxHeight: "220px",
                        overflowY: "auto",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-all",
                      }}
                    >
                      {termOutput}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {view === "email" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar ao menu</span></span>
            </button>
            <p className="panel-title">E-MAIL (GMAIL API)</p>

            {!logged ? (
              <div className="panel-card">
                <p style={{ color: "#a3a3a3", fontSize: "13px", margin: 0 }}>
                  Requer login para acessar o Painel de E-mail.
                </p>
              </div>
            ) : emailStateMsg === "pendente_configuracao" ? (
              <div className="panel-card">
                <p style={{ color: "#f59e0b", fontSize: "13px", margin: 0 }}>
                  Integração pendente de configuração (aguarda token GMAIL_ACCESS_TOKEN).
                </p>
              </div>
            ) : emailStateMsg === "token_expirado" ? (
              <div className="panel-card">
                <p style={{ color: "#ef4444", fontSize: "13px", margin: 0 }}>
                  Token do Gmail expirado ou inválido. Por favor, reautorize a integração.
                </p>
              </div>
            ) : (
              <div>
                <div style={{ display: "flex", gap: "6px", marginBottom: "10px" }}>
                  <button
                    type="button"
                    onClick={() => setEmailSubView("list")}
                    style={{
                      flex: 1,
                      background: emailSubView === "list" ? "var(--red)" : "#181818",
                      color: emailSubView === "list" ? "#000" : "#ccc",
                      border: "none",
                      borderRadius: "6px",
                      padding: "6px",
                      fontSize: "12px",
                      fontWeight: "bold",
                      cursor: "pointer"
                    }}
                  >
                    Entrada
                  </button>
                  <button
                    type="button"
                    onClick={() => { setEmailSubView("draft"); setDraftStatus(""); }}
                    style={{
                      flex: 1,
                      background: emailSubView === "draft" ? "var(--red)" : "#181818",
                      color: emailSubView === "draft" ? "#000" : "#ccc",
                      border: "none",
                      borderRadius: "6px",
                      padding: "6px",
                      fontSize: "12px",
                      fontWeight: "bold",
                      cursor: "pointer"
                    }}
                  >
                    Novo Rascunho
                  </button>
                </div>

                {emailSubView === "list" && (
                  <div>
                    <form onSubmit={(e) => { e.preventDefault(); loadEmails(emailSearch); }} style={{ marginBottom: "10px" }}>
                      <input
                        type="text"
                        value={emailSearch}
                        onChange={(e) => setEmailSearch(e.target.value)}
                        placeholder="Buscar por termo ou from:..."
                        style={{
                          width: "100%",
                          background: "#050505",
                          border: "1px solid #282828",
                          borderRadius: "6px",
                          padding: "6px 8px",
                          color: "#fff",
                          fontSize: "12px",
                          boxSizing: "border-box"
                        }}
                      />
                    </form>

                    {emailLoading ? (
                      <p style={{ color: "#8d8d8d", fontSize: "12px" }}>Carregando e-mails...</p>
                    ) : emailList.length === 0 ? (
                      <p style={{ color: "#8d8d8d", fontSize: "12px" }}>Nenhum e-mail encontrado.</p>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                        {emailList.map((m) => (
                          <div
                            key={m.id}
                            onClick={() => readEmail(m.id)}
                            style={{
                              background: "#0d0d0d",
                              border: "1px solid #222",
                              borderRadius: "6px",
                              padding: "8px 10px",
                              cursor: "pointer"
                            }}
                          >
                            <div style={{ fontSize: "12px", fontWeight: "bold", color: "#fff", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                              {m.from || "(Sem remetente)"}
                            </div>
                            <div style={{ fontSize: "12px", color: "#e5e5e5", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                              {m.subject || "(Sem assunto)"}
                            </div>
                            <div style={{ fontSize: "10px", color: "#666", marginTop: "2px" }}>
                              {m.date || ""}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {emailSubView === "read" && selectedEmail && (
                  <div className="panel-card">
                    <button
                      type="button"
                      onClick={() => setEmailSubView("list")}
                      style={{ background: "none", border: "none", color: "var(--red)", fontSize: "12px", cursor: "pointer", padding: 0, marginBottom: "8px" }}
                    >
                      ← Voltar à lista
                    </button>
                    <b style={{ color: "#fff", display: "block", fontSize: "13px", marginBottom: "4px" }}>{selectedEmail.subject}</b>
                    <p style={{ fontSize: "11px", color: "#8d8d8d", margin: "0 0 8px 0" }}>De: {selectedEmail.from}</p>
                    <p style={{ fontSize: "10px", color: "#666", margin: "0 0 12px 0" }}>Data: {selectedEmail.date}</p>
                    <pre style={{ background: "#050505", padding: "8px", borderRadius: "6px", border: "1px solid #222", color: "#ddd", fontSize: "11px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                      {selectedEmail.body || "(Corpo sem texto simples)"}
                    </pre>
                  </div>
                )}

                {emailSubView === "draft" && (
                  <div className="panel-card">
                    <form onSubmit={handleCreateDraft} style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      <div>
                        <label style={{ fontSize: "11px", color: "#8d8d8d", display: "block", marginBottom: "2px" }}>Para:</label>
                        <input
                          type="email"
                          value={draftTo}
                          onChange={(e) => setDraftTo(e.target.value)}
                          placeholder="destinatario@exemplo.com"
                          required
                          style={{ width: "100%", background: "#050505", border: "1px solid #282828", borderRadius: "6px", padding: "6px", color: "#fff", fontSize: "12px", boxSizing: "border-box" }}
                        />
                      </div>
                      <div>
                        <label style={{ fontSize: "11px", color: "#8d8d8d", display: "block", marginBottom: "2px" }}>Assunto:</label>
                        <input
                          type="text"
                          value={draftSubject}
                          onChange={(e) => setDraftSubject(e.target.value)}
                          placeholder="Assunto do e-mail"
                          style={{ width: "100%", background: "#050505", border: "1px solid #282828", borderRadius: "6px", padding: "6px", color: "#fff", fontSize: "12px", boxSizing: "border-box" }}
                        />
                      </div>
                      <div>
                        <label style={{ fontSize: "11px", color: "#8d8d8d", display: "block", marginBottom: "2px" }}>Mensagem:</label>
                        <textarea
                          value={draftBody}
                          onChange={(e) => setDraftBody(e.target.value)}
                          placeholder="Conteúdo da mensagem..."
                          rows={4}
                          style={{ width: "100%", background: "#050505", border: "1px solid #282828", borderRadius: "6px", padding: "6px", color: "#fff", fontSize: "12px", boxSizing: "border-box", resize: "vertical" }}
                        />
                      </div>

                      <div style={{ display: "flex", gap: "6px", marginTop: "4px" }}>
                        <button
                          type="submit"
                          style={{ flex: 1, background: "#222", color: "#fff", border: "1px solid #444", borderRadius: "6px", padding: "6px", fontSize: "12px", cursor: "pointer" }}
                        >
                          Salvar Rascunho
                        </button>
                        <button
                          type="button"
                          onClick={handleSendDraftClick}
                          style={{ flex: 1, background: "var(--red)", color: "#000", fontWeight: "bold", border: "none", borderRadius: "6px", padding: "6px", fontSize: "12px", cursor: "pointer" }}
                        >
                          Enviar
                        </button>
                      </div>
                    </form>

                    {draftStatus && (
                      <p style={{ fontSize: "11px", color: "#a3e635", marginTop: "8px", margin: "8px 0 0 0" }}>
                        {draftStatus}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {view === "history" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar ao menu</span></span>
            </button>
            <p className="panel-title">HISTÓRICO</p>
            {logged ? (
              <form
                className="hist-busca"
                onSubmit={(e) => { e.preventDefault(); loadConvs(buscaConv); }}
              >
                <input
                  value={buscaConv}
                  onChange={(e) => { setBuscaConv(e.target.value); if (!e.target.value.trim()) loadConvs(""); }}
                  placeholder="buscar no conteúdo das conversas"
                  aria-label="Buscar conversas"
                />
                <button type="submit" aria-label="Buscar">buscar</button>
              </form>
            ) : null}
            {erroExcluir && <p className="panel-msg hist-erro" role="alert">{erroExcluir}</p>}
            {logged && !organizacaoDisponivel && (
              <p className="panel-msg" role="note">
                Fixar, arquivar e pastas ainda não estão ativos no servidor; renomear e excluir funcionam.
              </p>
            )}
            {logged && convs.length > 0 && (
              <div className="hist-filtros" role="group" aria-label="Filtrar conversas">
                {[["todas", "Todas"], ["fixadas", "Fixadas"], ["arquivadas", "Arquivadas"]].map(([id, rotulo]) => (
                  <button
                    key={id}
                    type="button"
                    className={`hist-filtro${visaoHist === id && !pastaHist ? " on" : ""}`}
                    aria-pressed={visaoHist === id && !pastaHist}
                    onClick={() => { setVisaoHist(id); setPastaHist(null); }}
                  >{rotulo}</button>
                ))}
                {pastasDasConversas(convs).map((pasta) => (
                  <button
                    key={pasta}
                    type="button"
                    className={`hist-filtro${pastaHist === pasta ? " on" : ""}`}
                    aria-pressed={pastaHist === pasta}
                    onClick={() => { setPastaHist(pastaHist === pasta ? null : pasta); setVisaoHist("todas"); }}
                  >📁 {pasta}</button>
                ))}
              </div>
            )}
            {!logged ? (
              <p className="panel-msg">Faça login para ver suas conversas salvas.</p>
            ) : histEstado === "carregando" && convs.length === 0 ? (
              <p className="panel-msg" role="status">Carregando suas conversas…</p>
            ) : histEstado === "erro" && convs.length === 0 ? (
              <p className="panel-msg" role="alert">
                Não consegui carregar o histórico agora.{" "}
                <button type="button" className="hist-retry" onClick={() => loadConvs(buscaConv)}>tentar de novo</button>
              </p>
            ) : organizarConversas(convs, { visao: visaoHist, pasta: pastaHist }).length === 0 ? (
              <p className="panel-msg">{buscaConv.trim() ? `Nada encontrado para "${buscaConv.trim()}".` : visaoHist === "arquivadas" ? "Nenhuma conversa arquivada." : visaoHist === "fixadas" ? "Nenhuma conversa fixada. Toque no 📌 de uma conversa para fixar." : pastaHist ? `Nenhuma conversa na pasta "${pastaHist}".` : "Nenhuma conversa salva ainda."}</p>
            ) : (
              organizarConversas(convs, { visao: visaoHist, pasta: pastaHist }).map((c) => (
                <div key={c.id}>
                <div className="hist-item">
                  <button
                    type="button"
                    className="drawer-item hist-abrir"
                    onClick={() => { onOpenConv?.(c.id); }}
                  >
                    <IconChat className="di-icon" />
                    <span className="di-text">
                      <span className="di-title">{c.fixada ? "📌 " : ""}{c.title}</span>
                      <small>
                        {c.updated_at ? new Date(c.updated_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : ""}
                        {c.pasta ? <span className="hist-selo"> · 📁 {c.pasta}</span> : null}
                        {c.arquivada ? <span className="hist-selo"> · arquivada</span> : null}
                      </small>
                    </span>
                  </button>
                  {confirmandoExcluir === c.id ? (
                    <span className="hist-confirmar" role="group" aria-label={`Confirmar exclusão de ${c.title}`}>
                      <button
                        type="button"
                        className="hist-excluir-sim"
                        disabled={excluindoId === c.id}
                        onClick={() => excluirConv(c)}
                      >
                        {excluindoId === c.id ? "excluindo…" : "excluir"}
                      </button>
                      <button
                        type="button"
                        className="hist-excluir-nao"
                        disabled={excluindoId === c.id}
                        onClick={() => setConfirmandoExcluir(null)}
                      >
                        manter
                      </button>
                    </span>
                  ) : (
                    <span className="hist-acoes">
                      <button
                        type="button"
                        className="hist-acao"
                        disabled={atualizandoId === c.id}
                        aria-label={`${c.fixada ? "Desfixar" : "Fixar"} conversa ${c.title}`}
                        title={c.fixada ? "Desfixar" : "Fixar no topo"}
                        onClick={() => atualizarConv(c, { fixada: !c.fixada })}
                      >📌</button>
                      <button
                        type="button"
                        className="hist-acao"
                        disabled={atualizandoId === c.id}
                        aria-label={`Renomear conversa ${c.title}`}
                        title="Renomear"
                        onClick={() => setEditandoConv({ id: c.id, campo: "title", valor: c.tituloOriginal || c.title })}
                      >✏️</button>
                      <button
                        type="button"
                        className="hist-acao"
                        disabled={atualizandoId === c.id}
                        aria-label={`Mover conversa ${c.title} para uma pasta`}
                        title="Pasta"
                        onClick={() => setEditandoConv({ id: c.id, campo: "pasta", valor: c.pasta || "" })}
                      >📁</button>
                      <button
                        type="button"
                        className="hist-acao"
                        disabled={atualizandoId === c.id}
                        aria-label={`${c.arquivada ? "Desarquivar" : "Arquivar"} conversa ${c.title}`}
                        title={c.arquivada ? "Desarquivar" : "Arquivar"}
                        onClick={() => atualizarConv(c, { arquivada: !c.arquivada })}
                      >🗄️</button>
                      <button
                        type="button"
                        className="hist-excluir"
                        aria-label={`Excluir conversa ${c.title}`}
                        title="Excluir conversa"
                        onClick={() => { setErroExcluir(""); setConfirmandoExcluir(c.id); }}
                      >
                        <IconClose width={14} height={14} />
                      </button>
                    </span>
                  )}
                </div>
                {editandoConv?.id === c.id && (
                  <form
                    className="hist-editar"
                    onSubmit={(e) => {
                      e.preventDefault();
                      atualizarConv(c, editandoConv.campo === "title"
                        ? { title: editandoConv.valor }
                        : { pasta: editandoConv.valor.trim() || null });
                    }}
                  >
                    <input
                      value={editandoConv.valor}
                      autoFocus
                      aria-label={editandoConv.campo === "title" ? "Novo título da conversa" : "Nome da pasta (vazio tira da pasta)"}
                      placeholder={editandoConv.campo === "title" ? "novo título" : "nome da pasta (vazio = sem pasta)"}
                      onChange={(e) => setEditandoConv({ ...editandoConv, valor: e.target.value })}
                    />
                    <button type="submit" disabled={atualizandoId === c.id}>
                      {atualizandoId === c.id ? "salvando…" : "salvar"}
                    </button>
                    <button type="button" onClick={() => setEditandoConv(null)}>cancelar</button>
                  </form>
                )}
                </div>
              ))
            )}
            {confirmandoExcluir && (
              <p className="panel-msg hist-aviso">Excluir apaga a conversa e as mensagens dela. Não dá para desfazer.</p>
            )}
          </div>
        )}

        {view === "updates" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar</span></span>
            </button>
            <p className="panel-title">ATUALIZAÇÕES</p>
            <div className="panel-card">
              <p className="panel-date">27 DE OUTUBRO DE 2026</p>
              <div className="panel-head"><b>Central de Automações e Integrações</b></div>
              <p>Automações persistentes agendadas via pg_cron e Edge Functions no banco de dados.</p>
              <p>Estado real de cada serviço com verificação ao vivo.</p>
            </div>
          </div>
        )}

        {view === "prompts" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar</span></span>
            </button>
            <p className="panel-title">PROMPTS ÚTEIS</p>
            <div className="panel-card">
              <p>Quanto mais contexto você der, melhores serão as respostas.</p>
              <button className="prompt-btn" onClick={() => { draftFill("Explique como se eu tivesse 10 anos: "); onClose(); }}>Explique como se eu tivesse 10 anos: …</button>
              <button className="prompt-btn" onClick={() => { draftFill("Revisar e melhorar este texto: "); onClose(); }}>Revisar e melhorar este texto: …</button>
              <button className="prompt-btn" onClick={() => { draftFill("Resuma em tópicos, em português claro: "); onClose(); }}>Resuma em tópicos: …</button>
            </div>
          </div>
        )}

        {view === "support" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar</span></span>
            </button>
            <p className="panel-title">SUPORTE</p>
            <div className="panel-card">
              <div className="panel-head"><b>Suporte SKYNETchat</b></div>
              <p className="panel-msg">Escreva sua dúvida sobre conta ou acesso. A mensagem chega na caixa do suporte e você recebe a resposta no e-mail da conta.</p>
              <label className="code-label" htmlFor="sup-email">SEU E-MAIL (OPCIONAL)</label>
              <input id="sup-email" type="email" value={supEmail} onChange={(e) => setSupEmail(e.target.value)} placeholder="voce@exemplo.com" aria-label="E-mail para resposta do suporte" autoComplete="email" />
              <label className="code-label" htmlFor="sup-msg">MENSAGEM</label>
              <textarea id="sup-msg" value={supMsg} onChange={(e) => setSupMsg(e.target.value)} rows={4} maxLength={4000} placeholder="Descreva o que está acontecendo…" aria-label="Mensagem para o suporte" style={{ width: "100%", resize: "vertical" }} />
              <button type="button" className="prompt-btn" onClick={enviarSuporte} disabled={supBusy || !supMsg.trim()}>
                {supBusy ? "ENVIANDO…" : "ENVIAR MENSAGEM"}
              </button>
              {supOk && <p className="aviso-ok" role="status">// {supOk}</p>}
              {supErro && <p className="erro" role="alert">{supErro}</p>}
              <button className="prompt-btn" onClick={() => { onClose(); say("Guarde seu código de 12 dígitos: é a única chave da conta."); }}>Perdi meu código</button>
            </div>
          </div>
        )}

        {view === "about" && (
          <div className="drawer-list panel">
            <button type="button" className="drawer-item" onClick={() => setView("menu")}>
              <IconClose className="di-icon" />
              <span className="di-text"><span className="di-title">Voltar</span></span>
            </button>
            <p className="panel-title">CONHEÇA O SKYNETchat</p>
            <div className="panel-card">
              <p>O SKYNETchat é um chat de IA em português com conta própria, histórico persistente e resposta em streaming.</p>
              <p>Autenticação por código de 12 dígitos (sem senha), sessão persistente e histórico sincronizado entre dispositivos via Supabase.</p>
              <p>Sem simulações: tudo que aparece na interface está conectado ao backend real.</p>
            </div>
          </div>
        )}

        <div className="drawer-foot">
          {logged ? (
            <>
              <p className="account-line">Conta ativa · código ou e-mail e senha</p>
              <Link to="/account" className="drawer-item plain" aria-label="Acessar perfil" data-rotulo="Acessar perfil" onClick={onClose}>
                <IconUser className="di-icon" />
                <span className="di-title">Acessar perfil</span>
              </Link>
              <Link to="/dashboard" className="drawer-item plain" aria-label="Meu painel" data-rotulo="Meu painel" onClick={onClose}>
                <IconGlobe className="di-icon" />
                <span className="di-title">Meu painel</span>
              </Link>
              <Link to="/widgets" className="drawer-item plain" aria-label="Widgets" data-rotulo="Widgets" onClick={onClose}>
                <IconZap className="di-icon" />
                <span className="di-title">Widgets</span>
              </Link>
              <button type="button" className="drawer-item plain" aria-label="Sair da conta" data-rotulo="Sair da conta" onClick={() => { onClose(); onLogout(); }}>
                <IconClose className="di-icon" />
                <span className="di-title">Sair da conta</span>
              </button>
            </>
          ) : (
            <>
              <Link to="/widgets" className="drawer-item plain" aria-label="Widgets" data-rotulo="Widgets" onClick={onClose}>
                <IconZap className="di-icon" />
                <span className="di-title">Widgets</span>
              </Link>
              <Link to="/login" className="drawer-item plain" aria-label="Fazer login / Criar conta" data-rotulo="Fazer login / Criar conta" onClick={onClose}>
                <IconUser className="di-icon" />
                <span className="di-title">Fazer login / Criar conta</span>
              </Link>
            </>
          )}
        </div>
      </aside>

      {showConfirmModal && (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.8)", zIndex: 9999, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" }}>
          <div style={{ background: "#111", border: "1px solid #333", borderRadius: "8px", padding: "16px", maxWidth: "360px", width: "100%", color: "#fff" }}>
            <b style={{ display: "block", fontSize: "14px", marginBottom: "8px" }}>Confirmar envio de e-mail</b>
            <p style={{ fontSize: "12px", color: "#ccc", margin: "0 0 12px 0" }}>
              Deseja realmente enviar o e-mail para <b>{draftTo}</b> com o assunto "<b>{draftSubject || "(Sem assunto)"}</b>"?
            </p>
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => setShowConfirmModal(false)}
                disabled={sending}
                style={{ background: "#222", border: "1px solid #444", color: "#fff", borderRadius: "6px", padding: "6px 12px", fontSize: "12px", cursor: "pointer" }}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={confirmSend}
                disabled={sending}
                style={{ background: "var(--red)", border: "none", color: "#000", fontWeight: "bold", borderRadius: "6px", padding: "6px 12px", fontSize: "12px", cursor: "pointer" }}
              >
                {sending ? "Enviando..." : "Confirmar e Enviar"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
