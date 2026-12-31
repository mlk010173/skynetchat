// SKYNET · componentes da atividade do agente em tempo real.
// Componentes burros de propósito: recebem o estado já resolvido por
// src/agent-activity/atividade.js e desenham. Nenhum inventa etapa,
// porcentagem ou conclusão — sem evento, nada aparece.
import { useId, useState } from "react";
import {
  IconBrain, IconChat, IconCheck, IconChevron, IconClock, IconClose,
  IconCode, IconDatabase, IconFolder, IconGlobe, IconPlug, IconSearch,
  IconSpark, IconStop, IconWrench,
} from "../Icons.jsx";
import {
  itensFeed, progressoAtividade, rotuloAgente, statusAtual,
} from "../../agent-activity/atividade.js";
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
  if (timestamp == null) return null;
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
  return (
    <div className="aa-status" role="status" aria-live="polite">
      {atual.ativo
        ? <ThinkingIndicator ativo esperando={esperando} decorativo />
        : <StatusBadge status={atual.status} />}
      <span className="aa-status-texto">
        <span className="aa-status-titulo" key={atual.eventoId ?? atual.titulo}>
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
  const classe = prog.falhou && !prog.executando
    ? " aa-erro"
    : prog.percentual === 100
      ? " aa-concluido"
      : determinado ? "" : " aa-indeterminado";
  return (
    <div className={`aa-progresso${classe}`}>
      <div
        className="aa-progresso-trilho"
        role="progressbar"
        aria-label="Progresso da tarefa"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(determinado ? { "aria-valuenow": prog.percentual } : {})}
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
  const lista = itens ?? (estado ? itensFeed(estado) : []);
  if (!lista.length) return null;
  const concluidas = lista.filter((i) => i.status === "completed").length;
  const falharam = lista.filter((i) => i.status === "failed").length;
  const resumo = [
    `${lista.length} etapa${lista.length === 1 ? "" : "s"}`,
    concluidas ? `${concluidas} concluída${concluidas === 1 ? "" : "s"}` : null,
    falharam ? `${falharam} com erro` : null,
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
                    {hora ? <time className="aa-item-hora">{hora}</time> : null}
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
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`aa-toast aa-${toast.tipo}`}
          role={toast.tipo === "error" ? "alert" : "status"}
          aria-live={toast.tipo === "error" ? "assertive" : "polite"}
        >
          {toast.tipo === "loading" ? <span className="aa-spinner" aria-hidden="true" /> : null}
          <span className="aa-toast-corpo">
            <span className="aa-toast-titulo">{toast.titulo}</span>
            {toast.mensagem
              ? <span className="aa-toast-mensagem">{toast.mensagem}</span>
              : null}
          </span>
          {aoFechar ? (
            <button
              type="button"
              className="aa-toast-fechar"
              aria-label={`Fechar aviso: ${toast.titulo}`}
              onClick={() => aoFechar(toast.id)}
            >
              <IconClose width={14} height={14} />
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/**
 * Composição completa: status dinâmico + progresso + feed.
 * Sem eventos não renderiza nada (nada falso na tela).
 */
export function AgentActivityManager({ estado = null, compacto = false, abertoInicial = false }) {
  if (!estado || !estado.eventos?.length) return null;
  const atual = statusAtual(estado);
  return (
    <div className={`aa-manager${compacto ? " aa-compacto" : ""}`}>
      <DynamicStatusText status={atual} compacto={compacto} />
      <ProgressIndicator progresso={progressoAtividade(estado)} />
      <ActivityFeed estado={estado} abertoInicial={abertoInicial} />
    </div>
  );
}

export default AgentActivityManager;
