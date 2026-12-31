// SKYNET · estado honesto da geração de imagem na bolha do chat.
//
// A geração pode levar dezenas de segundos e tem duas tentativas reais
// (função `imagem`, depois a ponte `agent` tool=imagem). Antes a bolha
// ficava vazia — só o cabeçalho dizia "gerando imagem" —, o erro vinha
// como texto "> ..." sem retry e o prompt era descartado, obrigando a
// redigitar. E o resultado era escrito na ÚLTIMA mensagem da lista: se
// outra mensagem entrasse no meio (cancelar e enviar outra coisa), a
// imagem/erro caía na bolha errada.
//
// Este módulo é a parte pura/testável: fases reais (sem % inventado),
// atualização por id da mensagem, tempo decorrido real e regra de retry.
// Quem chama (Home.jsx) faz a rede e o abort; aqui só decide o que a
// tela mostra.

/** Fases reais do pipeline — cada uma corresponde a uma chamada em curso. */
export const FASES_IMAGEM = {
  enviando: "Pedido enviado — aguardando o provedor de imagem responder…",
  ponte: "O provedor direto não entregou; tentando pela ponte do agente…",
};

export function rotuloFaseImagem(fase) {
  return FASES_IMAGEM[fase] || FASES_IMAGEM.enviando;
}

/** Estado da bolha de imagem: gerando | pronta | erro | cancelada | ausente. */
export function estadoImagem(message) {
  if (!message?.imagemEstado) return "ausente";
  return message.imagemEstado;
}

/**
 * Atualiza SÓ a mensagem dona da geração (por `mid`), nunca "a última".
 * Devolve a MESMA lista quando o id não existe (conversa trocou no meio:
 * o resultado tardio não vaza para a conversa nova).
 */
export function atualizarMensagemImagem(messages, mid, patch) {
  if (!Array.isArray(messages) || !mid) return messages;
  let mudou = false;
  const proxima = messages.map((m) => {
    if (m?.mid !== mid) return m;
    mudou = true;
    return { ...m, ...patch };
  });
  return mudou ? proxima : messages;
}

/** Tempo decorrido real, sem prometer total: "há 12s" / "há 1min 05s". */
export function rotuloDecorrido(inicioMs, agoraMs) {
  if (inicioMs == null || agoraMs == null || inicioMs === "" || agoraMs === "") return null;
  const inicio = Number(inicioMs);
  const agora = Number(agoraMs);
  if (!Number.isFinite(inicio) || !Number.isFinite(agora) || agora < inicio) return null;
  const totalSeg = Math.floor((agora - inicio) / 1000);
  if (totalSeg < 60) return `há ${totalSeg}s`;
  const min = Math.floor(totalSeg / 60);
  const seg = String(totalSeg % 60).padStart(2, "0");
  return `há ${min}min ${seg}s`;
}

/**
 * Retry só faz sentido com prompt preservado e fora do bloqueio de
 * permissão (bloqueado é decisão do dono: retentar sem mudar a
 * permissão só repete o bloqueio — a tela mostra o link de Permissões).
 */
export function podeRetentarImagem(message) {
  if (!message?.imagemPrompt?.trim()) return false;
  if (message.imagemCodigo === "permissao_bloqueada") return false;
  return message.imagemEstado === "erro" || message.imagemEstado === "cancelada";
}
