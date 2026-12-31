import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { marcaDe } from "../marca-de.js";
import ClimaHome, { RestaurarClima, useClimaHome } from "../widgets/ClimaHome.jsx";
import { chaveStorage, criarWidget, carregarWidgets, daSpec, porPalavras, salvarWidgets } from "../widgets/registry.js";
import { IconBell, IconBrain, IconChatPlus, IconChevron, IconCode, IconEdit, IconGlobe, IconImage, IconMenu, IconMic, IconMoon, IconPlus, IconSearch, IconSpark, IconStop, IconSun, IconTheme, IconTools, IconWave } from "../components/Icons.jsx";
import Sidebar from "../components/Sidebar.jsx";
import AcaoSheet, { ACOES } from "../components/AcaoSheet.jsx";

const PLACEHOLDERS = [
  "Pesquise fontes e fatos em tempo real...",
  "Escreva, depure e execute código...",
  "Automatize fluxos, envie e-mails e consulte memórias...",
  "Analise documentos e extraia dados precisos...",
  "Consulte clima, cotações e inteligência ao vivo...",
];
import { useAuth } from "../auth.jsx";
import { api, buscarModelos, buscarTools, getSession, imagemDeResposta, preaquecerAgente, setModelList, streamChatAuto, supabase } from "../lib.js";
import { responderLocal } from "../fallback.js";
import { rotuloCota } from "../plano-ui.js";
import { guardarDossie, lerArquivo, removerDossie, specDoArquivo } from "../historico.js";
import { resumoComportamento } from "../comportamento.js";
import { agentGet, askOnce, runTool } from "../lib.js";
import { ajudaComandos, parseCommand } from "../commands.js";
import { chatModels, labelFor } from "../models.js";
import {
  MODOS_INTELIGENCIA, lerModoInteligencia, normalizarCatalogo,
  payloadInteligencia, resumoFallback, resumirModelosAvancado, salvarModoInteligencia,
} from "../inteligencia.js";
import {
  cancelarPassos, ferramentasUsadas, mesclarFontes, modeloUsadoDe,
  normalizarFontes, progressoExecucao, tentativasDe, textoLegivel,
} from "../execucao.js";
import * as voz from "../voz.js";
import RichText from "../rich.jsx";
import { resumoDoArtefato, separarArtefatos } from "../artefatos-texto.js";
import { lerConfig, assinarConfig } from "../agente-config.js";
import { Logotipo, Simbolo, aplicarFavicon } from "../components/Marca.jsx";
import AcoesMensagem from "../components/AcoesMensagem.jsx";
import AnexosSheet from "../components/AnexosSheet.jsx";
import PreviaAnexos from "../components/PreviaAnexos.jsx";
import IndicadorProcesso from "../components/IndicadorProcesso.jsx";
import Traco from "../components/Traco.jsx";
import { ActivityTimeline, SourcesPanel, StreamingStatus, GenerationControls, ResponseStream } from "../components/Streaming.jsx";
import { criarGerenciador, resumoSeguro as resumoDasAtividades } from "../eventos.js";
import { AgentActivityManager, SkeletonLoader, Toasts } from "../components/agent-activity/AgentActivity.jsx";
import {
  adicionarToast, aplicarEvento as aplicarEventoAtividade, aplicarEventoAoVivo,
  estadoInicialAtividade,
  expirarToasts, removerToast,
} from "../agent-activity/atividade.js";
import { associarHistoricoMensagens, buscarHistoricoAtividade } from "../agent-activity/replay.js";
import { aplicarEvento, codigoNoDelta, encerrarTraco, grupoDoTool, linksNoTexto, tracoVazio } from "../traco.js";
import { apagarRascunho, densidadeSalva, guardarDensidade, guardarRascunho, lerRascunho } from "../habilidades.js";
import GravacaoAudio, { OndaSonora } from "../components/GravacaoAudio.jsx";
import { iniciarGravacao, duracaoLegivel } from "../gravador.js";
import { baixarArquivo, paraMarkdown } from "../habilidades.js";
import { camadaDeComportamento } from "../comportamento.js";
import { lerMemoria, memoriaParaPrompt } from "../memoria.js";
import {
  buscarMensagensConversa, criarControleGeracao, deveRestaurarConversa,
  guardarConversaAtiva, lerConversaAtiva,
} from "../conversas.js";
import { aplicarTransicao, decisaoEmCurso, destinoRetomada, estadoCartao, podeDecidir, rotuloBotaoDecisao } from "../permissao-fluxo.js";
import { atualizarMensagemImagem } from "../imagem-estado.js";
import ImagemGeracao from "../components/ImagemGeracao.jsx";
import { criarCoalescedor } from "../coalescer.js";
import { anexosParaEnvio, ehArquivoDeTexto, resumoAnexos } from "../anexos.js";
import { gravarLocal } from "../consentimento.js";
import {
  AGENTES, agentePorId, lerAgenteSelecionado, payloadAgente, salvarAgenteSelecionado,
} from "../agentes.js";

// Pesados e fora do caminho inicial: só baixam quando aparecem na tela
// (banner de cookies, paleta Ctrl+K, player, clima, print ao vivo, zoom).
// Antes iam todos no chunk inicial do chat (~453KB), mesmo sem uso.
const Paleta = lazy(() => import("../components/Paleta.jsx"));
const MediaPlayer = lazy(() => import("../media.jsx"));
const WidgetChat = lazy(() => import("../widgets/chat-widgets.jsx"));
const NavegadorAoVivo = lazy(() => import("../artefato.jsx").then((m) => ({ default: m.NavegadorAoVivo })));
const Lightbox = lazy(() => import("../widgets/avancado.jsx").then((m) => ({ default: m.Lightbox })));
// Painel de artefato e logos das marcas: só quando uma resposta os mostra.
// (Os helpers puros separarArtefatos/marcaDe ficam no chunk inicial.)
const Artefato = lazy(() => import("../artefatos.jsx").then((m) => ({ default: m.Artefato })));
const Marca = lazy(() => import("../marcas.jsx").then((m) => ({ default: m.Marca })));
const FavReal = lazy(() => import("../marcas.jsx").then((m) => ({ default: m.FavReal })));

const actions = [
  { label: "Pesquisar na web agora", icon: IconGlobe, color: "#60a5fa", desc: "fontes primárias e notícias ao vivo" },
  { label: "Abrir um site e ler a página", icon: IconGlobe, color: "#a78bfa", desc: "leitura profunda e extração" },
  { label: "Gerar uma imagem", icon: IconImage, color: "#fbbf24", desc: "geração direta sob comando" },
  { label: "Tocar uma música ou vídeo", icon: IconWave, color: "#f472b6", desc: "player integrado no chat" },
  { label: "Clima de hoje com gráfico", icon: IconBrain, color: "#34d399", desc: "previsão horária e 5 dias interativo" },
  { label: "Criar um widget para o painel", icon: IconCode, color: "#ff6b6b", desc: "painel dinâmico em /widgets" },
];

function formatHora(isoStr) {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

/** Tela inicial: interface do skynetchat.net com backend real (Supabase). */
const ICONES_PASSO = {
  pensando: "◆",
  web_pesquisar: "◎",
  abrir: "↗",
  vendo: "◉",
  navegar: "↗",
  imagem: "▣",
  calculadora: "∑",
  calcular: "∑",
  clima: "☁",
  moeda: "¤",
  hora: "◔",
  retomando: "↻",
  habilidade: "⟨⟩",
  memoria: "❑",
  infra: "⛭",
  conferindo: "✔",
};

function rotuloDoPasso(ferramenta) {
  const mapa = {
    pensando: "Entendendo o pedido",
    web_pesquisar: "Pesquisando na web",
    abrir: "Abrindo o link",
    vendo: "Lendo a fonte",
    imagem: "Gerando imagem",
    calcular: "Calculando",
    calculadora: "Calculando",
    clima: "Consultando o clima",
    moeda: "Consultando a cotação",
    habilidade: "Usando a habilidade",
    retomando: "Retomando o que eu estava fazendo",
    memoria: "Consultando a memória",
    infra: "Consultando a infraestrutura",
    hora: "Conferindo o horário",
    conferindo: "Conferindo a resposta",
  };
  return mapa[ferramenta] || "Trabalhando";
}

function alvoDeNavegacao(texto) {
  const url = texto.match(/https?:\/\/[^\s,)]+/i);
  if (url) return url[0];
  const quer = /\b(naveg\w*|entr\w+ (?:no|na|em)|abr\w+ (?:o|a|esse|esta) ?(?:site|p[aá]gina|link)|ver (?:o|esse|este) site|chromium|renderiz\w+)\b/i.test(texto);
  const dominio = texto.match(/\b((?:[a-z0-9-]+\.)+(?:com|com\.br|net|org|io|dev|app|br)(?:\/[^\s,]*)?)\b/i);
  if (quer && dominio) return `https://${dominio[1]}`;
  return quer && !dominio ? "" : null;
}

const tamanhoLegivel = (bytes = 0) => {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
};

export default function Home() {
  const [climaHome] = useClimaHome();
  const [open, setOpen] = useState(false);
  const [sidebarCompacta, setSidebarCompacta] = useState(() => {
    try { return localStorage.getItem("skynet-sidebar-compacta") === "1"; } catch { return false; }
  });
  const alternarSidebarCompacta = useCallback(() => {
    setSidebarCompacta((v) => {
      gravarLocal("skynet-sidebar-compacta", v ? "0" : "1");
      return !v;
    });
  }, []);
  const [active, setActive] = useState("Novo chat");
  const [draft, setDraft] = useState("");
  const [prints, setPrints] = useState([]);
  const [anexosOpen, setAnexosOpen] = useState(false);
  const [expandido, setExpandido] = useState(false);
  const [gravando, setGravando] = useState(false);
  const [pausado, setPausado] = useState(false);
  const [niveis, setNiveis] = useState([]);
  const [audioUrl, setAudioUrl] = useState(null);
  const [fase, setFase] = useState("pensando");
  const [zoom, setZoom] = useState(null);
  const [densidade, setDensidade] = useState(() => densidadeSalva());
  const [rascunhoSalvo, setRascunhoSalvo] = useState(null);

  // fase exibida no indicador: imagem, documento ou o estágio do pedido
  const faseFinal = () => {
    if (prints.some((p) => /^image\//.test(p.tipo || ""))) return "imagem";
    if (prints.some((p) => !/^image\//.test(p.tipo || ""))) return "documento";
    return fase;
  };
  const [enviandoAnim, setEnviandoAnim] = useState(false);
  const canceladoRef = useRef(false);
  const abortRef = useRef(null);
  const pesquisaTokenRef = useRef(null); // token da pesquisa em segundo plano em curso (cancelável)
  const audioBlobRef = useRef(null);
  const gravadorRef = useRef(null);
  const [paleta, setPaleta] = useState(false);
  const [acaoSheet, setAcaoSheet] = useState(null);
  const [messages, setMessages] = useState([]);
  const [busy, setBusy] = useState(false);
  const [carregandoConversa, setCarregandoConversa] = useState(false);
  const [segundosAoVivo, setSegundosAoVivo] = useState(0);
  const [ph, setPh] = useState(0);
  const [logged, setLogged] = useState(false);
  const navigate = useNavigate();
  const { usuario: contaAtual, papel: papelConta, sair } = useAuth();
  const ehDev = papelConta === "dev";
  // id do usuário atual em ref: o widget precisa ir para a mesma chave que o painel lê
  const usuarioRef = useRef(contaAtual || null);
  useEffect(() => { usuarioRef.current = contaAtual || null; }, [contaAtual]);

  // lembretes atrasados: o app cobra sozinho, sem depender do chat
  useEffect(() => {
    if (!logged) { setAtrasados(0); return undefined; }
    let vivo = true;
    const conferir = async () => {
      const r = await api("lembretes?estado=vencidos").catch(() => null);
      if (vivo && r?.ok) setAtrasados(r.lembretes?.length ?? 0);
    };
    conferir();
    const t = setInterval(conferir, 120000);
    return () => { vivo = false; clearInterval(t); };
  }, [logged]);
  const [model, setModel] = useState("");
  const [catalogo, setCatalogo] = useState([]); // objetos reais do /models
  const [inteligencia, setInteligencia] = useState(() => lerModoInteligencia());
  const inteligenciaRef = useRef(inteligencia);
  const [avancado, setAvancado] = useState({ estado: "ocioso", dados: null, erro: "" });
  const [notaInteligencia, setNotaInteligencia] = useState("");
  const [atrasados, setAtrasados] = useState(0);
  // Só três modos de inteligência na UI (Automático/Leve/Máximo), num
  // seletor único: a aba Inteligência do painel do motor. A barra de
  // modos duplicada do topo foi removida; o legado 4.0/4.5 migra em
  // lerModoInteligencia.
  useEffect(() => {
    if (!model) setModel(payloadInteligencia(inteligenciaRef.current, [], null).model);
  }, [model]);
  const rotuloInteligencia = inteligencia === "especifico"
    ? labelFor(model)
    : MODOS_INTELIGENCIA.find((m) => m.id === inteligencia)?.rotulo || "Automático";
  const trocarInteligencia = useCallback((novo) => {
    const salvo = salvarModoInteligencia(novo);
    inteligenciaRef.current = salvo;
    setInteligencia(salvo);
    const pref = payloadInteligencia(salvo, catalogo, model);
    setModel(pref.model);
    if (pref.nota) setNotaInteligencia(pref.nota); else setNotaInteligencia("");
  }, [catalogo, model]);
  const fixarModelo = useCallback((id) => {
    if (id === "auto") { trocarInteligencia("automatico"); return; }
    if (id === "melhor") { trocarInteligencia("maximo"); return; }
    inteligenciaRef.current = "especifico";
    setInteligencia(salvarModoInteligencia("especifico"));
    setModel(id);
  }, [trocarInteligencia]);

  // título curto da sessão para o topo (primeira pergunta, ou o nome do item ativo)
  const tituloSessao = (() => {
    const primeira = messages.find((m) => m.role === "user" && m.text);
    if (!primeira) return active && active !== "Novo chat" ? active : "Nova sessão";
    const t = primeira.text.replace(/\s+/g, " ").trim();
    return t.length > 46 ? t.slice(0, 46) + "…" : t;
  })();

  const alternarTema = useCallback(() => {
    const proximo = document.documentElement.dataset.theme === "white" ? "black" : "white";
    document.documentElement.dataset.theme = proximo;
    gravarLocal("skynet-theme-bg", proximo);
  }, []);
  const [models, setModels] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [notifs, setNotifs] = useState([]);
  const [unread, setUnread] = useState(0);
  useEffect(() => { setUnread(notifs.filter((n) => !n.read).length); }, [notifs]);
  const [bellOpen, setBellOpen] = useState(false);
  const [listening, setListening] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [abaMotor, setAbaMotor] = useState("inteligencia");
  // agente especialista selecionado (vai no corpo do chat; auto = backend
  // classifica) e ferramenta armada pelo atalho do composer p/ o próximo envio
  const [agenteSelecionado, setAgenteSelecionado] = useState(() => lerAgenteSelecionado());
  const [ferramentaAtiva, setFerramentaAtiva] = useState(null); // { nome, args, rotulo }
  const trocarAgente = useCallback((id) => {
    setAgenteSelecionado(salvarAgenteSelecionado(id));
  }, []);
  const [habilidades, setHabilidades] = useState([]);
  const [habBusca, setHabBusca] = useState("");
  const [habPacote, setHabPacote] = useState("todos");
  const [plusOpen, setPlusOpen] = useState(false);
  const [limitHit, setLimitHit] = useState(false);
  const [cotaDia, setCotaDia] = useState(null); // {usado,limite} real do backend (done do chat)
  useEffect(() => {
    if (!limitHit) return undefined;
    const tecla = (e) => { if (e.key === "Escape") setLimitHit(false); };
    document.addEventListener("keydown", tecla);
    return () => document.removeEventListener("keydown", tecla);
  }, [limitHit]);
  const [tools, setTools] = useState([]);
  const [agenteAberto, setAgenteAberto] = useState(null); // "terminal" | "ferramentas" | null
  const [cmd, setCmd] = useState("");
  const [saida, setSaida] = useState([]);
  const [cmdBusy, setCmdBusy] = useState(false);
  const [imgPrompt, setImgPrompt] = useState(null);
  const [imgBusy, setImgBusy] = useState(false);
  const [vidPrompt, setVidPrompt] = useState(null);
  const [vidBusy, setVidBusy] = useState(false);

  // estado do cabecalho (missao 3): derivado apenas de sinais reais --
  // permissao pendente, geracao em curso, erro/incompleto da ultima
  // resposta, ou pronto. Nao inventa "pesquisando/analisando" sem evento.
  const estadoCabecalho = (() => {
    const ultima = [...messages].reverse().find((m) => m.role === "assistant");
    if (ultima?.permissao && !ultima.permissao.resolvido) {
      return { classe: "aguardando", rotulo: "aguardando autorização" };
    }
    if (busy || imgBusy || vidBusy) {
      const rotulo = imgBusy ? "gerando imagem" : vidBusy ? "gerando vídeo" : "executando agora";
      return { classe: "processando", rotulo };
    }
    if (ultima && (ultima.erroStream || ultima.incompleto)) {
      return { classe: "falha", rotulo: "última tarefa não concluída" };
    }
    if (ultima) return { classe: "concluida", rotulo: "pronto" };
    return { classe: "pronto", rotulo: "pronto para executar" };
  })();

  const [traceAberto, setTraceAberto] = useState({});
  const [editIdx, setEditIdx] = useState(-1);
  const [editText, setEditText] = useState("");
  const [micSecs, setMicSecs] = useState(0);
  const micTimer = useRef(null);
  const micRef = useRef(null);
  const convIdRef = useRef(null);
  // geração atual: só ela pode desligar o "gerando" (cancelar e já enviar
  // outra não pode fazer o envio antigo apagar o botão parar do novo)
  const geracaoRef = useRef(criarControleGeracao());
  const midiaAbortRef = useRef(null); // imagem/vídeo em curso (cancelável)
  const busyRef = useRef(false);
  // retomada autorizada enquanto o stream ainda fechava: sai quando busy cair
  const retomadaPendenteRef = useRef(null);
  const totalMensagensRef = useRef(0);
  const aberturaSeqRef = useRef(0); // ignora abertura antiga que chega tarde
  const tentouRestaurarRef = useRef(false);
  // conversa ativa persiste só o id: reload relê mensagens + replay do
  // servidor (estado real), nunca um retrato inventado no navegador.
  const definirConvId = useCallback((id) => {
    convIdRef.current = id ?? null;
    guardarConversaAtiva(id ?? null);
  }, []);
  const stageRef = useRef(null);
  const gerenteRef = useRef(null); // um gerenciador de eventos por geração
  const lendoAntigoRef = useRef(false);

  const say = useCallback((m, tipo = "info", id = null) => {
    setToasts((t) => adicionarToast(t, { id, tipo, mensagem: String(m || "") }));
  }, []);
  useEffect(() => {
    if (!toasts.length) return undefined;
    const id = setInterval(() => setToasts((t) => expirarToasts(t, Date.now())), 1000);
    return () => clearInterval(id);
  }, [toasts.length]);

  // Replay da atividade: ao abrir a conversa ou reconectar, relê os eventos
  // persistidos (RLS com a sessão do usuário) e mescla nas mensagens, sem
  // duplicar o que já chegou ao vivo. Fail-soft: tabela ainda não migrada
  // ou sem sessão = lista vazia e o chat segue normal.
  const replayAtividade = useCallback(async (convId) => {
    if (!convId) return false;
    const eventos = await buscarHistoricoAtividade({ cliente: supabase, conversationId: convId });
    if (!eventos.length || convIdRef.current !== convId) return false;
    setMessages((prev) => associarHistoricoMensagens(prev, eventos, { conversationId: convId }));
    // Tarefa restaurada sem terminal e recente (reload no meio): quem
    // chamou continua relendo até o desfecho real, sem congelar no
    // reload. Tarefa antiga sem terminal (isolate morreu) não vira poll
    // eterno a cada abertura: janela de 5 min do último evento.
    const porTarefa = new Map();
    for (const e of eventos) {
      const k = e.task_id ?? "__sem_tarefa__";
      if (!porTarefa.has(k)) porTarefa.set(k, []);
      porTarefa.get(k).push(e);
    }
    return [...porTarefa.values()].some((evs) =>
      !evs.some((e) => ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type)) &&
      Date.now() - Math.max(...evs.map((e) => Date.parse(e.timestamp ?? "") || 0)) < 5 * 60_000);
  }, []);
  // Abre (ou relê) uma conversa do servidor: mensagens reais + replay da
  // atividade. Devolve "ok" | "nao-encontrada" | "erro" | "rede" para quem
  // chama decidir (restaurar só limpa o id guardado se ela sumiu de vez;
  // queda de rede mantém o id para tentar de novo).
  const abrirConversa = useCallback(async (id) => {
    if (!id) return "erro";
    const seq = ++aberturaSeqRef.current;
    setCarregandoConversa(true);
    // api primeiro (id+payload no backend atual); se a função falhar,
    // buscarMensagensConversa lê direto pela RLS, com id p/ o replay.
    const resultado = await buscarMensagensConversa(id, { chamarApi: api, cliente: supabase });
    if (seq !== aberturaSeqRef.current) return "erro"; // outra abertura venceu
    setCarregandoConversa(false);
    if (resultado.ok) {
      definirConvId(id);
      setMessages(resultado.mensagens);
      void (async () => {
        // Reload durante a execução: relê o replay a cada 3s (teto ~2min)
        // até o terminal real chegar; ao fechar, relê as mensagens para a
        // resposta persistida entrar no lugar do marcador em execução.
        let emAberto = await replayAtividade(id);
        for (let i = 0; emAberto && i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          if (convIdRef.current !== id || busyRef.current) return;
          emAberto = await replayAtividade(id);
          if (!emAberto) {
            const relida = await buscarMensagensConversa(id, { chamarApi: api, cliente: supabase });
            if (relida.ok && convIdRef.current === id && !busyRef.current) {
              setMessages(relida.mensagens);
              await replayAtividade(id);
            }
          }
        }
      })();
      return "ok";
    }
    return resultado.motivo;
  }, [definirConvId, replayAtividade]);

  // Reload: logado e tela vazia, restaura a conversa ativa guardada.
  useEffect(() => {
    if (!logged || tentouRestaurarRef.current) return;
    tentouRestaurarRef.current = true;
    const id = lerConversaAtiva();
    if (!deveRestaurarConversa({ logado: logged, idGuardado: id, totalMensagens: messages.length, gerando: busyRef.current })) return;
    void abrirConversa(id).then((resultado) => {
      if (resultado === "nao-encontrada") definirConvId(null);
    });
    // messages/busy lidos uma vez na restauração, de propósito
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logged, abrirConversa, definirConvId]);

  // Reconexão: recupera o estado real sem apagar o que só existe nesta
  // tela (resposta local/cancelada ainda não persistida). Tela vazia
  // relê mensagens + replay; com conversa aberta, o replay mescla os
  // eventos persistidos e o incompleto já declarado continua honesto.
  useEffect(() => {
    const aoVoltarOnline = () => {
      const id = convIdRef.current;
      if (!id) return;
      if (busyRef.current || totalMensagensRef.current > 0) { void replayAtividade(id); return; }
      void abrirConversa(id);
    };
    window.addEventListener("online", aoVoltarOnline);
    return () => window.removeEventListener("online", aoVoltarOnline);
  }, [abrirConversa, replayAtividade]);

  // sugestões dos artefatos caem no campo de texto (sem enviar sozinho)
  useEffect(() => {
    const aoSugerir = (ev) => {
      const bruto = ev?.detail;
      const texto = typeof bruto === "string" ? bruto : bruto?.texto;
      if (!texto) return;
      setDraft((d) => (d ? `${d}\n${texto}` : texto));
      document.querySelector('.dock input[aria-label="Mensagem"], .dock textarea')?.focus();
    };
    window.addEventListener("skynet:sugestao", aoSugerir);
    return () => window.removeEventListener("skynet:sugestao", aoSugerir);
  }, []);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  useEffect(() => { totalMensagensRef.current = messages.length; }, [messages.length]);
  useEffect(() => { const t = setInterval(() => setPh((p) => (p + 1) % PLACEHOLDERS.length), 6000); return () => clearInterval(t); }, []);
  // o indicador caminha sozinho: análise → geração
  useEffect(() => {
    if (!busy) return undefined;
    const t = setTimeout(() => setFase((f) => (f === "imagem" || f === "documento" || f === "pesquisa" ? "gerando" : f)), 3200);
    return () => clearTimeout(t);
  }, [busy]);
  // rascunho: recupera o que ficou pela metade e guarda enquanto digita
  useEffect(() => {
    const salvo = lerRascunho();
    if (salvo) setRascunhoSalvo(salvo);
  }, []);

  const jaDigitou = useRef(false);
  useEffect(() => {
    // a primeira passada só lê o rascunho antigo; não pode apagá-lo antes do uso
    if (!jaDigitou.current) { jaDigitou.current = true; return undefined; }
    const t = setTimeout(() => guardarRascunho(draft), 700);
    return () => clearTimeout(t);
  }, [draft]);

  // densidade da conversa
  useEffect(() => {
    document.documentElement.dataset.densidade = densidade;
    guardarDensidade(densidade);
  }, [densidade]);

  // dossiê aberto a partir do Arquivo (#/?dossie=ID)
  useEffect(() => {
    const abrirDossieDoHash = () => {
      const m = window.location.hash.match(/dossie=([a-z0-9_]+)/i);
      if (!m) return;
      const item = lerArquivo().find((d) => d.id === m[1]);
      history.replaceState(null, "", window.location.pathname + window.location.search + "#/");
      if (!item) return;
      const spec = specDoArquivo(item);
      if (!spec) return;
      setMessages((prev) => [
        ...prev,
        { role: "assistant", mid: "arq" + item.id, text: `Reabri do arquivo: **${item.titulo}** (${item.fontes} fontes).`, artefatos: [spec], started: Date.now() },
      ]);
      say("Dossiê reaberto a partir do arquivo.");
    };
    abrirDossieDoHash();
    window.addEventListener("hashchange", abrirDossieDoHash);
    return () => window.removeEventListener("hashchange", abrirDossieDoHash);
  }, [say]);

  useEffect(() => { aplicarFavicon(document.documentElement.dataset.theme === "white" ? "#b91c1c" : "#ef4444"); }, []);

  useEffect(() => { getSession().then((s) => setLogged(!!s)); }, []);

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setLogged(!!s?.user));
    return () => data.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!logged) { setNotifs([]); setUnread(0); return undefined; }
    let canal = null;
    let vivo = true;
    // backfill: relê as últimas notificações e mescla por id (sem duplicar),
    // cobrindo o que chegou enquanto o Realtime estava caído/offline.
    const sincronizar = async () => {
      try {
        const { data: rows } = await supabase.from("notifications").select("id, title, body, read, created_at").order("created_at", { ascending: false }).limit(20);
        if (!vivo || !rows) return;
        setNotifs((prev) => {
          const porId = new Map(prev.map((n) => [n.id, n]));
          for (const r of rows) porId.set(r.id, r);
          const mescladas = [...porId.values()]
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            .slice(0, 20);
          return mescladas;
        });
      } catch { /* offline: tenta de novo no próximo evento */ }
    };
    const aoVoltar = () => { if (document.visibilityState === "visible") sincronizar(); };
    (async () => {
      const s = await supabase.auth.getSession();
      if (!vivo || !s.data?.session) return;
      const uid = s.data.session.user.id;
      await sincronizar();
      if (!vivo) return;
      canal = supabase.channel("notif-" + uid).on("postgres_changes", { event: "INSERT", schema: "public", table: "notifications", filter: "user_id=eq." + uid },
        (payload) => {
          setNotifs((prev) => {
            if (prev.some((n) => n.id === payload.new.id)) return prev;
            return [payload.new, ...prev].slice(0, 20);
          });
        }).subscribe((status) => { if (status === "SUBSCRIBED") sincronizar(); });
      window.addEventListener("online", sincronizar);
      document.addEventListener("visibilitychange", aoVoltar);
    })();
    return () => {
      vivo = false;
      window.removeEventListener("online", sincronizar);
      document.removeEventListener("visibilitychange", aoVoltar);
      if (canal) supabase.removeChannel(canal);
    };
  }, [logged]);

  // Pipeline real da imagem mirando a bolha dona (mid), nunca "a última":
  // skeleton com fase honesta (enviando -> ponte), cancelamento por abort
  // do fetch em curso e erro com prompt preservado para o retry na bolha.
  async function executarGeracaoImagem(prompt, mid) {
    const ctl = new AbortController();
    midiaAbortRef.current = ctl;
    setImgBusy(true);
    const inicio = Date.now();
    const atualizar = (patch) => setMessages((prev) => atualizarMensagemImagem(prev, mid, patch));
    atualizar({ imagemEstado: "gerando", imagemFase: "enviando", imagemInicio: inicio, imagemErro: null, imagemCodigo: null, imgBusy: true });
    try {
      // nunca chamar o Render direto (ele exige AGENT_TOKEN); usa o backend, que tem fila de provedores
      let d = await api("imagem", { method: "POST", body: { prompt }, signal: ctl.signal }).catch(() => null);
      if (ctl.signal.aborted) throw new DOMException("cancelado", "AbortError");
      // bloqueado nas Permissões é decisão do dono: não tenta a ponte por trás
      if (d?.codigo === "permissao_bloqueada") {
        atualizar({
          imagemEstado: "erro", imagemCodigo: "permissao_bloqueada", imgBusy: false,
          imagemErro: d.error || "Geração de imagem bloqueada nas suas Permissões.",
          text: "> " + (d.error || "Geração de imagem bloqueada nas suas Permissões."),
        });
        return;
      }
      if (!d || !d.ok) {
        atualizar({ imagemFase: "ponte" });
        const ponte = await api("agent", { method: "POST", body: { tool: "imagem", payload: { prompt } }, signal: ctl.signal }).catch(() => null);
        if (ctl.signal.aborted) throw new DOMException("cancelado", "AbortError");
        if (ponte && ponte.ok) d = ponte;
        else if (ponte && !d) d = ponte;
      }
      const linkImagem = imagemDeResposta(d);
      if (linkImagem) {
        atualizar({
          imagemEstado: "pronta", image: linkImagem, imgBusy: false,
          text: `Imagem gerada (${d?.provedor || d?.resultado?.provedor || "flux"} · ${d?.modelo || d?.resultado?.modelo || "flux-3"})`,
          secs: Math.max(1, Math.round((Date.now() - inicio) / 1000)),
        });
      } else {
        const erro = d?.error || d?.erro || d?.resultado?.error || d?.resultado?.erro || "Falha ao gerar imagem.";
        atualizar({ imagemEstado: "erro", imagemErro: erro, text: "> " + erro, imgBusy: false });
      }
    } catch (e) {
      const cancelada = ctl.signal.aborted || e?.name === "AbortError";
      atualizar(cancelada
        ? { imagemEstado: "cancelada", text: "Geração de imagem cancelada.", imgBusy: false, cancelada: true }
        : {
          imagemEstado: "erro", imgBusy: false,
          imagemErro: "Agente indisponível (dormindo no plano free — tente de novo em 1 min).",
          text: "> agente indisponível (dormindo no plano free — tente de novo em 1 min)",
        });
    } finally {
      // só a geração atual desliga o "gerando": cancelar e já gerar outra
      // não pode fazer esta apagar o estado da nova
      if (midiaAbortRef.current === ctl) {
        midiaAbortRef.current = null;
        setImgBusy(false);
      }
    }
  }

  async function gerarImagem() {
    if (!imgPrompt || imgPrompt.trim().length < 3 || imgBusy) return;
    const prompt = imgPrompt.trim();
    const mid = "img-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    setMessages((prev) => [...prev,
      { role: "user", text: "Criar imagem: " + prompt },
      { role: "assistant", mid, text: "", image: null, imgBusy: true, imagemEstado: "gerando", imagemFase: "enviando", imagemPrompt: prompt, imagemInicio: Date.now() },
    ]);
    setPlusOpen(false);
    setImgPrompt(null);
    await executarGeracaoImagem(prompt, mid);
  }

  // Retry na própria bolha: mesmo prompt, mesma mensagem, sem duplicar o pedido
  function retentarImagem(message) {
    if (imgBusy || !message?.mid || !message?.imagemPrompt) return;
    void executarGeracaoImagem(message.imagemPrompt, message.mid);
  }

  // Cancelar na bolha aborta o fetch em curso (a ponte nem é tentada depois)
  function cancelarImagem() {
    midiaAbortRef.current?.abort();
  }

  async function gerarVideo() {
    if (!vidPrompt || vidPrompt.trim().length < 3 || vidBusy) return;
    const descricao = vidPrompt.trim();
    const ctl = new AbortController();
    midiaAbortRef.current = ctl;
    setVidBusy(true);
    setMessages((prev) => [...prev, { role: "user", text: "Criar vídeo: " + descricao }, { role: "assistant", text: "Gerando vídeo… pode levar até ~2 min.", video: null, imgBusy: true }]);
    setPlusOpen(false);
    try {
      // função `video` (Cosmos3 Nano): se a conta não tiver o endpoint
      // provisionado, ela devolve erro claro — mostramos como veio, sem fingir.
      const d = await api("video", { method: "POST", body: { prompt: descricao, aspect_ratio: "16:9" }, timeoutMs: 130000, signal: ctl.signal }).catch(() => null);
      if (ctl.signal.aborted) throw new DOMException("cancelado", "AbortError");
      setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (d?.ok && d?.data_url) copy[copy.length - 1] = { ...last, video: d.data_url, text: `Vídeo gerado (${d.provedor || "nvidia"} · ${d.modelo || "cosmos3-nano"})`, imgBusy: false };
        else copy[copy.length - 1] = { ...last, text: "> " + (d?.error || d?.erro || "falha ao gerar vídeo"), imgBusy: false };
        return copy;
      });
    } catch (e) {
      const cancelada = ctl.signal.aborted || e?.name === "AbortError";
      setMessages((prev) => { const copy = [...prev]; copy[copy.length - 1] = { ...copy[copy.length - 1], text: cancelada ? "Geração de vídeo cancelada." : "> vídeo indisponível agora — tente de novo em instantes", imgBusy: false, cancelada }; return copy; });
    }
    setVidPrompt(null);
    setVidBusy(false);
  }

  function comecarEdicao(i) { setEditIdx(i); setEditText(messages[i].text); }

  function guardarEdicao() {
    const t = editText.trim();
    setEditIdx(-1);
    if (!t) return;
    setDraft(t);
  }

  async function abrirSino() {
    if (bellOpen) { setBellOpen(false); return; }
    setBellOpen(true);
    if (unread > 0) {
      const ids = notifs.filter((n) => !n.read).map((n) => n.id);
      if (ids.length) {
        const { error } = await supabase.from("notifications").update({ read: true }).in("id", ids);
        if (!error) { setNotifs((prev) => prev.map((n) => (ids.includes(n.id) ? { ...n, read: true } : n))); setUnread(0); }
      }
    }
  }

  // abertura sem bloquear no Render: acorda o agente em segundo plano e usa
  // o cache de /tools e /models na hora, revalidando por trás (SWR).
  useEffect(() => {
    preaquecerAgente();
    let vivo = true;
    const aplicarTools = (d) => { if (vivo && d?.ok) setTools(d.ferramentas || []); };
    buscarTools(aplicarTools).then(aplicarTools).catch(() => {});
    return () => { vivo = false; };
  }, []);

  useEffect(() => {
    let vivo = true;
    let primeira = true;
    const aplicarModelos = (d) => {
      if (!vivo || !d?.ok || !Array.isArray(d.models) || !d.models.length) return;
      // o backend manda objetos {id,label,tier}; o seletor trabalha com ids.
      const ids = chatModels(["auto", "melhor", ...d.models.map((m) => (typeof m === "string" ? m : m.id))]);
      const unicos = [...new Set(ids)];
      setModels(unicos);
      setModelList(unicos);
      const objetos = normalizarCatalogo(d);
      setCatalogo(objetos);
      if (primeira) {
        primeira = false;
        // respeita a preferência salva: leve já nasce no modelo leve real
        const pref = payloadInteligencia(inteligenciaRef.current, objetos, null);
        if (inteligenciaRef.current !== "especifico") setModel(pref.model);
        if (pref.nota) setNotaInteligencia(pref.nota);
      } else if (inteligenciaRef.current === "leve") {
        setModel(payloadInteligencia("leve", objetos, null).model);
      }
    };
    buscarModelos(aplicarModelos).then(aplicarModelos).catch(() => {});
    return () => { vivo = false; };
  }, []);



  const pertoDoFim = () => {
    const el = stageRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  };

  useEffect(() => {
    // só rola quando existe conversa: no estado vazio isso cortava o topo do hero
    if (!messages.length) return;
    // respeita quem subiu para ler mensagens anteriores: nada de puxar a tela de volta
    if (lendoAntigoRef.current) return;
    stageRef.current?.scrollTo({ top: stageRef.current.scrollHeight });
  }, [messages, busy]);

  // relógio do "ao vivo": conta enquanto uma resposta está sendo produzida
  useEffect(() => {
    if (!busy) { setSegundosAoVivo(0); return undefined; }
    const t = setInterval(() => setSegundosAoVivo((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [busy]);

  const send = useCallback(async (event, textoDireto, opcoes = {}) => {
    if (event) event.preventDefault();
    const text = (typeof textoDireto === "string" ? textoDireto : draft).trim();
    const anexos = prints.slice();
    if ((!text && !anexos.length) || busy) return false;
    // anexos/ferramenta/agente REAIS no corpo do chat (não só exibição/texto)
    const anexosPayload = anexosParaEnvio(anexos);
    const ferramentaPayload = opcoes.ferramenta ?? ferramentaAtiva ?? null;
    const agentePayload = payloadAgente(agenteSelecionado).agente ?? null;
    setDraft("");
    setPrints([]);
    setFerramentaAtiva(null);
    apagarRascunho();
    setRascunhoSalvo(null);
    const mid = "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const pref = payloadInteligencia(inteligencia, catalogo, model);
    setMessages((prev) => [
      ...prev,
      { role: "user", text, anexos },
      {
        role: "assistant",
        mid,
        text: "",
        started: Date.now(),
        passos: [],
        inteligencia: pref.modo,
        modeloPedido: pref.model,
        notaInteligencia: pref.nota,
        traco: aplicarEvento(tracoVazio(), { tipo: "abrir", chave: "pensando", detalhe: "lendo o pedido" }),
      },
    ]);
    gerenteRef.current = criarGerenciador();
    const geracao = geracaoRef.current.iniciar();
    // Um AbortController por envio, criado ANTES de pesquisa/navegação:
    // parar aborta tudo (artefato, fontes, agente, chat) com o mesmo sinal.
    // Antes o controlador nascia só antes do stream — cancelar durante a
    // navegação/pesquisa não impedia a entrega tardia.
    if (!opcoes.continuar || !abortRef.current || abortRef.current.signal.aborted) {
      abortRef.current?.abort();
      abortRef.current = new AbortController();
    }
    const sinalEnvio = abortRef.current.signal;
    busyRef.current = true;
    setBusy(true);
    canceladoRef.current = false;
    setFase(anexos.some((a) => /^image\//.test(a.tipo || "")) ? "imagem"
      : anexos.some((a) => !/^image\//.test(a.tipo || "")) ? "documento"
      : /pesquis|not[ií]cia|fonte|site|internet|v[ií]deo/i.test(text) ? "pesquisa" : "gerando");

    // pesquisa em segundo plano: roda junto com a resposta e atualiza o painel ao vivo.
    // Token próprio (não canceladoRef, que o próximo envio reseta): cancelar
    // marca ESTA pesquisa para sempre, e aoPasso/.then descartam o resultado
    // tardio em vez de entregá-lo sobre a mensagem cancelada.
    const tokenPesquisa = { cancelada: false };
    sinalEnvio.addEventListener("abort", () => { tokenPesquisa.cancelada = true; }, { once: true });
    pesquisaTokenRef.current = tokenPesquisa;
    const aoPasso = (estado) => {
      if (tokenPesquisa.cancelada || sinalEnvio.aborted) return;
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.mid === mid);
        if (idx < 0) return prev;
        const alvoMsg = prev[idx];
        const copy = [...prev];
        copy[idx] = {
          ...alvoMsg,
          estadoPesquisa: estado,
          artefatos: [{ tipo: "pesquisa", titulo: "Pesquisa em segundo plano", subtitulo: estado.carregando ? "rodando agora" : "concluída", etapas: estado.etapas, carregando: estado.carregando }, ...(alvoMsg.artefatos || []).filter((a) => a.tipo !== "pesquisa")],
        };
        return copy;
      });
    };

    // conversa fiada e pergunta sobre o próprio agente não viram painel de pesquisa
    const conversaCurta = text.length < 28;
    const sobreOAgente = /\b(o que voc[eê]|voc[eê] (acha|prefere|consegue)|quem [eé] voc[eê]|em \d+ linhas|explique em)\b/i.test(text);
    const valeAPenaPesquisar = lerConfig().autoArtefato !== false && !conversaCurta && !sobreOAgente;
    if (valeAPenaPesquisar) import("../artefatos.jsx")
      .then((m) => m.montarArtefato(text, { imagens: anexos, aoPasso, signal: sinalEnvio }))
      .then((specs) => {
        if (tokenPesquisa.cancelada || sinalEnvio.aborted) return; // cancelada: não entrega, não guarda dossiê, não fundamenta
        specsPesquisa = specs || null;
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.mid === mid);
          if (idx < 0) return prev;
          const alvoMsg = prev[idx];
          if (/```artefat/i.test(alvoMsg.text || "")) return prev;
          const copy = [...prev];
          if (!specs || !specs.length) {
            copy[idx] = { ...alvoMsg, estadoPesquisa: { ...(alvoMsg.estadoPesquisa || {}), carregando: false }, artefatos: (alvoMsg.artefatos || []).filter((a) => a.tipo !== "pesquisa") };
            return copy;
          }
          const dossie = specs.find((x) => x.tipo === "fontes");
          if (dossie) guardarDossie(text, dossie);
          copy[idx] = {
            ...alvoMsg,
            estadoPesquisa: { ...(alvoMsg.estadoPesquisa || {}), carregando: false },
            artefatos: specs,
          };
          return copy;
        });
        void talvezFundamentar();
      })
      .catch(() => {});

    // Passo de navegacao real: abre o site pedido e mostra o comando na trilha.
    const cfgNow = lerConfig();
    let conteudo = text;
    const alvo = alvoDeNavegacao(text);
    if (alvo !== null) {
      const passoBase = {
        chave: "navegar|" + (alvo || text.slice(0, 40)),
        ferramenta: "navegar",
        titulo: "Navegando no site",
        detalhe: alvo || "procurando o site",
        entrada: alvo || text.slice(0, 120),
        estado: "executando",
        fontes: [],
        ms: 0,
      };
      setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last?.role === "assistant") copy[copy.length - 1] = { ...last, passos: [passoBase] };
        return copy;
      });
      const t0 = Date.now();
      let alvoFinal = alvo;
      let lido = null;
      try {
        if (!alvoFinal) {
          const busca = await api("agent", { method: "POST", signal: sinalEnvio, body: { tool: "web_pesquisar", payload: { consulta: text.slice(0, 120) } } });
          const primeiro = (busca?.resultados || [])[0];
          if (primeiro?.url) alvoFinal = primeiro.url;
        }
        if (alvoFinal) {
          lido = await api("agent", { method: "POST", signal: sinalEnvio, body: { tool: "abrir", payload: { url: alvoFinal } } });
        }
      } catch { /* segue sem navegacao */ }
      const pag = lido?.resultado ?? lido ?? {};
      const trecho = String(pag?.texto ?? pag?.conteudo ?? pag?.markdown ?? "").replace(/\s+/g, " ").trim();
      const util = !!pag?.ok && trecho.length >= 60;
      setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last?.role !== "assistant") return prev;
        const passos = [...(last.passos || [])];
        passos[0] = {
          ...passos[0],
          detalhe: alvoFinal || passoBase.detalhe,
          estado: util ? "concluida" : "falhou",
          saida: util ? `${pag?.titulo ? pag.titulo + " · " : ""}${trecho.length} caracteres: ${trecho.slice(0, 140)}` : (pag?.erro || lido?.error || "nao consegui extrair o texto da pagina"),
          ms: Date.now() - t0,
          fontes: alvoFinal ? [{ titulo: pag?.titulo || alvoFinal, url: alvoFinal }] : [],
        };
        copy[copy.length - 1] = { ...last, passos };
        return copy;
      });
      if (util) conteudo = `${text}\n\nConteudo lido agora de ${alvoFinal}:\n${trecho.slice(0, 2400)}`;
    }
    if (sinalEnvio.aborted) {
      // Cancelou durante a navegação: não abre stream novo nem entrega nada.
      setMessages((prev) => {
        const i = prev.findIndex((m) => m.mid === mid);
        if (i < 0) return prev;
        const copy = [...prev];
        copy[i] = {
          ...copy[i], cancelada: true, incompleto: true,
          estadoPesquisa: { ...(copy[i].estadoPesquisa || {}), carregando: false, cancelada: true },
          artefatos: (copy[i].artefatos || []).map((a) =>
            a.tipo === "pesquisa" && a.carregando ? { ...a, subtitulo: "cancelada", carregando: false } : a),
          erroStream: "Você interrompeu esta tarefa.",
          passos: cancelarPassos(copy[i].passos || []),
        };
        return copy;
      });
      return false;
    }

    const camada = camadaDeComportamento(
      cfgNow,
      cfgNow.memoriaAtiva ? memoriaParaPrompt() : "",
      (opcoes && opcoes.extra) || ""
    );
    if (camada) conteudo = `${conteudo}\n\n${camada}`;

    let textoResposta = "";
    let specsPesquisa = null;
    let fundamentou = false;
    let stream1Ativo = true;

    // quando o modelo diz que não tem acesso, mas a pesquisa trouxe fontes reais,
    // a resposta é refeita com base no que foi lido agora (com citação numerada)
    const talvezFundamentar = async () => {
      if (fundamentou || !specsPesquisa || canceladoRef.current || sinalEnvio.aborted || stream1Ativo) return;
      const noticias = specsPesquisa.find((x) => x.tipo === "noticias");
      const dossie = specsPesquisa.find((x) => x.tipo === "fontes");
      // notícias primeiro (têm data e veículo), depois o dossiê de páginas lidas
      const candidatos = [
        ...(noticias?.itens || []).map((n) => ({
          titulo: n.title || n.titulo,
          url: n.url,
          resumo: n.snippet || n.resumo || "",
          quando: n.quando || n.data || n.published || "",
        })),
        ...(dossie?.itens || []),
      ];
      const vistos = new Set();
      const itens = candidatos
        .filter((f) => f?.url && (f.trecho || f.resumo) && !vistos.has(f.url) && vistos.add(f.url))
        .slice(0, 6);
      if (itens.length < 2) return;
      const resposta = textoResposta.trim();
      const negou = /n[ãa]o tenho acesso|n[ãa]o consigo (acessar|pesquisar|ver)|sem acesso a|n[ãa]o posso (acessar|pesquisar)|me indicar um per[íi]odo|n[ãa]o (estou|tenho) (conectado|atualizad)/i.test(resposta);
      // resposta vazia ou só o resumo do painel não respondem à pergunta
      const resumoDePainel = /^reuni \d+ fontes|^pain[eé]is? (prontos|de apoio)|^levantei \d+ publica/i.test(resposta);
      const citou = /\[\d+\]/.test(resposta);
      const semBase = !resposta || negou || resumoDePainel || (resposta.length < 90 && !citou);
      if (!semBase) return;
      fundamentou = true;
      // espera o fim do primeiro stream encerrar o estado de envio, senão o
      // segundo pedido herdaria busy=false e o botão de parar não apareceria
      await new Promise((r) => setTimeout(r, 60));
      if (sinalEnvio.aborted) return; // cancelou na espera: não fundamenta
      const contexto = itens.map((f, i) => {
        const dominio = (() => { try { return new URL(f.url).hostname.replace(/^www\./, ""); } catch { return ""; } })();
        const trecho = String(f.trecho || f.resumo || "").replace(/\s+/g, " ").slice(0, 600);
        return `[${i + 1}] ${f.titulo || dominio} — ${dominio}${f.quando ? " · " + f.quando : ""}\n${trecho}`;
      }).join("\n\n");
      const pedido = `${text}\n\nFontes lidas agora (use somente elas e cite [n]):\n${contexto}\n\nResponda em português, curto, citando [n] a cada afirmação tirada de uma fonte. Se as fontes não responderem à pergunta, diga isso em uma frase e resuma o que elas cobrem, também com [n].`;
      const mid2 = "f" + Date.now().toString(36);
      setMessages((prev) => [...prev, {
        role: "assistant", mid: mid2, text: "", started: Date.now(), passos: [],
        fundamentada: itens.length,
        traco: aplicarEvento(tracoVazio(), { tipo: "abrir", chave: "fontes", detalhe: `${itens.length} fontes lidas` }),
      }]);
      if (geracaoRef.current.ehAtual(geracao)) { busyRef.current = true; setBusy(true); }
      const coalescedorFund = criarCoalescedor({ intervaloMs: 50, aoEntregar: (delta) => setMessages((prev) => {
        const i = prev.findIndex((m) => m.mid === mid2);
        if (i < 0) return prev;
        const copy = [...prev];
        copy[i] = { ...copy[i], text: copy[i].text + delta };
        return copy;
      }) });
      await streamChatAuto({ conversationId: convIdRef.current, content: pedido, model: pref.model, modo: pref.modo, signal: sinalEnvio }, {
        // a resposta fundamentada é uma execução real: sem onAtividade os
        // eventos dela eram descartados e só apareciam (talvez) no replay
        onAtividade: (ev) => setMessages((prev) => {
          const i = prev.findIndex((m) => m.mid === mid2);
          if (i < 0) return prev;
          const atual = prev[i].atividadeEventos || estadoInicialAtividade({ conversationId: convIdRef.current });
          const proximo = aplicarEventoAoVivo(atual, ev);
          if (proximo === atual) return prev;
          const copy = [...prev];
          copy[i] = { ...copy[i], atividadeEventos: proximo };
          return copy;
        }),
        onDelta: (delta) => coalescedorFund.empurrar(delta),
        onDone: () => { if (sinalEnvio.aborted) return; coalescedorFund.flush(); setMessages((prev) => {
          const i = prev.findIndex((m) => m.mid === mid2);
          if (i < 0) return prev;
          const copy = [...prev];
          copy[i] = { ...copy[i], secs: Math.max(1, Math.round((Date.now() - copy[i].started) / 1000)) };
          return copy;
        }); },
        onError: () => { if (sinalEnvio.aborted) return; coalescedorFund.flush(); setMessages((prev) => {
          const i = prev.findIndex((m) => m.mid === mid2);
          if (i < 0) return prev;
          const copy = [...prev];
          copy[i] = { ...copy[i], text: copy[i].text || "Não consegui responder com as fontes agora." };
          return copy;
        }); },
      }).catch(() => {});
      if (geracaoRef.current.ehAtual(geracao)) { busyRef.current = false; setBusy(false); }
    };

    // Deltas coalescidos (50ms): token a token re-renderizava a conversa
    // inteira; agora a tela atualiza no máximo 20x/s e o flush nos fins
    // (done/erro/incompleto/abort) entrega o resto sem perder texto.
    const aplicarDelta = (delta) => {
      if (sinalEnvio.aborted) return; // delta tardio após cancelar é descartado
      textoResposta += delta;
      setMessages((prev) => {
        const i = prev.findIndex((m) => m.mid === mid);
        if (i < 0) return prev;
        const copy = [...prev];
        const last = copy[i];
        let traco = last.traco || tracoVazio();
        traco = aplicarEvento(traco, { tipo: "texto", chave: "gerando", texto: delta });
        traco = codigoNoDelta(traco, delta);
        copy[i] = { ...last, text: last.text + delta, traco };
        return copy;
      });
    };
    const coalescedor = criarCoalescedor({ intervaloMs: 50, aoEntregar: aplicarDelta });
    await streamChatAuto({
      conversationId: convIdRef.current, content: conteudo, model: pref.model, modo: pref.modo,
      continuar: opcoes.continuar, signal: sinalEnvio,
      anexos: anexosPayload,
      ferramenta: ferramentaPayload ? { nome: ferramentaPayload.nome, args: ferramentaPayload.args ?? {} } : null,
      agente: agentePayload,
    }, {
      onEvento: (ev) => {
        const g = gerenteRef.current;
        if (!g) return;
        const est = g.aplicar(ev);
        // deltas de texto e de resumo já entram pelos handlers dedicados:
        // aqui só atualizamos o que é estrutural (etapas, fontes, fase)
        if (/output_text\.delta$|reasoning_summary_text\.delta$|function_call_arguments\.delta$|code_interpreter_call\.code_delta$/.test(String(ev?.type || ""))) return;
        setMessages((prev) => {
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (!last || last.role !== "assistant") return prev;
          copy[copy.length - 1] = {
            ...last,
            fase: est.fase,
            atividades: est.atividades,
            resumoAtividades: resumoDasAtividades(est),
            fontes: est.fontes.length ? est.fontes : last.fontes,
            modeloUsado: modeloUsadoDe(est.modelo) || last.modeloUsado || null,
            arquivosAnalisados: est.arquivos,
            blocosCodigo: est.codigo,
            erroStream: est.erro || null,
            incompleto: est.fase === "incompleto",
          };
          return copy;
        });
      },
      onAtividade: (ev) => setMessages((prev) => {
        const i = prev.findIndex((m) => m.mid === mid);
        if (i < 0) return prev;
        const atual = prev[i].atividadeEventos || estadoInicialAtividade({ conversationId: convIdRef.current });
        const proximo = aplicarEventoAoVivo(atual, ev);
        if (proximo === atual) return prev;
        const copy = [...prev];
        copy[i] = { ...copy[i], atividadeEventos: proximo };
        return copy;
      }),
      onModelo: (info) => setMessages((prev) => {
        const i = prev.findIndex((m) => m.mid === mid);
        if (i < 0) return prev;
        const copy = [...prev];
        copy[i] = {
          ...copy[i],
          modeloUsado: modeloUsadoDe(info) || copy[i].modeloUsado || null,
          tentativasModelo: tentativasDe(info),
        };
        return copy;
      }),
      onAbort: () => { coalescedor.flush(); setMessages((prev) => {
        const i = prev.findIndex((m) => m.mid === mid);
        if (i < 0) return prev;
        const copy = [...prev];
        copy[i] = {
          ...copy[i],
          cancelada: true,
          incompleto: true,
          estadoPesquisa: { ...(copy[i].estadoPesquisa || {}), carregando: false, cancelada: true },
          artefatos: (copy[i].artefatos || []).map((a) =>
            a.tipo === "pesquisa" && a.carregando ? { ...a, subtitulo: "cancelada", carregando: false } : a),
          erroStream: "Você interrompeu esta tarefa.",
          passos: cancelarPassos(copy[i].passos || []),
          atividadeEventos: copy[i].atividadeEventos
            ? aplicarEventoAtividade(copy[i].atividadeEventos, {
              event_id: `local-cancel-${mid}-${Date.now()}`,
              task_id: copy[i].atividadeEventos.taskId ?? null,
              conversation_id: copy[i].atividadeEventos.conversationId ?? convIdRef.current ?? null,
              type: "agent.cancelled", status: "cancelled",
              title: "Tarefa cancelada", message: "Você interrompeu esta tarefa.",
              icon: "stop", timestamp: new Date().toISOString(),
            })
            : copy[i].atividadeEventos,
          traco: encerrarTraco(copy[i].traco || tracoVazio(), "incompleto"),
        };
        return copy;
      }); },
      onTool: (bruto) => setMessages((prev) => {
        // o backend às vezes manda o passo dentro de { tool: {...} }
        const toolEv = bruto && typeof bruto.tool === "object" && bruto.tool !== null ? bruto.tool : bruto || {};
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") return prev;

        // trilha do agente: cada ferramenta vira um passo que muda de estado ao vivo
        const passos = [...(last.passos || [])];
        const chave = `${toolEv.tool || ""}|${toolEv.detalhe || ""}`;
        const idx = passos.findIndex((p) => p.chave === chave && p.estado === "executando");
        const passo = {
          chave,
          ferramenta: toolEv.tool || "",
          titulo: textoLegivel(toolEv.titulo) || rotuloDoPasso(toolEv.tool),
          // entrada/saída/detalhe do backend podem vir como JSON bruto
          // da ação: só texto legível entra na trilha (ver textoLegivel)
          detalhe: textoLegivel(toolEv.detalhe),
          entrada: textoLegivel(toolEv.entrada),
          saida: textoLegivel(toolEv.saida),
          estado: toolEv.status || "executando",
          ms: toolEv.ms || 0,
          erro: textoLegivel(toolEv.erro),
          quando: toolEv.quando || Date.now(),
          fontes: Array.isArray(toolEv.fontes) ? toolEv.fontes : [],
        };
        const anterior = passos.findIndex((p) => p.ferramenta === passo.ferramenta && p.estado === "executando");
        if (anterior >= 0 && passo.estado !== "executando") passos[anterior] = { ...passos[anterior], ...passo };
        else if (idx >= 0) passos[idx] = { ...passos[idx], ...passo };
        else passos.push(passo);

        const uniqueFontes = mesclarFontes(last.fontes || [], Array.isArray(toolEv.fontes) ? toolEv.fontes : []);

        let traco = last.traco || tracoVazio();
        const grupoDoPasso = grupoDoTool(toolEv.tool || toolEv.titulo || "");
        traco = aplicarEvento(traco, {
          tipo: toolEv.status === "falhou" ? "erro" : toolEv.status === "executando" ? "abrir" : "fechar",
          chave: grupoDoPasso,
          detalhe: toolEv.detalhe || toolEv.titulo || toolEv.tool || "",
        });
        for (const f of (Array.isArray(toolEv.fontes) ? toolEv.fontes.slice(0, 8) : [])) {
          traco = aplicarEvento(traco, { tipo: "item", chave: "fontes", item: { titulo: f.titulo, url: f.url, dominio: f.domain } });
        }

        copy[copy.length - 1] = {
          ...last,
          passos,
          traco,
          toolTitulo: toolEv.titulo,
          toolStatus: toolEv.status,
          toolName: toolEv.tool,
          fontes: uniqueFontes,
          toolQuando: toolEv.quando || last.toolQuando,
          toolErro: toolEv.status === "falhou" ? (toolEv.erro || "pesquisa indisponível agora") : last.toolErro,
        };
        return copy;
      }),
      onPrint: (p) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") { copy.push({ role: "assistant", text: "", print: p }); return copy; }
        copy[copy.length - 1] = { ...last, print: p };
        return copy;
      }),
      onImage: (url) => setMessages((prev) => {
        if (!url) return prev;
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") {
          copy.push({ role: "assistant", text: "", image: url, passos: [], fontes: [], ts: Date.now() });
          return copy;
        }
        copy[copy.length - 1] = { ...last, image: url };
        return copy;
      }),
      onMidia: (midia) => setMessages((prev) => {
        if (!midia?.embed) return prev;
        const copy = [...prev];
        const last = copy[copy.length - 1];
        // o quadro de mídia pode chegar antes do texto: nesse caso já cria a bolha
        if (!last || last.role !== "assistant") {
          copy.push({ role: "assistant", text: "", midia, passos: [], fontes: [], ts: Date.now() });
          return copy;
        }
        copy[copy.length - 1] = { ...last, midia };
        return copy;
      }),
      onClima: (dados) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") { copy.push({ role: "assistant", text: "", clima: dados }); return copy; }
        copy[copy.length - 1] = { ...last, clima: dados };
        return copy;
      }),
      onWidgetChat: (quadro) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") { copy.push({ role: "assistant", text: "", widgetChat: quadro }); return copy; }
        copy[copy.length - 1] = { ...last, widgetChat: quadro };
        return copy;
      }),
      onDevtool: (dados) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") {
          copy.push({ role: "assistant", text: "", devtool: dados, passos: [], fontes: [], ts: Date.now() });
          return copy;
        }
        copy[copy.length - 1] = { ...last, devtool: dados };
        return copy;
      }),
      onLembrete: (dados) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") {
          copy.push({ role: "assistant", text: "", lembrete: dados, passos: [], fontes: [], ts: Date.now() });
          return copy;
        }
        copy[copy.length - 1] = { ...last, lembrete: dados };
        return copy;
      }),
      onWidget: (spec) => setMessages((prev) => {
        // monta o widget a partir do pedido (tipo + config reais) e grava na chave do painel
        const doPedido = spec?.pedido ? porPalavras(spec.pedido) : null;
        const daSpecSegura = doPedido ? null : daSpec(spec);
        const novo = doPedido
          || (daSpecSegura?.ok ? daSpecSegura.widget : null)
          || criarWidget(spec?.tipo || "texto", { titulo: spec?.titulo });
        const marca = { tipo: novo?.tipo || spec?.tipo, titulo: novo?.titulo || spec?.titulo || "Widget" };
        if (novo) {
          const chave = chaveStorage(usuarioRef.current?.id);
          const atual = carregarWidgets(chave);
          salvarWidgets(chave, [...atual, novo]);
          marca.salvo = true;
          marca.total = atual.length + 1;
        }
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") { copy.push({ role: "assistant", text: "", widgetCriado: marca }); return copy; }
        copy[copy.length - 1] = { ...last, widgetCriado: marca };
        return copy;
      }),
      onPermissao: (perm) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") { copy.push({ role: "assistant", text: "", permissao: perm }); return copy; }
        copy[copy.length - 1] = { ...last, permissao: perm };
        return copy;
      }),
      onArquivo: (arq) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant") { copy.push({ role: "assistant", text: "", arquivo: arq }); return copy; }
        let traco = last.traco || tracoVazio();
        traco = aplicarEvento(traco, { tipo: "abrir", chave: "arquivos", detalhe: "arquivo recebido do agente" });
        traco = aplicarEvento(traco, { tipo: "item", chave: "arquivos", item: { titulo: arq?.nome || "arquivo", tamanho: arq?.conteudo ? String(arq.conteudo).length : 0 } });
        traco = aplicarEvento(traco, { tipo: "fechar", chave: "arquivos" });
        copy[copy.length - 1] = { ...last, arquivo: arq, traco };
        return copy;
      }),
      onReason: (texto) => setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (!last || last.role !== "assistant" || !texto) return prev;
        // só o fato de estar analisando vai para a tela; o conteúdo do
        // raciocínio é privado e não é guardado nem exibido.
        copy[copy.length - 1] = {
          ...last,
          traco: aplicarEvento(last.traco || tracoVazio(), { tipo: "abrir", chave: "pensando", detalhe: "analisando o pedido" }),
        };
        return copy;
      }),
      onDelta: (delta) => coalescedor.empurrar(delta),
      onDone: (info) => {
        if (info.cota) setCotaDia(info.cota);
        coalescedor.flush();
        if (info.conversationId) definirConvId(info.conversationId);
        stream1Ativo = false;
        setMessages((prev) => {
          const i = prev.findIndex((m) => m.mid === mid);
          if (i < 0) return prev;
          const copy = [...prev];
          const last = copy[i];
          if (last?.role === "assistant") {
            let traco = last.traco || tracoVazio();
            traco = linksNoTexto(traco, last.text || "");
            const est = gerenteRef.current?.ler();
            copy[i] = {
              ...last,
              modeloUsado: modeloUsadoDe(info, last.modeloUsado, est?.modelo) || null,
              secs: Math.max(1, Math.round((Date.now() - (last.started ?? Date.now())) / 1000)),
              toolStatus: last.toolStatus === "executando" ? "concluida" : last.toolStatus,
              traco: encerrarTraco(traco),
              fase: est?.fase || last.fase,
              fontes: est?.fontes?.length ? est.fontes : last.fontes,
              atividades: est?.atividades?.length ? est.atividades : last.atividades,
              resumoAtividades: est ? resumoDasAtividades(est) : last.resumoAtividades,
              erroStream: null,
              text: last.text || resumoDoArtefato(last.artefatos || []) || last.text,
            };
          }
          return copy;
        });
        // a resposta terminou sem base: se a pesquisa trouxe fontes, refaz com elas
        void talvezFundamentar();
      },
      onReconectando: (tentativa = 1) => {
        // id fixo: reconexões seguidas substituem o aviso, não empilham
        say("A conexão oscilou. Tentando retomar sem repetir o que já chegou.", "info", "reconectando");
        // e entra no feed da mensagem como connection.reconnecting (evento
        // local real, como o cancelamento): sem isso o status dinâmico
        // seguia mostrando a etapa anterior durante a espera do backoff.
        setMessages((prev) => {
          const i = prev.findIndex((m) => m.mid === mid);
          if (i < 0) return prev;
          const atual = prev[i].atividadeEventos
            || estadoInicialAtividade({ conversationId: convIdRef.current });
          const proximo = aplicarEventoAtividade(atual, {
            event_id: `local-reconectando-${mid}-${tentativa}`,
            task_id: atual.taskId ?? null,
            conversation_id: atual.conversationId ?? convIdRef.current ?? null,
            type: "connection.reconnecting", status: "retrying",
            title: "Reconectando", message: "A conexão oscilou; tentando retomar.",
            icon: "plug", timestamp: new Date().toISOString(),
          });
          if (proximo === atual) return prev;
          const copy = [...prev];
          copy[i] = { ...copy[i], atividadeEventos: proximo };
          return copy;
        });
        void replayAtividade(convIdRef.current);
      },
      onIncompleto: (motivo) => {
        coalescedor.flush();
        if (geracaoRef.current.ehAtual(geracao)) { busyRef.current = false; setBusy(false); }
        setMessages((prev) => {
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (!last || last.role !== "assistant") return prev;
          copy[copy.length - 1] = {
            ...last,
            incompleto: true,
            erroStream: motivo || "A conexão caiu antes do fim.",
            // sem isto o feed ficava "processando" para sempre com o
            // stream já morto; waiting é o estado real (dá para continuar)
            // e o replay abaixo pode trocar pelo desfecho persistido
            atividadeEventos: last.atividadeEventos?.eventos?.length &&
              !last.atividadeEventos.eventos.some((e) => ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type))
              ? aplicarEventoAtividade(last.atividadeEventos, {
                event_id: `local-espera-${last.mid || "msg"}-${Date.now()}`,
                task_id: last.atividadeEventos.taskId ?? null,
                conversation_id: last.atividadeEventos.conversationId ?? convIdRef.current ?? null,
                type: "agent.waiting", status: "waiting",
                title: "Aguardando reconexão", message: motivo || "A conexão caiu antes do fim.",
                icon: "clock", timestamp: new Date().toISOString(),
              })
              : last.atividadeEventos,
            traco: encerrarTraco(last.traco || tracoVazio(), "incompleto"),
          };
          return copy;
        });
        void replayAtividade(convIdRef.current);
      },
      onError: async (message) => {
        if (sinalEnvio.aborted) return; // cancelado nunca vira erro/resposta local
        coalescedor.flush();
        const aviso = `> O servidor do chat não respondeu (${String(message || "erro").slice(0, 60)}). Montando a resposta aqui no navegador com as fontes reais…`;
        setMessages((prev) => {
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (last && last.role === "assistant") {
            copy[copy.length - 1] = {
              ...last,
              text: aviso,
              local: true,
              // encerra a atividade (ex.: reconectando) que ficou ativa:
              // sem terminal, o status seguiria "tentando de novo" para
              // sempre sobre a resposta local. Se já há terminal do agente
              // (completed/failed/cancelled), não inventa um segundo desfecho.
              atividadeEventos: last.atividadeEventos?.eventos?.length &&
                !last.atividadeEventos.eventos.some((e) => ["agent.completed", "agent.failed", "agent.cancelled"].includes(e.type))
                ? aplicarEventoAtividade(last.atividadeEventos, {
                  event_id: `local-falha-${mid}-${Date.now()}`,
                  task_id: last.atividadeEventos.taskId ?? null,
                  conversation_id: last.atividadeEventos.conversationId ?? convIdRef.current ?? null,
                  type: "agent.failed", status: "failed",
                  title: "Falhou", message: "Sem conexão com o servidor.",
                  icon: "error", timestamp: new Date().toISOString(),
                })
                : last.atividadeEventos,
              traco: encerrarTraco(aplicarEvento(last.traco || tracoVazio(), { tipo: "erro", chave: "gerando", detalhe: "servidor sem resposta · montando local" })),
            };
          }
          else copy.push({ role: "assistant", text: aviso, local: true, started: Date.now() });
          return copy;
        });
        try {
          const { texto, dossie } = await responderLocal(text, undefined, { signal: sinalEnvio });
          if (sinalEnvio.aborted) return;
          const spec = {
            tipo: "fontes",
            titulo: `Dossiê · ${String(text).slice(0, 46)}`,
            subtitulo: `${dossie.fontes.length} fontes · montado no navegador`,
            itens: dossie.fontes.slice(0, 14),
            plano: dossie.plano,
            rodape: "modo local · sem backend",
          };
          guardarDossie(text, spec);
          setMessages((prev) => {
            const copy = [...prev];
            const last = copy[copy.length - 1];
            if (last && last.role === "assistant") {
              copy[copy.length - 1] = {
                ...last,
                text: texto,
                local: true,
                secs: Math.max(1, Math.round((Date.now() - (last.started || Date.now())) / 1000)),
                artefatos: [...(last.artefatos || []).filter((a) => a.tipo !== "pesquisa"), spec],
              };
            }
            return copy;
          });
        } catch {
          if (sinalEnvio.aborted) return; // pesquisa local cancelada: mantém o cancelado
          setMessages((prev) => {
            const copy = [...prev];
            const last = copy[copy.length - 1];
            if (last && last.role === "assistant") copy[copy.length - 1] = { ...last, text: aviso };
            return copy;
          });
        }
        say(message);
        if (/limite/i.test(message)) setLimitHit(true);
      },
    });
    if (geracaoRef.current.ehAtual(geracao)) { busyRef.current = false; setBusy(false); }
    return true;
  }, [draft, busy, model, inteligencia, catalogo, say, prints, definirConvId, ferramentaAtiva, agenteSelecionado]);

  // Autorização dada no meio do stream: a retomada espera o busy cair e
  // dispara sozinha (antes caía no guard do send e o clique parecia morto).
  useEffect(() => {
    if (busy || !retomadaPendenteRef.current) return;
    const pedidoId = retomadaPendenteRef.current;
    retomadaPendenteRef.current = null;
    send(null, "continuar", { continuar: pedidoId });
  }, [busy, send]);

  // Ditado: Whisper local (transformers.js) com o reconhecedor do navegador como reserva.
  const stopMic = useCallback(() => {
    setListening(false);
    setMicSecs(0);
    clearInterval(micTimer.current);
    micTimer.current = null;
  }, []);

  const toggleMic = async () => {
    if (gravando) return;
    if (!navigator.mediaDevices?.getUserMedia) { say("Este navegador não dá acesso ao microfone."); return; }
    try {
      const g = await iniciarGravacao({ onNivel: (n) => setNiveis((l) => [...l, n].slice(-28)) });
      gravadorRef.current = g;
      setGravando(true);
      setPausado(false);
      setNiveis([]);
      setMicSecs(0);
      clearInterval(micTimer.current);
      micTimer.current = setInterval(() => setMicSecs((v) => v + 1), 1000);
    } catch {
      say("Não consegui abrir o microfone. Verifique a permissão do navegador.");
    }
  };

  const pararGravacao = async () => {
    const g = gravadorRef.current;
    if (!g) return;
    clearInterval(micTimer.current);
    const blob = await g.parar();
    gravadorRef.current = null;
    setGravando(false);
    setPausado(false);
    audioBlobRef.current = blob;
    setAudioUrl(URL.createObjectURL(blob));
    say("Ouça antes de usar ou descarte.");
  };

  const cancelarGravacao = () => {
    gravadorRef.current?.cancelar();
    gravadorRef.current = null;
    clearInterval(micTimer.current);
    setGravando(false);
    setPausado(false);
    setNiveis([]);
    setAudioUrl(null);
    audioBlobRef.current = null;
    say("Gravação cancelada.");
  };

  const descartarAudio = () => {
    setAudioUrl(null);
    audioBlobRef.current = null;
  };

  const usarAudio = async () => {
    const blob = audioBlobRef.current;
    if (!blob) return;
    setAudioUrl(null);
    say("Transcrevendo o áudio…");
    try {
      const pcm = await voz.audioParaFloat32(blob);
      const texto = await voz.transcrever(pcm);
      if (texto) { setDraft((cur) => (cur ? `${cur} ` : "") + texto); say("Transcrito. Ajuste e envie."); }
      else say("Não entendi o áudio. Tente de novo mais perto do microfone.");
    } catch {
      say("Não consegui transcrever agora. O áudio segue disponível para anexar.");
      setPrints((p) => (p.length >= 8 ? p : [...p, { url: URL.createObjectURL(blob), nome: "audio.webm", tipo: blob.type || "audio/webm", tamanho: blob.size }]));
    } finally {
      audioBlobRef.current = null;
    }
  };

  const soon = (label) => say(`"${label}" está em construção. Não é simulação: simplesmente ainda não existe. 😉`);

  const pick = (label) => {
    setActive(label);
    if (label === "Novo chat") {
      // parar antes de limpar: stream antigo não escreve na conversa nova
      if (busyRef.current || imgBusy || vidBusy) pararGeracao();
      definirConvId(null);
      setMessages([]);
    }
    else if (label === "Codex") navigate("/codex");
    else if (["Indique e Ganhe", "Monetize com SKYNETchat", "Imagens", "Conversas em grupo", "Projetos"].includes(label)) soon(label);
  };

  const redimensionar = useCallback((file, max = 1400) => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onerror = reject;
    fr.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const escala = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * escala);
        c.height = Math.round(img.height * escala);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL("image/jpeg", 0.88));
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  }), []);

  // Ctrl+K / Cmd+K abre a paleta de comandos (desligável no painel)
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        if (lerConfig().paletaAtalhos === false) return;
        e.preventDefault();
        setPaleta((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const exportarConversa = useCallback(() => {
    const blocos = messages
      .filter((m) => (m.text || "").trim())
      .map((m) => ({ tipo: "par", texto: `**${m.role === "user" ? "Você" : "SKYNET"}:** ${m.text}` }));
    const nome = `skynet-conversa-${new Date().toISOString().slice(0, 10)}.md`;
    baixarArquivo(nome, paraMarkdown("Conversa SKYNETchat", blocos));
    say("Conversa exportada em markdown.");
  }, [messages, say]);

  const aoEscolherPaleta = useCallback((item) => {
    if (item.tipo === "rota") {
      window.location.hash = "#" + item.valor;
      if (item.valor === "/") { /* já estamos */ }
      return;
    }
    if (item.tipo === "prompt") {
      setDraft((d) => (d ? d + "\n\n" + item.valor : item.valor));
      return;
    }
    if (item.tipo === "exportar") { exportarConversa(); return; }
    if (item.tipo === "limparMemoria") {
      import("../memoria.js").then((m) => { m.limparMemoria(); say("Memória limpa."); });
      return;
    }
    if (item.tipo === "sistema") {
      const cfg = lerConfig();
      const texto = `tom: ${cfg.tom} · formato: ${cfg.estilo} · raciocínio: ${cfg.raciocinio} · fontes: ${cfg.fontesMax} · leituras: ${cfg.leiturasIntegra}`;
      navigator.clipboard?.writeText(texto).catch(() => {});
      say("Configuração copiada.");
    }
  }, [exportarConversa, say]);

  const fileRef = useRef(null);
  const [arrastando, setArrastando] = useState(false);
  const onFileRef = useRef(null);

  // arrastar e soltar: mesma rotina do botão de anexo
  const aoSoltar = useCallback((ev) => {
    ev.preventDefault();
    setArrastando(false);
    const arquivos = [...(ev.dataTransfer?.files || [])];
    if (!arquivos.length) return;
    arquivos.slice(0, 8).forEach((f) => {
      const falso = { target: { files: [f], value: "" } };
      onFileRef.current?.(falso);
    });
    say(`${arquivos.length} arquivo(s) recebido(s).`);
  }, [say]);
  // anexos: uma rotina só, com limites de tamanho e quantidade
  const receberArquivos = useCallback(async (lista) => {
    const arquivos = [...(lista || [])];
    if (!arquivos.length) return;
    const vagas = Math.max(0, 8 - prints.length);
    if (!vagas) { say("Limite de 8 anexos por mensagem."); return; }
    const aceitos = arquivos.slice(0, vagas);
    if (arquivos.length > vagas) say(`Só cabem mais ${vagas} anexo(s) nesta mensagem.`);
    for (const f of aceitos) {
      const ehImagem = /^image\//.test(f.type);
      if (ehImagem) {
        if (f.size > 40 * 1024 * 1024) { say(`"${f.name}" passa de 40 MB.`); continue; }
        try {
          const url = await redimensionar(f, 1400);
          setPrints((p) => (p.length >= 8 ? p : [...p, { url, nome: f.name || `print-${p.length + 1}.png`, tipo: f.type || "image/png", tamanho: f.size }]));
        } catch { say(`Não consegui abrir "${f.name}".`); }
        continue;
      }
      if (f.size > 20 * 1024 * 1024) { say(`"${f.name}" passa de 20 MB.`); continue; }
      if (ehArquivoDeTexto(f)) {
        try {
          const conteudo = await f.text();
          // conteúdo viaja como anexo estruturado (delimitado no backend),
          // não despejado no campo de digitação
          setPrints((p) => (p.length >= 8 ? p : [...p, {
            url: "", nome: f.name, tipo: f.type || "text/plain", tamanho: f.size,
            texto: conteudo.slice(0, 20000),
          }]));
          say(`"${f.name}" anexado e lido (${Math.min(conteudo.length, 20000)} caracteres vão no pedido).`);
          continue;
        } catch { /* cai no aviso abaixo */ }
      }
      // PDF, doc, planilha: metadado honesto — nome/tipo vão junto e o
      // modelo é avisado de que NÃO leu o conteúdo (sem inventar leitura)
      setPrints((p) => (p.length >= 8 ? p : [...p, { url: "", nome: f.name, tipo: f.type || "application/octet-stream", tamanho: f.size }]));
      say(`"${f.name}" anexado como metadado: esse formato não é lido aqui, e o SKYNET vai dizer isso em vez de inventar o conteúdo.`);
    }
  }, [prints.length, say]);

  const aoColar = useCallback((ev) => {
    const arquivos = [...(ev.clipboardData?.files || [])];
    if (!arquivos.length) return;
    ev.preventDefault();
    receberArquivos(arquivos);
  }, [receberArquivos]);

  const onFile = useCallback(async (event) => {
    const arquivos = [...(event.target.files || [])];
    event.target.value = "";
    await receberArquivos(arquivos);
  }, [receberArquivos]);
  onFileRef.current = onFile;

  const rodarComando = useCallback(async (comando) => {
    setDraft("");
    setMessages((m) => [...m, { role: "user", text: `/${comando.nome} ${comando.args}`.trim() }]);
    const responder = async (contexto, aviso) => {
      if (aviso) setMessages((m) => [...m, { role: "assistant", text: aviso }]);
      const prefCmd = payloadInteligencia(inteligenciaRef.current, catalogo, model);
      const r = await askOnce({ conversationId: convIdRef.current, content: contexto, model: prefCmd.model, modo: prefCmd.modo });
      if (!r.ok) { setMessages((m) => [...m, { role: "assistant", text: r.erro }]); return; }
      if (r.conversationId) definirConvId(r.conversationId);
      setMessages((m) => [...m, { role: "assistant", text: r.texto || "(sem texto)" }]);
    };
    if (comando.nome === "ferramentas") {
      const d = await agentGet("/tools");
      if (!d?.ok) { setMessages((m) => [...m, { role: "assistant", text: `Nao consegui falar com o agente: ${d?.erro ?? "sem resposta"}.` }]); return; }
      setMessages((m) => [...m, { role: "assistant", text: "Ferramentas do agente (execucao real):\n" + d.ferramentas.map((f) => `- ${f.nome}: ${f.desc}`).join("\n") + "\n\nDigite /pesquisar <termo> ou /abrir <url> para usar." }]);
      return;
    }
    if (comando.nome === "pesquisar") {
      if (!comando.args) { say("Use: /pesquisar <termo>"); return; }
      const r = await runTool("web_pesquisar", { consulta: comando.args });
      if (!r?.ok) { setMessages((m) => [...m, { role: "assistant", text: `Ferramenta indisponivel: ${r?.erro ?? "sem resposta"}.` }]); return; }
      const fontes = r.resultados.map((x, i) => `[${i + 1}] ${x.titulo}\n${x.url}`).join("\n");
      const contexto = r.resultados.map((x, i) => `[${i + 1}] ${x.titulo}\n${x.url}\n${x.trecho ?? ""}`).join("\n\n");
      await responder(`Dados obtidos agora (${new Date().toLocaleString("pt-BR")}) por busca na web. Responda em portugues, objetivo, citando as fontes pelo numero:\n\n${contexto}\n\nPergunta: ${comando.args}`, `Busquei agora e encontrei ${r.resultados.length} fontes:\n${fontes}`);
      return;
    }
    if (comando.nome === "abrir") {
      if (!comando.args) { say("Use: /abrir <url https>"); return; }
      const r = await runTool("abrir", { url: comando.args });
      if (!r?.ok) { setMessages((m) => [...m, { role: "assistant", text: `Nao consegui abrir: ${r?.erro ?? "sem resposta"}.` }]); return; }
      await responder(`Conteudo real desta pagina (${r.url}), obtido agora:\n\n${r.texto}\n\nResuma e destaque os pontos principais.`, `Abri "${r.titulo || r.url}" (${r.url}).`);
      return;
    }
    say(`Comando /${comando.nome} nao existe.\n${ajudaComandos()}`);
  }, [model, catalogo, say, definirConvId]);

  const enviar = useCallback((event) => {
    const comando = parseCommand(draft);
    // só o que a interface resolve sozinha fica aqui; /terminal, /sandbox e desconhecidos vão ao servidor
    const LOCAIS = ["pesquisar", "abrir", "ferramentas"];
    if (comando && LOCAIS.includes(comando.nome)) { event.preventDefault(); rodarComando(comando); return; }
    return send(event);
  }, [draft, send, rodarComando]);

  const fecharSheet = useCallback(() => setAcaoSheet(null), []);

  const carregarAvancado = useCallback(async () => {
    setAvancado((a) => ({ ...a, estado: "carregando", erro: "" }));
    try {
      const [respModels, respStatus] = await Promise.all([
        buscarModelos().catch(() => null),
        api("status", { timeoutMs: 20000 }).catch(() => null),
      ]);
      if (!respModels?.ok && !respStatus?.ok) {
        setAvancado({ estado: "erro", dados: null, erro: "Não consegui consultar /models e /status agora." });
        return;
      }
      if (respModels?.ok) setCatalogo(normalizarCatalogo(respModels));
      setAvancado({ estado: "pronto", dados: resumirModelosAvancado(respModels, respStatus), erro: "" });
    } catch {
      setAvancado({ estado: "erro", dados: null, erro: "Sem conexão para consultar modelos e uso." });
    }
  }, []);

  useEffect(() => {
    if (modelOpen && abaMotor === "inteligencia" && avancado.estado === "ocioso") carregarAvancado();
  }, [modelOpen, abaMotor, avancado.estado, carregarAvancado]);

  // Esc fecha o painel do motor (acessibilidade de teclado)
  useEffect(() => {
    if (!modelOpen) return undefined;
    const aoTeclar = (ev) => { if (ev.key === "Escape") setModelOpen(false); };
    window.addEventListener("keydown", aoTeclar);
    return () => window.removeEventListener("keydown", aoTeclar);
  }, [modelOpen]);

  useEffect(() => {
    if (!modelOpen || habilidades.length) return;
    let vivo = true;
    api("skills")
      .then((d) => { if (vivo && d?.ok) setHabilidades(d.habilidades || []); })
      .catch(() => {});
    return () => { vivo = false; };
  }, [modelOpen, habilidades.length]);

  const enviarTexto = useCallback((texto, opcoes = {}) => {
    // Ocupado: NÃO fecha a folha nem perde o texto em silêncio (antes o
    // clique em "Enviar" fechava a folha e o send descartava sem avisar).
    if (busyRef.current) {
      say("Estou executando a tarefa anterior. Aguarde terminar ou toque em parar, depois envie.");
      return false;
    }
    setAcaoSheet(null);
    return send(null, texto, opcoes);
  }, [send, say]);

  const pararGeracao = useCallback(() => {
    // cancela de verdade: aborta o stream do chat (o onAbort marca a
    // mensagem como cancelada, nunca falhou) e a geração de imagem/vídeo.
    // Invalidar a geração impede o envio antigo de desligar o estado
    // "gerando" de um envio novo feito logo em seguida.
    canceladoRef.current = true;
    if (pesquisaTokenRef.current) pesquisaTokenRef.current.cancelada = true;
    geracaoRef.current.invalidar();
    abortRef.current?.abort();
    midiaAbortRef.current?.abort();
    busyRef.current = false;
    setBusy(false);
    setImgBusy(false);
    setVidBusy(false);
    setFase("pensando");
    say("Tarefa cancelada. O que já chegou continua na conversa.");
  }, [say]);

  const continuarGeracao = useCallback(() => {
    if (busyRef.current) { say("Já estou executando. Aguarde ou toque em parar."); return; }
    say("Retomando de onde parou…");
    send(null, "Continue a resposta anterior exatamente de onde parou, sem repetir o que já foi dito.");
  }, [say, send]);

  const autorizarPermissao = useCallback(async (perm, autorizar) => {
    // Sem id o backend não registrou o pedido: avisar, nunca botão morto.
    if (!perm?.id) {
      say("Não consegui registrar esse pedido de autorização no servidor. Peça de novo no chat ou veja em Permissões.");
      return;
    }
    if (!podeDecidir(perm)) return; // já decidindo/resolvido: duplo clique não repete
    // feedback imediato no clique: estado + escolha antes de qualquer rede
    setMessages((prev) => aplicarTransicao(prev, perm.id, "decidindo", null, autorizar ? "autorizar" : "negar"));
    let r;
    try {
      r = await api("permissoes?action=decidir", { method: "POST", body: { id: perm.id, autorizar } });
    } catch (e) {
      // api() lança em falha de rede/timeout: sem este catch o clique sumia
      const msg = "Sem conexão para registrar a decisão. Toque de novo para tentar.";
      setMessages((prev) => aplicarTransicao(prev, perm.id, "erro", msg));
      say(msg);
      return;
    }
    if (!r?.ok) {
      const msg = r?.error || r?.erro || "Não consegui registrar a decisão.";
      setMessages((prev) => aplicarTransicao(prev, perm.id, "erro", msg));
      say(msg);
      return;
    }
    if (!autorizar) {
      setMessages((prev) => aplicarTransicao(prev, perm.id, "negado"));
      say("Pedido negado. Nada foi executado.");
      return;
    }
    // retomada: o agente continua exatamente do ponto onde parou, sem repetir
    // o pedido. Se o stream ainda está fechando (busy), enfileira: o efeito
    // do busy dispara a retomada assim que liberar, sem novo clique.
    setMessages((prev) => aplicarTransicao(prev, perm.id, "autorizado"));
    if (destinoRetomada({ ocupado: busyRef.current }) === "enfileirar") {
      retomadaPendenteRef.current = perm.id;
      say("Autorizado. Retomo assim que a etapa atual fechar…");
      return;
    }
    say("Autorizado. Retomando de onde parei…");
    const aceito = send(null, "continuar", { continuar: perm.id });
    if (aceito === false) retomadaPendenteRef.current = perm.id;
  }, [say, send]);

  const [opcoesOpen, setOpcoesOpen] = useState(false);

  // Resumo da barra: relê o armazenamento só quando a conversa muda de
  // tamanho ou o busy vira — antes lia config+memória+arquivo (parse de
  // localStorage) em TODO render, inclusive a cada delta do stream.
  const barraAgente = useMemo(() => {
    const cfg = lerConfig();
    return {
      resumo: resumoComportamento(cfg),
      memoria: cfg.memoriaAtiva ? `${lerMemoria().length} memórias` : "memória off",
      arquivo: lerArquivo().length,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, busy]);

  return (
    <div className={`app${sidebarCompacta ? " sidebar-compacta" : ""}`}>
      <Sidebar
        open={open} onClose={() => setOpen(false)} active={active} onSelect={pick}
        logged={logged} onLogout={async () => { try { await sair(); } finally { definirConvId(null); setMessages([]); setLogged(false); setActive("Novo chat"); say("Sessão encerrada. Memória local apagada deste navegador."); } }}
        say={say}
        onOpenConv={async (id) => {
          // trocar de conversa gerando: para antes, senão o stream antigo
          // escreve etapas na última mensagem da conversa nova
          if (busyRef.current || imgBusy || vidBusy) pararGeracao();
          const resultado = await abrirConversa(id);
          if (resultado === "ok") setOpen(false);
          else if (resultado === "rede") say("Sem conexão para abrir a conversa. Tente de novo ao reconectar.");
          else if (resultado === "nao-encontrada") say("Esta conversa não existe mais.");
          else say("Não foi possível abrir a conversa.");
        }}
        onDeleteConv={(id) => {
          if (convIdRef.current === id) {
            if (busyRef.current || imgBusy || vidBusy) pararGeracao();
            definirConvId(null); setMessages([]);
          }
          say("Conversa excluída.");
        }}
        draftFill={(text) => { setDraft(text); setOpen(false); }}
        compacta={sidebarCompacta}
        onAlternarCompacta={alternarSidebarCompacta}
      />

      <header className="topbar m-top">
        <button type="button" className="icon-btn" onClick={() => setOpen(true)} aria-label="Histórico e menu" aria-expanded={open} aria-controls="skynet-sidebar">
          <IconMenu />
        </button>

        <div className="m-brand">
          <Simbolo tamanho={17} cor="var(--red)" />
          <Logotipo tamanho={17} />
          <span className="m-brand-tag">{rotuloInteligencia}</span>
          <span className={`topbar-estado topbar-estado-movel ${estadoCabecalho.classe}`} role="status">
            <i aria-hidden="true" /><span>{estadoCabecalho.rotulo}</span>
          </span>
        </div>

        <div className="topbar-ctx">
          <strong>{tituloSessao}</strong>
          <small className={`topbar-estado ${estadoCabecalho.classe}`} role="status">
            <i aria-hidden="true" />
            <span>{estadoCabecalho.rotulo}{messages.length ? ` · ${messages.length} mensagens nesta sessão` : ""}</span>
          </small>
        </div>

        <div className="topbar-acoes">
          <button
            type="button"
            className="topbar-modelo"
            onClick={() => { setModelOpen((v) => !v); setPlusOpen(false); }}
            aria-label="Escolher modelo"
            aria-expanded={modelOpen}
          >
            <i aria-hidden="true" />
            {labelFor(model)}
          </button>
          <button type="button" className="icon-btn" onClick={alternarTema} aria-label="Alternar tema claro e escuro" title="Alternar tema">
            <span className="ico-sol" aria-hidden="true"><IconSun width={17} height={17} /></span>
            <span className="ico-lua" aria-hidden="true"><IconMoon width={17} height={17} /></span>
          </button>
          <button type="button" className="icon-btn" onClick={() => pick("Novo chat")} aria-label="Nova conversa" title="Nova conversa">
            <IconChatPlus />
          </button>
          <button
            type="button"
            className={`icon-btn m-opcoes${opcoesOpen ? " on" : ""}`}
            onClick={() => setOpcoesOpen((v) => !v)}
            aria-label="Opções"
            aria-expanded={opcoesOpen}
          >
            <IconTools width={18} height={18} />
          </button>
        </div>

        {opcoesOpen && (
          <>
            <button type="button" className="m-sheet-fundo" aria-label="Fechar opções" onClick={() => setOpcoesOpen(false)} />
            <div className="m-sheet" role="dialog" aria-label="Opções do app">
              <div className="m-sheet-topo">
                <b>Opções</b>
                <button type="button" className="m-sheet-x" onClick={() => setOpcoesOpen(false)} aria-label="Fechar">✕</button>
              </div>
              <button type="button" className="m-sheet-item" onClick={() => { setOpcoesOpen(false); setModelOpen(true); }}>
                <span>Motor e modelo</span>
                <small>{labelFor(model)} · {rotuloInteligencia}</small>
              </button>
              <button type="button" className="m-sheet-item" onClick={() => { setOpcoesOpen(false); exportarConversa(); }}>
                <span>Exportar conversa</span>
                <small>baixar em .md</small>
              </button>
              <a className={`m-sheet-item${atrasados ? " alerta" : ""}`} href="#/lembretes" onClick={() => setOpcoesOpen(false)}>
                <span>Lembretes</span>
                <small>{atrasados ? `${atrasados} atrasado(s)` : "o que o chat anotou"}</small>
              </a>
              <a className="m-sheet-item" href="#/ferramentas" onClick={() => setOpcoesOpen(false)}>
                <span>Ferramentas do agente</span>
                <small>fontes, memória, habilidades</small>
              </a>
              <button
                type="button"
                className="m-sheet-item"
                onClick={() => {
                  const next = document.documentElement.dataset.theme === "white" ? "black" : "white";
                  document.documentElement.dataset.theme = next;
                  gravarLocal("skynet-theme-bg", next);
                  setOpcoesOpen(false);
                }}
              >
                <span>Tema</span>
                <small>{document.documentElement.dataset.theme === "white" ? "claro" : "escuro"} · toque para alternar</small>
              </button>
              <Link to="/account?tab=assinatura" className="m-sheet-item destaque" onClick={() => setOpcoesOpen(false)}>
                <span>Assinar PRO</span>
                <small>até 400 mensagens por dia</small>
              </Link>
              {logged && (
                <button type="button" className="m-sheet-item" onClick={() => { setOpcoesOpen(false); abrirSino(); }}>
                  <span>Notificações</span>
                  <small>{unread > 0 ? `${unread} nova(s)` : "nada por aqui"}</small>
                </button>
              )}
            </div>
          </>
        )}
      </header>

      <main
        className={"stage" + (arrastando ? " stage-arrastando" : "")}
        ref={stageRef}
        onScroll={() => { lendoAntigoRef.current = !pertoDoFim(); }}
        onDragOver={(e) => { e.preventDefault(); if (!arrastando) setArrastando(true); }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setArrastando(false); }}
        onDrop={aoSoltar}
      >
        {carregandoConversa ? (
          <section className="thread" aria-label="Carregando conversa">
            <SkeletonLoader linhas={4} rotulo="Carregando conversa…" />
          </section>
        ) : messages.length === 0 ? (
          <section className="hero">
            {climaHome.posicao === "antes" ? <ClimaHome /> : null}
            <p className="hero-eyebrow">INTELIGÊNCIA OPERACIONAL · AO VIVO</p>
            <h1>O que vamos <span className="red">executar</span> agora?</h1>
            <p className="hero-sub">Pesquisa na web, sites, imagens, vídeo, clima, arquivos e widgets: o SKYNET faz e mostra o resultado aqui.</p>
            <div className="hero-cards">
              {actions.map(({ label, icon: Icon, color, desc }) => (
                <button
                  key={label}
                  type="button"
                  className="hero-card"
                  aria-haspopup="dialog"
                  onClick={() => (ACOES[label] ? setAcaoSheet(label) : setDraft(label))}
                >
                  <span className="hero-card-icone">
                    <Icon width={18} height={18} />
                  </span>
                  <span className="hero-card-texto">
                    <b>{label}</b>
                    <small>{desc || "executar agora"}</small>
                  </span>
                  <span className="hero-card-seta" aria-hidden="true">→</span>
                </button>
              ))}
            </div>
            {climaHome.posicao === "depois" ? <ClimaHome /> : null}
            <RestaurarClima />
            <p className="hero-dica">Enter envia · Shift+Enter quebra linha · plano gratuito: até 40 mensagens/dia · SKYNETchat em ALPHA (teste ativo, pode falhar)</p>
          </section>
        ) : (
          <section className="thread">
            {busy && (
              <div className="ao-vivo-selo" aria-live="polite">
                <span className="ao-vivo-ponto" />
                AO VIVO · {segundosAoVivo}s
              </div>
            )}
            {messages.map((message, index) => (
              <article key={index} className={`bubble ${message.role}${message.image ? " with-img" : ""}`}>
                <div className="bubble-meta">
                  <span className={`bubble-quem ${message.role}`}>{message.role === "assistant" ? "SKYNET" : "Você"}</span>
                  {message.role === "assistant" && message.fase && message.fase !== "ocioso" &&
                    !(message.atividadeEventos?.eventos?.length > 0) && (
                    <StreamingStatus
                      fase={message.fase}
                      segundos={message.secs || 0}
                      erro={message.erroStream}
                      incompleto={message.incompleto}
                    />
                  )}
                  {message.role === "assistant" && message.modeloUsado && (
                    <span className="modelo-usado" title={`modelo usado: ${message.modeloUsado}`}>
                      {labelFor(message.modeloUsado)}
                    </span>
                  )}
                  {message.role === "assistant" && (() => {
                    const fb = resumoFallback({ modeloPedido: message.modeloPedido, modeloUsado: message.modeloUsado, tentativas: message.tentativasModelo });
                    return fb ? (
                      <span className="modelo-usado fallback" role="note"
                        title={`fallback do roteador: ${fb.falharam.join(", ") || "tentativa anterior"} não respondeu; quem respondeu foi ${fb.usado}`}>
                        fallback · {fb.total} tentativas
                      </span>
                    ) : null;
                  })()}
                  {message.role === "assistant" && !message.modeloUsado && message.modeloPedido && !busy && message.secs && (
                    <span className="modelo-usado sem-dado" title="o servidor não informou qual modelo respondeu">
                      modelo não informado
                    </span>
                  )}
                  <time>{message.ts ? new Date(message.ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : ""}</time>
                </div>
                {editIdx === index ? (
                  <>
                    <textarea className="edit-area" value={editText} onChange={(e) => setEditText(e.target.value)} rows={3} aria-label="Editando mensagem" />
                    <span className="edit-row">
                      <button type="button" className="cancelar" onClick={() => setEditIdx(-1)}>Cancelar</button>
                      <button type="button" className="guardar" onClick={guardarEdicao}>Guardar</button>
                    </span>
                  </>
                ) : (
                  <>
                    {message.role === "assistant" && message.atividades && message.atividades.length > 0 &&
                      !(message.atividadeEventos?.eventos?.length > 0) && (
                      <ActivityTimeline
                        atividades={message.atividades}
                        resumo={message.resumoAtividades}
                        fontes={message.fontes || []}
                        arquivos={message.arquivosAnalisados || []}
                        codigo={message.blocosCodigo || []}
                        aoAbrirFonte={(item) => {
                          const fonte = (message.fontes || []).find((f) => f.url === item.url);
                          if (fonte) window.open(fonte.url, "_blank", "noopener");
                        }}
                      />
                    )}
                    {/* trilha única: com eventos estruturados o Manager é a
                        trilha; o Traco (fases do streaming) duplicaria a
                        mesma atividade. Fontes seguem no SourcesPanel. */}
                    {message.role === "assistant" && !(message.atividades && message.atividades.length) &&
                      !(message.atividadeEventos?.eventos?.length > 0) &&
                      message.traco && message.traco.ordem.length > 0 && (
                      <Traco
                        traco={message.traco}
                        aoVivo={busy && index === messages.length - 1 && !message.traco.fim}
                      />
                    )}
                    {message.role === "assistant" && message.atividadeEventos?.eventos?.length > 0 && (
                      <AgentActivityManager
                        key={message.mid || message.atividadeEventos.taskId || message.id || index}
                        estado={message.atividadeEventos}
                        compacto
                        trabalhoExternoRodando={!message.cancelada && (message.artefatos || []).some((a) => a.tipo === "pesquisa" && a.carregando)}
                      />
                    )}
                    {message.role === "assistant" && !(message.atividadeEventos?.eventos?.length > 0) &&
                      !(message.atividades && message.atividades.length > 0) &&
                      message.passos && message.passos.length > 0 && (() => {
                      const viva = message.passos.some((p) => p.estado === "executando");
                      const progresso = progressoExecucao(message.passos);
                      const total = progresso.total;
                      const pct = progresso.percentual ?? 0;
                      const ferramentas = ferramentasUsadas(message.passos);
                      const segundos = message.passos.reduce((acc, p) => acc + (Number(p.ms) || 0), 0) / 1000;
                      const aberto = traceAberto[index] ?? viva;
                      return (
                        <div className={`trilha${viva ? " viva" : ""}`}>
                          <button
                            type="button"
                            className="trilha-topo"
                            aria-expanded={aberto}
                            onClick={() => setTraceAberto((v) => ({ ...v, [index]: !aberto }))}
                          >
                            <span className="trilha-aro" aria-hidden="true">
                              {viva ? <i className="trilha-pulso" /> : <b>{total}</b>}
                            </span>
                            <span className="trilha-resumo">
                              <b>{viva ? "Executando" : message.cancelada ? "Tarefa cancelada" : "Etapas e ferramentas"}</b>
                              <small>
                                {progresso.rotulo}
                                {ferramentas.length ? ` · ${ferramentas.join(", ")}` : ""}
                                {!viva && segundos > 0 ? ` · ${segundos.toFixed(1)}s` : ""}
                              </small>
                            </span>
                            <span
                              className="trilha-progresso"
                              role="progressbar"
                              aria-label="Progresso da tarefa"
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={pct}
                            >
                              <i style={{ width: `${viva ? Math.max(pct, 8) : pct}%` }} />
                            </span>
                            <span className="trilha-seta" aria-hidden="true">{aberto ? "▾" : "▸"}</span>
                          </button>
                          {aberto && (
                            <ol className="trilha-passos">
                              {[...message.passos]
                                .sort((a, b) => (a.quando ?? 0) - (b.quando ?? 0))
                                .map((p, i) => (
                                <li key={i} className={`trilha-passo ${p.estado}`}>
                                  <span className="trilha-marca" aria-hidden="true">
                                    <span className="trilha-icone">
                                      {(() => {
                                        const marca = marcaDe(`${p.ferramenta || ""} ${p.titulo || ""} ${p.detalhe || ""}`);
                                        return marca ? <Suspense fallback={ICONES_PASSO[p.ferramenta] || "•"}><Marca slug={marca} size={13} /></Suspense> : (ICONES_PASSO[p.ferramenta] || "•");
                                      })()}
                                    </span>
                                  </span>
                                  <div className="trilha-corpo">
                                    <div className="trilha-linha">
                                      <b>{p.titulo}</b>
                                      {p.ferramenta ? <code className="trilha-ferramenta">{p.ferramenta}</code> : null}
                                      {p.ms ? <em className="trilha-tempo">{(p.ms / 1000).toFixed(1)}s</em> : null}
                                      {p.estado === "executando" ? <em className="trilha-tempo vivo">agora</em> : null}
                                      {p.estado === "falhou" ? <em className="trilha-tempo erro">falhou</em> : null}
                                      {p.estado === "cancelada" ? <em className="trilha-tempo erro">cancelada</em> : null}
                                    </div>
                                    {textoLegivel(p.detalhe) ? <p className="trilha-detalhe">{textoLegivel(p.detalhe)}</p> : null}
                                    {textoLegivel(p.entrada) ? <code className="trilha-codigo">{textoLegivel(p.entrada)}</code> : null}
                                    {textoLegivel(p.saida) ? <p className="trilha-saida">{textoLegivel(p.saida)}</p> : null}
                                    {p.estado === "falhou" && textoLegivel(p.erro) ? <p className="trilha-erro">{textoLegivel(p.erro)}</p> : null}
                                    {p.fontes && p.fontes.length > 0 && (
                                      <span className="fontes-chips">
                                        {p.fontes.map((f, j) => (
                                          <a key={j} href={f.url} target="_blank" rel="noopener noreferrer" className="fonte-chip" title={f.url}>
                                            <Suspense fallback={null}><FavReal url={f.url} titulo={f.titulo} size={13} /></Suspense>
                                            <span>{f.titulo || f.url}</span>
                                          </a>
                                        ))}
                                      </span>
                                    )}
                                  </div>
                                </li>
                              ))}
                            </ol>
                          )}
                        </div>
                      );
                    })()}
                    {message.image && <img src={message.image} alt="imagem gerada" className="gen-img" />}
                    {message.imagemEstado && message.imagemEstado !== "pronta" && (
                      <ImagemGeracao
                        message={message}
                        aoCancelar={cancelarImagem}
                        aoRetentar={() => retentarImagem(message)}
                      />
                    )}
                    {message.video && <video src={message.video} controls playsInline className="gen-video" />}
                    {message.anexos && message.anexos.length > 0 && (
                      <div className="bubble-prints">
                        {message.anexos.map((a, k) => {
                          const imagem = /^image\//.test(a.tipo || "") || (a.url || "").startsWith("data:image");
                          if (!imagem) {
                            return (
                              <span className="bubble-arquivo" key={k}>
                                <b>{a.nome || "arquivo"}</b>
                                <small>{a.tamanho ? tamanhoLegivel(a.tamanho) : (a.tipo || "").split("/")[1] || "anexo"}</small>
                                {a.url ? <a href={a.url} target="_blank" rel="noopener noreferrer">abrir</a> : null}
                              </span>
                            );
                          }
                          return (
                            <button
                              type="button"
                              className="bubble-print"
                              key={k}
                              aria-label={`ampliar ${a.nome || "print"}`}
                              onClick={() => setZoom({ url: a.url, alt: a.nome, nome: a.nome })}
                            >
                              <img src={a.url} alt={a.nome} loading="lazy" />
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {message.clima && <Suspense fallback={null}><WidgetChat quadro={{ tipo: "clima", dados: message.clima }} /></Suspense>}
                    {message.widgetChat && (
                      <Suspense fallback={null}>
                        <WidgetChat quadro={message.widgetChat} aoPedirDeNovo={(texto) => send(null, texto)} />
                      </Suspense>
                    )}
                    {message.permissao && (() => {
                      const estadoPerm = estadoCartao(message.permissao);
                      return (
                      <div className="perm-card" data-estado={estadoPerm} aria-busy={estadoPerm === "decidindo"}>
                        <div className="perm-card-topo">
                          <strong>{estadoPerm === "autorizado" ? "Autorizado" : estadoPerm === "negado" ? "Pedido negado" : "Autorização necessária"}</strong>
                          <span>{message.permissao.rotulo || message.permissao.ferramenta}</span>
                        </div>
                        <p>{message.permissao.resumo || "o SKYNET quer executar esta ação"}</p>
                        {estadoPerm === "sem-id" && (
                          <p className="perm-erro" role="alert">Não consegui registrar este pedido no servidor, então não há o que autorizar aqui. Peça de novo no chat.</p>
                        )}
                        {(estadoPerm === "pendente" || estadoPerm === "erro" || estadoPerm === "decidindo") && (
                        <div className="perm-card-acoes">
                          <button type="button" className="perm-ok" disabled={estadoPerm === "decidindo"} aria-disabled={estadoPerm === "decidindo"} onClick={() => autorizarPermissao(message.permissao, true)}>
                            {decisaoEmCurso(message.permissao, true) && <span className="perm-spinner" aria-hidden="true" />}
                            {rotuloBotaoDecisao(message.permissao, true)}
                          </button>
                          <button type="button" className="perm-no" disabled={estadoPerm === "decidindo"} aria-disabled={estadoPerm === "decidindo"} onClick={() => autorizarPermissao(message.permissao, false)}>
                            {decisaoEmCurso(message.permissao, false) && <span className="perm-spinner" aria-hidden="true" />}
                            {rotuloBotaoDecisao(message.permissao, false)}
                          </button>
                          <a className="perm-link" href="#/permissoes">Permissões</a>
                        </div>
                        )}
                        {estadoPerm === "decidindo" && (
                          <p className="perm-decidindo" role="status">
                            {message.permissao.escolha === "negar" ? "Registrando a negação…" : "Registrando a autorização…"}
                          </p>
                        )}
                        {estadoPerm === "erro" && (
                          <p className="perm-erro" role="alert">{message.permissao.erroDecisao} Toque de novo para tentar.</p>
                        )}
                        {estadoPerm === "autorizado" && <p className="perm-resolvido">Retomando a execução…</p>}
                        {estadoPerm === "negado" && <p className="perm-resolvido">Nada foi executado.</p>}
                      </div>
                      );
                    })()}
                    {message.print && <Suspense fallback={null}><NavegadorAoVivo alvo={message.print.alvo} inicial={message.print.url} provedor={message.print.provedor} /></Suspense>}
                    {message.devtool && (
                      <div className="dev-mini">
                        <div className="dev-mini-topo">
                          <b>{message.devtool.resumo || message.devtool.acao}</b>
                          <button
                            type="button"
                            onClick={() => {
                              const d = message.devtool;
                              const txt = d.saida ?? d.uuids?.join("\n") ?? d.iso ?? d.explicacao
                                ?? (d.camelCase ? `camel: ${d.camelCase}\nsnake: ${d.snake_case}\nkebab: ${d["kebab-case"]}\nPascal: ${d.PascalCase}` : "")
                                ?? JSON.stringify(d, null, 2);
                              navigator.clipboard?.writeText(String(txt));
                              say("Resultado copiado.");
                            }}
                          >
                            copiar
                          </button>
                        </div>
                        <pre className="dev-mini-saida">{
                          message.devtool.saida
                          ?? (message.devtool.uuids ?? []).join("\n")
                          ?? (message.devtool.explicacao ? `${message.devtool.expressao} → ${message.devtool.explicacao}` : null)
                          ?? (message.devtool.iso ? `${message.devtool.iso} · ${message.devtool.sao_paulo ?? ""}` : null)
                          ?? (message.devtool.hex ? `${message.devtool.hex} · ${message.devtool.rgb ?? ""} · ${message.devtool.hsl ?? ""}` : null)
                          ?? (message.devtool.mb ? `${message.devtool.mb} MB · ${message.devtool.gb} GB` : null)
                          ?? (message.devtool.camelCase ? `camelCase: ${message.devtool.camelCase}\nsnake_case: ${message.devtool.snake_case}\nkebab-case: ${message.devtool["kebab-case"]}\nPascalCase: ${message.devtool.PascalCase}` : null)
                          ?? (message.devtool.palavras !== undefined ? `${message.devtool.palavras} palavras · ${message.devtool.caracteres} caracteres · ${message.devtool.linhas} linha(s)` : null)
                          ?? "Resultado estruturado pronto — use copiar para ver o conteúdo completo."
                        }</pre>
                      </div>
                    )}
                    {message.lembrete && (
                      <a className="lem-mini" href="#/lembretes">
                        <span className="lem-mini-ico" aria-hidden="true">◷</span>
                        <span className="lem-mini-txt">
                          <b>{message.lembrete.titulo}</b>
                          <small>
                            {message.lembrete.quando
                              ? new Date(message.lembrete.quando).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
                              : "sem horário"}
                            {" · abrir lembretes →"}
                          </small>
                        </span>
                      </a>
                    )}
                    {message.widgetCriado && (
                      <a className="criado-card" href="#/widgets">
                        <b>{message.widgetCriado.salvo ? "Widget salvo no painel" : "Widget pronto"}</b>
                        <span>{message.widgetCriado.titulo}</span>
                        <em>
                          {message.widgetCriado.salvo
                            ? `Abrir painel (${message.widgetCriado.total}) →`
                            : "Abrir painel →"}
                        </em>
                      </a>
                    )}
                    {message.arquivo && (
                      <div className="arq-card">
                        <div>
                          <b>{message.arquivo.nome}</b>
                          <span>{new Blob([message.arquivo.conteudo ?? ""]).size} bytes · {message.arquivo.mime}</span>
                        </div>
                        <button type="button" onClick={() => {
                          const blob = new Blob([message.arquivo.conteudo ?? ""], { type: message.arquivo.mime || "text/plain" });
                          const a = document.createElement("a");
                          a.href = URL.createObjectURL(blob);
                          a.download = message.arquivo.nome;
                          a.click();
                          URL.revokeObjectURL(a.href);
                        }}>Baixar</button>
                      </div>
                    )}
                    {message.midia && message.midia.embed && (
                      <Suspense fallback={null}><MediaPlayer
                        compacto
                        provedor={message.midia.provedor}
                        url={message.midia.url}
                        embed={message.midia.embed}
                        titulo={message.midia.titulo}
                        aviso={message.midia.aviso}
                      /></Suspense>
                    )}
                    {(message.image && !message.text) || ["gerando", "erro", "cancelada"].includes(message.imagemEstado) ? null : (
                      separarArtefatos(message.text || "").map((parte, pi) =>
                        parte.tipo === "artefato" ? (
                          <Suspense key={"a" + pi} fallback={null}><Artefato spec={parte.spec} /></Suspense>
                        ) : (
                          <ResponseStream
                            key={"t" + pi}
                            vivo={message.role === "assistant" && busy && index === messages.length - 1}
                            incompleto={Boolean(message.incompleto || message.erroStream)}
                          >
                            <RichText
                              texto={parte.conteudo}
                              vivo={false}
                              fontes={message.fontes}
                            />
                          </ResponseStream>
                        )
                      )
                    )}
                    {(message.artefatos || (message.artefato ? [message.artefato] : [])).map((spec, ai) => (
                      <Suspense key={"art" + ai} fallback={null}><Artefato spec={spec} /></Suspense>
                    ))}
                    {message.role === "assistant" && message.fontes && message.fontes.length > 0 && (
                      <>
                        <SourcesPanel fontes={normalizarFontes(message.fontes)} />
                        {message.toolQuando && (
                          <span className="fontes-nota">dados obtidos em {formatHora(message.toolQuando)}</span>
                        )}
                      </>
                    )}
                    {message.role === "assistant" && message.notaInteligencia && (
                      <p className="nota-inteligencia" role="note">{message.notaInteligencia}</p>
                    )}
                    {message.role === "assistant" && (busy || imgBusy || vidBusy) && index === messages.length - 1 && (
                      <GenerationControls gerando aoParar={pararGeracao} />
                    )}
                    {message.role === "assistant" && !busy && (message.erroStream || message.incompleto) && (
                      <GenerationControls
                        podeContinuar
                        aoContinuar={continuarGeracao}
                        aoCopiar={() => { navigator.clipboard?.writeText(message.text || ""); say("Resposta copiada."); }}
                        aoRegenerar={() => { setDraft(String(message.text || "").slice(0, 200)); say("Trecho no campo para ajustar."); }}
                      />
                    )}
                    <span className="bubble-actions">
                      {message.secs && !message.traco?.fim ? <small className="worked">Trabalhou por {message.secs}s</small> : null}
                      {message.role === "user" && !busy && <button type="button" onClick={() => comecarEdicao(index)}>Editar</button>}
                      {!busy && (
                        <AcoesMensagem
                          id={`m${message.id || index}`}
                          texto={message.text}
                          papel={message.role}
                          say={say}
                          aoRegenerar={message.role === "assistant" ? () => {
                            const anterior = [...messages].slice(0, index).reverse().find((m) => m.role === "user");
                            if (anterior?.text) { setDraft(anterior.text); say("Pedido de volta no campo. Ajuste e envie."); }
                          } : null}
                        />
                      )}
                    </span>
                  </>
                )}
              </article>
            ))}
            {busy && messages[messages.length - 1]?.text === "" && !messages[messages.length - 1]?.toolStatus && (
              <article className="bubble assistant typing-bubble" aria-live="polite">
                <span className="tb-pontos" aria-hidden="true"><i /><i /><i /></span>
                <em>SKYNET está escrevendo</em>
              </article>
            )}
          </section>
        )}
      </main>

      {bellOpen && (
        <div className="notif-panel">
          <b className="notif-title">NOTIFICAÇÕES</b>
          {notifs.length === 0 && <p className="notif-empty">Nenhuma notificação.</p>}
          {notifs.map((n) => (
            <div key={n.id} className={"notif-item" + (n.read ? "" : " nova")}>
              <b>{n.title}</b>
              <p>{n.body}</p>
              <small>{new Date(n.created_at).toLocaleString("pt-BR")}</small>
            </div>
          ))}
        </div>
      )}

      {messages.length > 0 && !ehDev && (
        <Link to="/account?tab=assinatura" className="pro-link">Assinar SKYNETchat PRO →</Link>
      )}
      {ehDev && (
        <div className="dev-selo" title="Conta de desenvolvedor: sem limites e com todas as ferramentas liberadas">
          DEV · sem limites
        </div>
      )}

      {limitHit && !ehDev && (
        <div className="limit-modal" role="dialog" aria-modal="true" aria-label="Limite diário atingido">
          <div className="limit-card">
            <h3>Seu limite diário acabou</h3>
            <p>Continue exatamente de onde parou. Sem cortes. Sem limites. Do jeito que você quer.</p>
            <Link to="/account?tab=assinatura" className="limit-cta" onClick={() => setLimitHit(false)}>Ver plano PRO →</Link>
            <button type="button" className="limit-alt" onClick={() => setLimitHit(false)}>Já tenho acesso</button>
          </div>
        </div>
      )}

      <AcaoSheet acao={acaoSheet} onFechar={fecharSheet} onEnviar={enviarTexto} />

      <div className="barra-agente">
        <button type="button" onClick={() => { window.location.hash = "#/ferramentas"; }}>
          {barraAgente.resumo}
        </button>
        <span className="barra-sep">·</span>
        <span>{barraAgente.memoria}</span>
        <span className="barra-sep">·</span>
        <span>{barraAgente.arquivo} no arquivo</span>
        {rotuloCota({ logged, plano: ehDev ? { role: "dev" } : null, cota: cotaDia }) ? (
          <>
            <span className="barra-sep">·</span>
            <span className="barra-cota">{rotuloCota({ logged, plano: ehDev ? { role: "dev" } : null, cota: cotaDia })}</span>
          </>
        ) : null}
        <button
          type="button"
          className="barra-densidade"
          title="densidade da conversa"
          onClick={() => setDensidade((d) => (d === "confortavel" ? "compacta" : d === "compacta" ? "ampla" : "confortavel"))}
        >
          {densidade === "compacta" ? "compacta" : densidade === "ampla" ? "ampla" : "confortável"}
        </button>
      </div>
      {rascunhoSalvo && !draft.trim() && !busy ? (
        <div className="rascunho-faixa">
          <span>rascunho de {new Date(rascunhoSalvo.quando).toLocaleString("pt-BR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
          <b>{rascunhoSalvo.texto.slice(0, 68)}{rascunhoSalvo.texto.length > 68 ? "…" : ""}</b>
          <button type="button" onClick={() => { setDraft(rascunhoSalvo.texto); setRascunhoSalvo(null); }}>usar</button>
          <button type="button" className="ghost" onClick={() => { apagarRascunho(); setRascunhoSalvo(null); }}>descartar</button>
        </div>
      ) : null}
      {(busy || gravando) && (
        <IndicadorProcesso fase={gravando ? "documento" : faseFinal()} segundos={segundosAoVivo} />
      )}
      <form className="dock m-dock" onSubmit={enviar}>
        <PreviaAnexos
          itens={prints}
          aoAbrir={(item) => {
            const imagem = /^image\//.test(item.tipo || "") || (item.url || "").startsWith("data:image");
            if (imagem && item.url) setZoom({ url: item.url, alt: item.nome, nome: item.nome });
            else if (item.url) window.open(item.url, "_blank", "noopener");
          }}
          aoRemover={(i) => setPrints((l) => l.filter((_, k) => k !== i))}
        />
        {(ferramentaAtiva || agenteSelecionado !== "auto" || prints.length > 0) && (
          <div className="composer-ativos" aria-label="Recursos ativos neste envio">
            {ferramentaAtiva && (
              <span className="composer-ativo">
                Ferramenta: {ferramentaAtiva.rotulo || ferramentaAtiva.nome}
                <button type="button" aria-label="Desarmar ferramenta" onClick={() => setFerramentaAtiva(null)}>×</button>
              </span>
            )}
            {agenteSelecionado !== "auto" && (
              <span className="composer-ativo">
                Agente: {agentePorId(agenteSelecionado).rotulo}
                <button type="button" aria-label="Voltar agente para automático" onClick={() => trocarAgente("auto")}>×</button>
              </span>
            )}
            {prints.length > 0 && (
              <span className="composer-ativo" title={resumoAnexos(prints)}>
                {prints.length} anexo(s) vão no pedido
              </span>
            )}
          </div>
        )}
        <div className="m-tools" role="toolbar" aria-label="Pesquisa e recursos">
          <button type="button" className="m-tool" onClick={() => setAcaoSheet("Pesquisar na web agora")}><IconSearch width={13} height={13} /> Pesquisar web</button>
          <button type="button" className="m-tool" onClick={() => setAcaoSheet("Gerar uma imagem")}><IconImage width={13} height={13} /> Criar imagem</button>
          <button
            type="button"
            className={`m-tool${ferramentaAtiva?.nome === "web_pesquisar" ? " on" : ""}`}
            aria-pressed={ferramentaAtiva?.nome === "web_pesquisar"}
            title="Arma a pesquisa web real para o próximo envio"
            onClick={() => {
              setFerramentaAtiva((atual) => (atual?.nome === "web_pesquisar" ? null : { nome: "web_pesquisar", args: {}, rotulo: "Pesquisa web" }));
              say(ferramentaAtiva?.nome === "web_pesquisar" ? "Pesquisa web desarmada." : "Pesquisa web armada: o próximo envio pesquisa de verdade, com fontes.");
            }}
          ><IconGlobe width={13} height={13} /> Investigar</button>
          <button
            type="button"
            className={`m-tool${agenteSelecionado === "programador" ? " on" : ""}`}
            aria-pressed={agenteSelecionado === "programador"}
            title="Seleciona o agente Programador no backend"
            onClick={() => {
              const novo = agenteSelecionado === "programador" ? "auto" : "programador";
              trocarAgente(novo);
              say(novo === "programador" ? "Agente Programador selecionado." : "Agente voltou para Automático.");
            }}
          ><IconCode width={13} height={13} /> Código</button>
          <button type="button" className="m-tool" onClick={() => { window.location.hash = "#/ferramentas"; }}><IconTools width={13} height={13} /> Ferramentas</button>
        </div>

        <div className={`m-campo${expandido ? " expandido" : ""}`}>
        {expandido ? (
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={aoColar}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (draft.trim() || prints.length) event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={PLACEHOLDERS[ph]}
            aria-label="Mensagem"
            rows={5}
            autoFocus
          />
        ) : (
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={aoColar}
            placeholder={PLACEHOLDERS[ph]}
            aria-label="Mensagem"
          />
        )}
          <div className="m-campo-lado">
        {draft.length > 0 && (
          <span className="dock-contador" aria-live="polite">
            {draft.length > 1200 ? <b>{draft.length}</b> : draft.length}
          </span>
        )}
        <button
          type="button"
          className={`dock-expandir${expandido ? " on" : ""}`}
          aria-label={expandido ? "recolher campo" : "expandir campo"}
          aria-pressed={expandido}
          onClick={() => setExpandido((v) => !v)}
        >
          {expandido ? "⤡" : "⤢"}
        </button>
          </div>
        </div>

        <div className="m-barra">
        <div className="plus-wrap">
          <button type="button" className="dock-plus" aria-label="Mais" onClick={() => { setPlusOpen((v) => !v); setModelOpen(false); }}><IconPlus /></button>
          {plusOpen && (
            <div className="plus-menu">
              <button type="button" onClick={() => { setPlusOpen(false); setAnexosOpen(true); }}><IconPlus width={14} height={14} /> Anexar foto, câmera ou arquivo</button>
              <button type="button" onClick={() => { setPlusOpen(false); setAcaoSheet("Gerar uma imagem"); }}><IconImage width={14} height={14} /> Criar imagem</button>
              <button type="button" onClick={() => { setPlusOpen(false); setVidPrompt(""); }}><IconImage width={14} height={14} /> Criar vídeo</button>
              <button type="button" onClick={() => { setPlusOpen(false); window.location.hash = "#/ferramentas"; }}><IconTools width={14} height={14} /> Ferramentas do agente</button>
              <button type="button" onClick={() => { setPlusOpen(false); trocarAgente("analista"); say("Agente Analista selecionado (pensar com estrutura)."); }}><IconBrain width={14} height={14} /> Pensar (Analista)</button>
              <button type="button" onClick={() => { setPlusOpen(false); setFerramentaAtiva({ nome: "web_pesquisar", args: {}, rotulo: "Pesquisa web" }); say("Pesquisa web armada para o próximo envio."); }}><IconSearch width={14} height={14} /> Investigar (pesquisa real)</button>
              <button type="button" onClick={() => { setPlusOpen(false); trocarAgente("programador"); say("Agente Programador selecionado."); }}><IconCode width={14} height={14} /> Gerar código (Programador)</button>
              <button type="button" onClick={() => { setPlusOpen(false); trocarAgente("criador"); setDraft("Traduza para português: "); say("Agente Criador selecionado para traduzir."); }}><IconGlobe width={14} height={14} /> Traduzir texto (Criador)</button>
            </div>
          )}
          {imgPrompt !== null && (
            <div className="img-flow">
              <b>CRIAR IMAGEM</b>
              <input value={imgPrompt} onChange={(e) => setImgPrompt(e.target.value)} placeholder="descreva a imagem…" aria-label="Prompt de imagem" />
              <div className="img-actions">
                <button type="button" className="ghost" onClick={() => setImgPrompt(null)}>cancelar</button>
                <button type="button" onClick={gerarImagem} disabled={imgBusy || imgPrompt.trim().length < 3}>{imgBusy ? "gerando…" : "gerar"}</button>
              </div>
            </div>
          )}
          {vidPrompt !== null && (
            <div className="img-flow">
              <b>CRIAR VÍDEO</b>
              <input value={vidPrompt} onChange={(e) => setVidPrompt(e.target.value)} placeholder="descreva o vídeo…" aria-label="Prompt de vídeo" />
              <div className="img-actions">
                <button type="button" className="ghost" onClick={() => setVidPrompt(null)}>cancelar</button>
                <button type="button" onClick={gerarVideo} disabled={vidBusy || vidPrompt.trim().length < 3}>{vidBusy ? "gerando…" : "gerar"}</button>
              </div>
            </div>
          )}
        </div>
        <input ref={fileRef} type="file" hidden onChange={onFile} accept="image/*,.pdf,.doc,.docx,.txt,.md,.json,.csv,.js,.ts,.tsx,.py,.html,.css,.log,.yml,.yaml,.xls,.xlsx,.ppt,.pptx,.zip,.rtf" />
          <div className="m-motor-wrap">
        <button
          type="button"
          className={`motor${modelOpen ? " aberto" : ""}`}
          aria-label="Motor, modelo e habilidades do agente"
          aria-expanded={modelOpen}
          onClick={() => { setModelOpen((v) => !v); setPlusOpen(false); }}
        >
          <span className="motor-selo" aria-hidden="true">
            <Simbolo tamanho={17} cor="var(--red)" />
          </span>
          <span className="motor-nome"><Logotipo tamanho={20} /></span>
          <span className="motor-modelo">{rotuloInteligencia}</span>
          <IconChevron className="chev" width={15} height={15} />
        </button>

        {modelOpen && (
          <div className="painel-motor" role="dialog" aria-label="Configuração do motor">
            <div className="pm-topo">
              <span className="pm-status">
                <i className="pm-dot" aria-hidden="true" />
                {tools.length} ferramentas · {habilidades.length || "…"} habilidades
              </span>
              <button type="button" className="pm-x" aria-label="Fechar" onClick={() => setModelOpen(false)}>✕</button>
            </div>

            <div className="pm-abas" role="tablist">
              {[["inteligencia", "Inteligência"], ["agentes", `Agente: ${agentePorId(agenteSelecionado).rotulo}`], ["habilidades", `Habilidades${habilidades.length ? ` ${habilidades.length}` : ""}`]].map(([id, rotulo]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={abaMotor === id}
                  className={`pm-aba${abaMotor === id ? " on" : ""}`}
                  onClick={() => setAbaMotor(id)}
                >
                  {rotulo}
                </button>
              ))}
            </div>

            {abaMotor === "agentes" && (
              <div className="pm-corpo">
                {AGENTES.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className={`pm-modo${agenteSelecionado === a.id ? " on" : ""}`}
                    aria-pressed={agenteSelecionado === a.id}
                    onClick={() => { trocarAgente(a.id); setModelOpen(false); say(a.id === "auto" ? "Agente automático: o backend classifica cada pedido." : `Agente ${a.rotulo} selecionado.`); }}
                  >
                    <span>
                      <strong>{a.rotulo}</strong>
                      <small>{a.desc}</small>
                    </span>
                    {agenteSelecionado === a.id && <em>ativo</em>}
                  </button>
                ))}
                <p className="pm-dica">A seleção vai ao backend em cada envio: muda o especialista do plano, a instrução do sistema e, no Pesquisador, força a pesquisa web real.</p>
              </div>
            )}

            {abaMotor === "inteligencia" && (
              <div className="pm-corpo">
                {MODOS_INTELIGENCIA.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`pm-modo${inteligencia === m.id ? " on" : ""}`}
                    aria-pressed={inteligencia === m.id}
                    onClick={() => trocarInteligencia(m.id)}
                  >
                    <span>
                      <strong>{m.rotulo}</strong>
                      <small>{m.desc}</small>
                    </span>
                    {inteligencia === m.id && <em>ativo</em>}
                  </button>
                ))}
                {inteligencia === "especifico" && (
                  <p className="pm-dica" role="note">
                    Modelo fixado na área avançada: <b>{labelFor(model)}</b> ({model}).
                    Escolha um modo acima para voltar ao roteamento.
                  </p>
                )}
                {notaInteligencia && <p className="pm-dica" role="note">{notaInteligencia}</p>}

                <details className="pm-avancado">
                  <summary>Área avançada · modelos habilitados e uso</summary>
                  {avancado.estado === "carregando" && (
                    <>
                      <p className="pm-vazio" aria-live="polite">Consultando /models e /status…</p>
                      <SkeletonLoader linhas={2} rotulo="Consultando modelos e uso…" />
                    </>
                  )}
                  {avancado.estado === "erro" && (
                    <p className="pm-vazio" role="alert">
                      {avancado.erro}{" "}
                      <button type="button" className="pm-retry" onClick={carregarAvancado}>Tentar de novo</button>
                    </p>
                  )}
                  {avancado.estado === "pronto" && avancado.dados && (
                    <>
                      <p className="pm-dica">
                        {avancado.dados.linhas.length} modelo(s) habilitado(s)
                        {avancado.dados.medidos !== null ? ` · ${avancado.dados.saudaveis}/${avancado.dados.medidos} medidos saudáveis` : ""}
                        {avancado.dados.uso24h ? ` · uso 24h: ${avancado.dados.uso24h.chamadas ?? "—"} chamada(s), ${avancado.dados.uso24h.erros ?? "—"} erro(s)` : " · uso 24h sem dado"}
                      </p>
                      <div className="pm-lista-modelos">
                        {avancado.dados.linhas.map((linha) => (
                          <div key={linha.id} className="pm-modelo-linha">
                            <span className="pm-item-txt">
                              <strong>{linha.label || labelFor(linha.id)}</strong>
                              <small>
                                {linha.id}
                                {linha.tier ? ` · ${linha.tier}` : ""}
                                {linha.emCooldown ? " · em cooldown" : linha.disponivel === true ? " · disponível" : linha.disponivel === false ? " · indisponível nas medições" : " · sem medição"}
                                {linha.latenciaMs !== null ? ` · ${Math.round(linha.latenciaMs)} ms` : ""}
                                {linha.taxaSucesso !== null ? ` · ${linha.taxaSucesso}% sucesso` : ""}
                                {linha.falhas !== null ? ` · ${linha.falhas} falha(s)` : ""}
                              </small>
                            </span>
                            <button
                              type="button"
                              className="pm-fixar"
                              aria-pressed={inteligencia === "especifico" && model === linha.id}
                              onClick={() => fixarModelo(linha.id)}
                            >
                              {inteligencia === "especifico" && model === linha.id ? "fixado" : "fixar"}
                            </button>
                          </div>
                        ))}
                        {!avancado.dados.linhas.length && (
                          <p className="pm-vazio">Nenhum modelo habilitado retornado pelo /models agora.</p>
                        )}
                      </div>
                      <button type="button" className="pm-retry" onClick={carregarAvancado}>Atualizar modelos e uso</button>
                    </>
                  )}
                </details>
              </div>
            )}

            {abaMotor === "habilidades" && (
              <div className="pm-corpo">
                <input
                  className="pm-busca"
                  type="search"
                  value={habBusca}
                  onChange={(e) => setHabBusca(e.target.value)}
                  placeholder="buscar habilidade (cpf, cep, juros, qr code…)"
                  aria-label="Buscar habilidade"
                />
                <div className="pm-pacotes">
                  {["todos", ...Array.from(new Set(habilidades.map((h) => h.pacote)))].map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={`pm-pacote${habPacote === p ? " on" : ""}`}
                      onClick={() => setHabPacote(p)}
                    >
                      {p}
                    </button>
                  ))}
                </div>
                <div className="pm-habs">
                  {habilidades
                    .filter((h) => habPacote === "todos" || h.pacote === habPacote)
                    .filter((h) => !habBusca.trim() || `${h.nome} ${h.descricao} ${h.id}`.toLowerCase().includes(habBusca.trim().toLowerCase()))
                    .map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        className="pm-hab"
                        title={h.descricao}
                        onClick={() => { setDraft(`${h.exemplo}`); setModelOpen(false); }}
                      >
                        <strong>{h.nome}</strong>
                        <small>{h.descricao}</small>
                      </button>
                    ))}
                  {!habilidades.length && <p className="pm-vazio">carregando o catálogo…</p>}
                </div>
                <p className="pm-dica">Toque numa habilidade para levar o exemplo para o campo de mensagem.</p>
              </div>
            )}
          </div>
        )}
          </div>

          <div className="m-barra-fim">
        {(gravando || audioUrl) ? (
          <GravacaoAudio
            gravando={gravando}
            pausado={pausado}
            segundos={micSecs}
            niveis={niveis}
            url={audioUrl}
            aoPausar={() => { gravadorRef.current?.pausar(); setPausado(true); }}
            aoRetomar={() => { gravadorRef.current?.retomar(); setPausado(false); }}
            aoParar={pararGravacao}
            aoCancelar={cancelarGravacao}
            aoUsar={usarAudio}
            aoDescartar={descartarAudio}
          />
        ) : (
          <button type="button" className="icon-btn muted" aria-label="Gravar áudio" onClick={toggleMic}><IconMic /></button>
        )}
        {(busy || imgBusy || vidBusy) ? (
          <button
            type="button"
            className="dock-send cancelar"
            aria-label="Parar a geração"
            title="Parar a geração"
            onClick={pararGeracao}
          >
            <IconStop width={14} height={14} />
            <span>parar</span>
          </button>
        ) : (
          <button
            type="submit"
            className={`dock-send${enviandoAnim ? " animado" : ""}${draft.trim() || prints.length ? "" : " so-voz"}`}
            aria-label="Enviar mensagem"
            onClick={() => { setEnviandoAnim(true); setTimeout(() => setEnviandoAnim(false), 620); }}
          >
            <IconWave width={22} height={22} />
          </button>
        )}
          </div>
        </div>
      </form>

      {zoom && <Suspense fallback={null}><Lightbox url={zoom?.url} alt={zoom?.alt} nome={zoom?.nome} onFechar={() => setZoom(null)} /></Suspense>}

      <AnexosSheet
        aberta={anexosOpen}
        aoFechar={() => setAnexosOpen(false)}
        aoAnexar={receberArquivos}
        say={say}
      />

      {paleta && <Suspense fallback={null}><Paleta
        aberta={paleta}
        aoFechar={() => setPaleta(false)}
        aoEscolher={aoEscolherPaleta}
        conversa={messages.length}
      /></Suspense>}
      <Toasts toasts={toasts} aoFechar={(id) => setToasts((t) => removerToast(t, id))} />
    </div>
  );
}
