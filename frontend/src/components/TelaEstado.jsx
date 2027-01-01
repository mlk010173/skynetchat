// Apresentação pura das telas de estado (sem auth/rede): recebe o estado
// real já medido por PortaoManutencao (TelasManutencao.jsx).
import { formatarDataHora, formatarHora, tempoRestanteTexto } from "../manutencao.js";
import "./TelasManutencao.css";

const TEXTOS = {
  manutencao: {
    titulo: "Manutenção em andamento",
    padrao: "O SKYNETchat está em manutenção agora. Suas conversas e dados continuam guardados.",
  },
  programada: {
    titulo: "Manutenção programada",
    padrao: "Há uma manutenção programada. Você pode continuar usando até o início.",
  },
  somente_leitura: {
    titulo: "Modo somente leitura",
    padrao: "Você pode ler suas conversas, mas envios e alterações podem ser recusados pelo servidor até o modo normal voltar.",
  },
  degradado: {
    titulo: "Serviço degradado",
    padrao: "Parte do serviço está instável. Respostas podem demorar ou falhar; tente de novo em instantes.",
  },
  offline: {
    titulo: "Sem conexão",
    padrao: "Seu aparelho está sem internet. O que já está na tela continua aqui.",
  },
  sem_resposta: {
    titulo: "Servidor não respondeu",
    padrao: "Não foi possível confirmar o estado do servidor nas últimas verificações. O que já está na tela continua aqui.",
  },
  bypass: {
    titulo: "Manutenção em andamento — acesso liberado para você",
    padrao: "O servidor permitiu a entrada de admin/dev durante a manutenção. Usuários comuns veem a tela de manutenção.",
  },
};

function ListaComponentes({ componentes }) {
  if (!componentes) return <p className="tm-componentes">Componentes: <strong>Não medido</strong> (o servidor não informou).</p>;
  if (componentes.length === 0) return <p className="tm-componentes">Componentes: nenhum informado pelo servidor.</p>;
  return (
    <ul className="tm-componentes" aria-label="Estado dos componentes informado pelo servidor">
      {componentes.map((c) => (
        <li key={c.nome}>
          <span>{c.nome}</span>
          <span>{c.estado ?? "Não medido"}{c.ms != null ? ` · ${c.ms} ms` : " · ms não medido"}</span>
        </li>
      ))}
    </ul>
  );
}

/** Apresentação pura (testável): recebe o estado real já medido. */
export function TelaEstado({
  tela, status = null, verificando = false, ultimo = null, segundosProxima = null,
  podeBypass = false, onVerificar, onBypass, onSairBypass, agoraMs = Date.now(),
}) {
  const texto = TEXTOS[tela];
  if (!texto) return null;
  const bloqueia = tela === "manutencao";
  const inicio = formatarDataHora(status?.inicio);
  const previsao = formatarDataHora(status?.previsaoFim);
  const faltaInicio = tela === "programada" ? tempoRestanteTexto(status?.inicio, agoraMs) : null;
  const faltaPrevisao = bloqueia ? tempoRestanteTexto(status?.previsaoFim, agoraMs) : null;
  const resultado = ultimo
    ? ultimo.ok
      ? `Última verificação às ${formatarHora(ultimo.em)} · resposta em ${ultimo.ms} ms${ultimo.status ? ` · modo ${ultimo.status.modo}` : " · modo não informado pelo servidor"}`
      : `Última verificação às ${formatarHora(ultimo.em)} falhou após ${ultimo.ms} ms: ${ultimo.erro}`
    : null;
  return (
    <section
      className={`tm-tela tm-${tela}${bloqueia ? " tm-bloqueia" : " tm-aviso"}`}
      role={bloqueia ? "alertdialog" : "region"}
      aria-labelledby="tm-titulo"
      aria-describedby="tm-descricao"
    >
      <div className="tm-cartao">
        <p className="tm-marca" aria-hidden="true">SKYNET<span>chat</span></p>
        <h2 id="tm-titulo" tabIndex={bloqueia ? -1 : undefined} data-tm-foco={bloqueia || undefined}>
          {verificando && (tela === "offline" || tela === "sem_resposta") ? "Reconectando…" : texto.titulo}
        </h2>
        <p id="tm-descricao">{status?.mensagem ?? texto.padrao}</p>
        {(inicio || status?.modo === "manutencao") && (
          <p className="tm-datas">
            {inicio && <>Início: <strong>{inicio}</strong>{faltaInicio ? <> (começa em <strong>{faltaInicio}</strong>)</> : null}. </>}
            {status?.modo === "manutencao" && (
              previsao
                ? <>Previsão de término informada pelo servidor: <strong>{previsao}</strong>{faltaPrevisao ? <> (faltam <strong>{faltaPrevisao}</strong>)</> : null}.</>
                : <>Previsão de término: <strong>não informada pelo servidor</strong>.</>
            )}
          </p>
        )}
        {status && <ListaComponentes componentes={status.componentes} />}
        <div className="tm-acoes">
          <button type="button" className="tm-primario" onClick={onVerificar} disabled={verificando}>
            {verificando ? "Verificando…" : "Verificar novamente"}
          </button>
          {bloqueia && podeBypass && (
            <button type="button" className="tm-secundario" onClick={onBypass}>
              Entrar mesmo assim (admin/dev)
            </button>
          )}
          {tela === "bypass" && (
            <button type="button" className="tm-secundario" onClick={onSairBypass}>
              Sair do acesso liberado
            </button>
          )}
        </div>
        <p className="tm-resultado">
          <span role="status" aria-live="polite">
            {verificando ? "Verificando o estado real do servidor…" : resultado}
          </span>
          {!verificando && segundosProxima != null && segundosProxima > 0 ? (
            <span aria-hidden="true"> Nova verificação automática em {segundosProxima}s.</span>
          ) : null}
        </p>
      </div>
    </section>
  );
}

