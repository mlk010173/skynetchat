// SKYNET · componentes da atividade do agente em tempo real.
// Componentes burros de propósito: recebem o estado já resolvido por
// src/agent-activity/atividade.js e desenham. Nenhum inventa etapa,
// porcentagem ou conclusão — sem evento, nada aparece.
import { memo, useId, useMemo, useState } from "react";
import {
  IconBrain, IconChat, IconCheck, IconChevron, IconClock, IconClose,
  IconCode, IconDatabase, IconFolder, IconGlobe, IconPlug, IconSearch,
  IconSpark, IconStop, IconWrench,
} from "../Icons.jsx";
import {
  itensFeed, progressoAtividade, rotuloAgente, statusAtual,
} from "../../agent-activity/atividade.js";
import { useColapsavel } from "../../colapsavel.js";
import "./agent-activity.css";

export const ROTULOS_STATUS = {
  pending: "aguardando",
  running: "processando",
  waiting: "aguardando",
  retrying: "tentando de novo",
  completed: "concluído",
  failed: "falhou",
  cancelled: "cancelado",
};

const ICONES_NOME = {
  search: IconSearch, code: IconCode, file: IconFolder, folder: IconFolder,
  tool: IconWrench, brain: IconBrain, thinking: IconBrain, globe: IconGlobe,
  web: IconGlobe, database: IconDatabase, memory: IconDatabase,
  model: IconSpark, spark: IconSpark, chat: IconChat, response: IconChat,
  clock: IconClock, waiting: IconClock, check: IconCheck, close: IconClose,
  stop: IconStop, plug: IconPlug, connection: IconPlug,
};

const ICONES_CATEGORIA = {
  agent: IconBrain, tool: IconWrench, search: IconSearch, file: IconFolder,
  code: IconCode, model: IconSpark, memory: IconDatabase,
  response: IconChat, connection: IconPlug,
};

function IconeItem({ item }) {
  const Icone = item.status === "failed"
    ? IconClose
    : item.status === "cancelled"
      ? IconStop
      : ICONES_NOME[String(item.icone ?? "").toLowerCase()] ??
        ICONES_CATEGORIA[item.categoria] ?? IconSpark;
  return <Icone width={14} height={14} />;
}

export function formatarHora(timestamp) {
  if (timestamp == null || !Number.isFinite(new Date(timestamp).getTime())) return null;
  return new Date(timestamp).toLocaleTimeString("pt-BR", {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

export function formatarDuracao(duracaoMs) {
  if (duracaoMs == null) return null;
  if (duracaoMs < 1000) return `${Math.round(duracaoMs)}ms`;
  const s = duracaoMs / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0).replace(".", ",")}s`;
  const min = Math.floor(s / 60);
  const resto = Math.round(s % 60);
  return resto ? `${min}min ${resto}s` : `${min}min`;
}

/** Indicador "pensando" (pontinhos). Só renderiza quando ativo. */
export function ThinkingIndicator({ ativo = true, esperando = false, rotulo = null, decorativo = false }) {
  if (!ativo) return null;
  return (
    <span
      className={`aa-thinking${esperando ? " aa-esperando" : ""}`}
      {...(decorativo
        ? { "aria-hidden": true }
        : { role: "status", "aria-label": rotulo ?? (esperando ? "Aguardando" : "Agente pensando") })}
    >
      <i /><i /><i />
    </span>
  );
}

/** Selo colorido do status (laranja processando, azul aguardando, verde
 *  concluído, vermelho erro, cinza cancelado). */
export function StatusBadge({ status = "pending", rotulo = null }) {
  const conhecido = ROTULOS_STATUS[status] ? status : "pending";
  return (
    <span className={`aa-badge aa-${conhecido}`}>
      {rotulo ?? ROTULOS_STATUS[conhecido]}
    </span>
  );
}

/**
 * Texto dinâmico do que o agente está fazendo agora.
 * Aceita `estado` (deriva com statusAtual) ou `status` já derivado.
 */
export function DynamicStatusText({ estado = null, status = null, compacto = false }) {
  const atual = status ?? (estado ? statusAtual(estado) : null);
  if (!atual) return null;
  const esperando = atual.status === "waiting" || atual.status === "retrying" ||
    atual.status === "pending";
  const conhecido = ROTULOS_STATUS[atual.status] ? atual.status : "pending";
  const hora = formatarHora(atual.inicio);
  return (
    <div className={`aa-status aa-${conhecido}`} role="status" aria-live="polite">
      {/* ícone da operação real (icone/categoria do evento), animado
          enquanto ativo; status montado à mão sem icone/categoria cai
          no ícone genérico, nunca numa operação inventada */}
      <span className="aa-status-icone" aria-hidden="true">
        <IconeItem item={{ status: atual.status, icone: atual.icone, categoria: atual.categoria }} />
      </span>
      {atual.ativo
        ? <ThinkingIndicator ativo esperando={esperando} decorativo />
        : <StatusBadge status={atual.status} />}
      <span className="aa-status-texto">
        {/* key pelo texto, não pelo evento: delta novo com o mesmo título não reinicia a animação (sem piscar) */}
        <span className="aa-status-titulo" key={`${atual.status}:${atual.titulo}`}>
          {atual.titulo}
          {atual.ativo ? "…" : ""}
          {!compacto && atual.agentId
            ? <span className="aa-agente"> · {rotuloAgente(atual.agentId)}</span>
            : null}
        </span>
        {!compacto && atual.mensagem
          ? <span className="aa-status-mensagem">{atual.mensagem}</span>
          : null}
      </span>
      {hora
        ? <time className="aa-status-hora" dateTime={new Date(atual.inicio).toISOString()}>{hora}</time>
        : null}
      {atual.ativo ? <StatusBadge status={atual.status} /> : null}
    </div>
  );
}

/**
 * Barra de progresso honesta: determinada (com %) só quando
 * progresso.percentual != null; senão indeterminada, sem número falso.
 * Aceita `progresso` (de progressoAtividade) ou `estado`.
 */
export function ProgressIndicator({ progresso = null, estado = null }) {
  const prog = progresso ?? (estado ? progressoAtividade(estado) : null);
  if (!prog) return null;
  const determinado = prog.percentual != null;
  // Desfecho da execução manda na cor: etapa que falhou e foi recuperada
  // não pinta de vermelho uma tarefa concluída; cancelado é cinza.
  // sem percentual mensurável a barra é indeterminada em qualquer
  // desfecho: sem a classe, a barra sem width ocupava 100% do trilho
  // e erro/cancelado pareciam "100% concluído" em vermelho/cinza
  const classe = (prog.concluido && prog.terminouComErro
    ? " aa-erro" // terminou com erro sem recuperação: não é sucesso verde/100%
    : prog.percentual === 100 || prog.concluido
    ? " aa-concluido"
    : prog.cancelado
      ? " aa-cancelado"
      : prog.falhou && !prog.executando
        ? " aa-erro"
        : "") + (determinado ? "" : " aa-indeterminado");
  return (
    <div className={`aa-progresso${classe}`}>
      <div
        className="aa-progresso-trilho"
        role="progressbar"
        aria-label="Progresso da tarefa"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(determinado
          ? { "aria-valuenow": prog.percentual, "aria-valuetext": `${prog.percentual}% · ${prog.rotulo}` }
          : { "aria-valuetext": prog.rotulo })}
      >
        <div
          className="aa-progresso-barra"
          style={determinado ? { width: `${prog.percentual}%` } : undefined}
        />
      </div>
      <span className="aa-progresso-rotulo">
        {determinado ? `${prog.percentual}% · ` : ""}{prog.rotulo}
      </span>
    </div>
  );
}

/**
 * Feed expansível das atividades (ferramentas agrupadas com início, fim,
 * duração e erro). Aceita `estado` (deriva com itensFeed) ou `itens`.
 */
export function ActivityFeed({ estado = null, itens = null, abertoInicial = false, titulo = "Atividades" }) {
  const [aberto, setAberto] = useState(abertoInicial);
  const listaId = useId();
  // cronológico pelo início, mesmo se quem chamou passou newest-first
  const lista = [...(itens ?? (estado ? itensFeed(estado) : []))]
    .sort((a, b) => (a.inicio ?? 0) - (b.inicio ?? 0));
  if (!lista.length) return null;
  const concluidas = lista.filter((i) => i.status === "completed").length;
  const falharam = lista.filter((i) => i.status === "failed").length;
  const processando = lista.filter((i) =>
    ["pending", "running", "waiting", "retrying"].includes(i.status)).length;
  const resumo = [
    `${lista.length} etapa${lista.length === 1 ? "" : "s"}`,
    concluidas ? `${concluidas} concluída${concluidas === 1 ? "" : "s"}` : null,
    falharam ? `${falharam} com erro` : null,
    processando ? `${processando} processando` : null,
  ].filter(Boolean).join(" · ");
  return (
    <section className={`aa-feed${aberto ? " aa-aberto" : ""}`}>
      <button
        type="button"
        className="aa-feed-cabecalho"
        aria-expanded={aberto}
        aria-controls={listaId}
        onClick={() => setAberto((v) => !v)}
      >
        <span className="aa-feed-titulo">{titulo}</span>
        <span className="aa-feed-resumo">{resumo}</span>
        <span className="aa-feed-chevron" aria-hidden="true">
          <IconChevron width={16} height={16} />
        </span>
      </button>
      {aberto ? (
        <ol className="aa-feed-lista" id={listaId}>
          {lista.map((item) => {
            const hora = formatarHora(item.inicio);
            const duracao = formatarDuracao(item.duracaoMs);
            return (
              <li key={item.id} className={`aa-item aa-${item.status}`}>
                <span className="aa-item-icone" aria-hidden="true">
                  {item.status === "running"
                    ? <span className="aa-spinner" />
                    : <IconeItem item={item} />}
                </span>
                <span className="aa-item-corpo">
                  <span className="aa-item-linha">
                    <span className="aa-item-titulo">{item.titulo}</span>
                    <StatusBadge status={item.status} />
                    {duracao ? <span className="aa-item-duracao">{duracao}</span> : null}
                    {hora ? <time className="aa-item-hora" dateTime={new Date(item.inicio).toISOString()}>{hora}</time> : null}
                  </span>
                  {item.descricao && item.descricao !== item.erro
                    ? <span className="aa-item-descricao">{item.descricao}</span>
                    : null}
                  {item.erro ? <span className="aa-item-erro">{item.erro}</span> : null}
                </span>
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}

/** Placeholder de carregamento (shimmer), sem fingir conteúdo. */
export function SkeletonLoader({ linhas = 3, rotulo = "Carregando…" }) {
  const classes = ["", " aa-media", " aa-curta"];
  return (
    <div className="aa-skeleton" role="status" aria-busy="true" aria-label={rotulo}>
      {Array.from({ length: Math.max(1, linhas) }, (_, i) => (
        <div key={i} className={`aa-skeleton-linha${classes[i % classes.length]}`} aria-hidden="true" />
      ))}
    </div>
  );
}

/**
 * Pilha de toasts (máx. aplicado no redutor). `aoFechar(id)` é chamado no
 * botão de fechar; sem `aoFechar`, o botão não aparece.
 */
export function Toasts({ toasts = [], aoFechar = null }) {
  if (!toasts.length) return null;
  return (
    <div className="aa-toasts">
      {toasts.map((toast) => {
        // quem chama via say() manda só mensagem: título vazio deixava o
        // botão "Fechar aviso: " sem nome acessível útil. (O redutor já
        // promove a mensagem a título; isto cobre toast montado à mão.)
        const titulo = toast.titulo || toast.mensagem || "Aviso";
        return (
        <div
          key={toast.id}
          className={`aa-toast aa-${toast.tipo}`}
          role={toast.tipo === "error" ? "alert" : "status"}
          aria-live={toast.tipo === "error" ? "assertive" : "polite"}
        >
          {toast.tipo === "loading" ? <span className="aa-spinner" aria-hidden="true" /> : null}
          <span className="aa-toast-corpo">
            <span className="aa-toast-titulo">{titulo}</span>
            {toast.mensagem && toast.mensagem !== titulo
              ? <span className="aa-toast-mensagem">{toast.mensagem}</span>
              : null}
          </span>
          {aoFechar ? (
            <button
              type="button"
              className="aa-toast-fechar"
              aria-label={`Fechar aviso: ${titulo}`}
              onClick={() => aoFechar(toast.id)}
            >
              <IconClose width={14} height={14} />
            </button>
          ) : null}
        </div>
        );
      })}
    </div>
  );
}

/**
 * Normaliza o retorno de useColapsavel (hook compartilhado de outra
 * frente) para { aberto, alternar }: aceita tupla [aberto, definir],
 * objeto { aberto|expandido, alternar|setAberto } e a forma invertida
 * { colapsado|recolhido, ... }. Assim o toggle não quebra se a frente
 * do hook fechar a API em qualquer uma dessas formas. Sem ação
 * utilizável, aberto cai no padrão (true) e alternar é no-op.
 */
function normalizarColapsavel(retorno) {
  if (Array.isArray(retorno)) {
    const [aberto, definir] = retorno;
    return {
      aberto: aberto !== false,
      alternar: typeof definir === "function" ? () => definir(aberto === false) : () => {},
    };
  }
  if (retorno && typeof retorno === "object") {
    const invertido = retorno.colapsado ?? retorno.recolhido;
    const aberto = retorno.aberto ?? retorno.expandido ??
      (invertido == null ? true : !invertido);
    const alternarDireto = retorno.alternar ?? retorno.toggle;
    if (typeof alternarDireto === "function") {
      return { aberto: aberto !== false, alternar: () => alternarDireto() };
    }
    const definir = retorno.setAberto ?? retorno.setExpandido ?? retorno.definir;
    if (typeof definir === "function") {
      return { aberto: aberto !== false, alternar: () => definir(aberto === false) };
    }
    const definirInvertido = retorno.setColapsado ?? retorno.setRecolhido;
    if (typeof definirInvertido === "function") {
      return { aberto: aberto !== false, alternar: () => definirInvertido(aberto !== false) };
    }
    return { aberto: aberto !== false, alternar: () => {} };
  }
  return { aberto: retorno !== false, alternar: () => {} };
}

/**
 * Composição completa: status dinâmico + progresso + feed.
 * Sem eventos não renderiza nada (nada falso na tela).
 * Minimizável: o toggle recolhe progresso + feed e persiste a
 * preferência (useColapsavel); o status (processando/concluído/
 * erro/cancelado) continua visível recolhido — minimizar nunca
 * esconde o desfecho real da execução.
 */
// memo: durante o streaming a mensagem muda a cada delta, mas o estado
// de atividade só muda em evento de atividade — sem isto o feed inteiro
// era recalculado por delta em todas as mensagens da conversa.
export const AgentActivityManager = memo(function AgentActivityManager({ estado = null, compacto = false, abertoInicial = false, trabalhoExternoRodando = false }) {
  // Preferência global persistida da Activity UI (padrão: expandida).
  // Hook antes de qualquer return condicional, como manda o React.
  const { aberto, alternar } = normalizarColapsavel(useColapsavel("activity-ui", true));
  const corpoId = useId();
  // Derivações memoizadas por estado: com replay paginado (milhares de
  // eventos) recalcular feed/status/progresso a cada render da mensagem
  // pesaria; itens já derivados vão prontos para o feed.
  const derivado = useMemo(() => {
    if (!estado?.eventos?.length) return null;
    return {
      atual: statusAtual(estado, { trabalhoExternoRodando }),
      progresso: progressoAtividade(estado, { trabalhoExternoRodando }),
      itens: itensFeed(estado, { trabalhoExternoRodando }),
    };
  }, [estado, trabalhoExternoRodando]);
  if (!derivado) return null;
  return (
    <div className={`aa-manager${compacto ? " aa-compacto" : ""}${aberto ? " aa-aberto" : " aa-recolhido"}`}>
      <div className="aa-manager-cabecalho">
        <DynamicStatusText status={derivado.atual} compacto={compacto} />
        <button
          type="button"
          className="aa-manager-toggle"
          aria-expanded={aberto}
          aria-controls={corpoId}
          aria-label={aberto ? "Minimizar atividade" : "Expandir atividade"}
          onClick={alternar}
        >
          <span className="aa-manager-chevron" aria-hidden="true">
            <IconChevron width={16} height={16} />
          </span>
        </button>
      </div>
      {aberto ? (
        <div className="aa-manager-corpo" id={corpoId}>
          <ProgressIndicator progresso={derivado.progresso} />
          <ActivityFeed itens={derivado.itens} abertoInicial={abertoInicial} />
        </div>
      ) : null}
    </div>
  );
});

export default AgentActivityManager;
