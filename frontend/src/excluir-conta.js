// excluir-conta — regras puras da zona de perigo (Conta > Segurança).
// O servidor (Edge Function conta-excluir) repete todas as recusas; aqui é
// só para a interface não oferecer um botão que o servidor vai recusar.

export const CONFIRMACAO_EXCLUIR = "EXCLUIR";

/** A confirmação digitada confere? (exacta, sem caixa baixa) */
export function confirmacaoValida(texto) {
  return typeof texto === "string" && texto.trim() === CONFIRMACAO_EXCLUIR;
}

/** Pode clicar em excluir? Só logado, confirmado e sem pedido em andamento. */
export function podeExcluir({ logado, confirmacao, ocupado }) {
  return Boolean(logado) && !ocupado && confirmacaoValida(confirmacao);
}
