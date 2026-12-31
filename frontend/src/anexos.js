// SKYNET · anexos do composer -> payload real do chat (puro, testável).
//
// Antes: a imagem era redimensionada e exibida, mas NUNCA saía do navegador
// (o chat recebia só o texto) e o arquivo de texto era despejado no campo
// de digitação. Agora cada anexo viaja estruturado:
//   imagem  -> { nome, tipo, tamanho, dados: dataURL }  (multimodal no edge)
//   texto   -> { nome, tipo, tamanho, texto: conteúdo } (lido, delimitado)
//   outro   -> { nome, tipo, tamanho }                  (metadado honesto)
// Os limites espelham supabase/functions/_shared/anexos.ts.

export const LIMITE_ANEXOS = 8;
export const LIMITE_IMAGENS = 4;
export const LIMITE_TEXTO_ARQUIVO = 20000;

const EXT_TEXTO = /\.(txt|md|markdown|json|csv|log|yml|yaml|js|jsx|ts|tsx|mjs|cjs|py|html|htm|css|xml|sql|sh|toml|ini)$/i;

export function classeDoAnexo(item) {
  const tipo = String(item?.tipo ?? "");
  const nome = String(item?.nome ?? "");
  if (/^image\//.test(tipo) || String(item?.url ?? "").startsWith("data:image/")) return "imagem";
  if (typeof item?.texto === "string" && item.texto) return "texto";
  if (/^text\//.test(tipo) || tipo === "application/json" || EXT_TEXTO.test(nome)) return "texto";
  return "metadados";
}

export function ehArquivoDeTexto(file) {
  return /^text\//.test(file?.type ?? "") || file?.type === "application/json" ||
    EXT_TEXTO.test(file?.name ?? "");
}

/**
 * Itens do composer (prints) -> payload `anexos` do POST /chat.
 * Imagem sem dataURL (ex.: blob: de áudio) não finge multimodal: cai para
 * metadado e o servidor avisa o modelo que não leu.
 */
export function anexosParaEnvio(itens) {
  const lista = Array.isArray(itens) ? itens : [];
  const saida = [];
  let imagens = 0;
  for (const item of lista.slice(0, LIMITE_ANEXOS)) {
    const nome = String(item?.nome ?? "arquivo").slice(0, 120);
    const tipo = String(item?.tipo ?? "application/octet-stream");
    const tamanho = Number(item?.tamanho) || 0;
    const classe = classeDoAnexo(item);
    if (classe === "imagem" && /^data:image\/(jpeg|png|webp|gif);base64,/.test(item?.url ?? "") && imagens < LIMITE_IMAGENS) {
      imagens++;
      saida.push({ nome, tipo: tipo.startsWith("image/") ? tipo : "image/jpeg", tamanho, dados: item.url });
    } else if (classe === "texto" && typeof item?.texto === "string" && item.texto) {
      saida.push({ nome, tipo, tamanho, texto: item.texto.slice(0, LIMITE_TEXTO_ARQUIVO) });
    } else {
      saida.push({ nome, tipo, tamanho });
    }
  }
  return saida;
}

/** Resumo honesto do que vai junto, para a prévia do composer. */
export function resumoAnexos(itens) {
  const lista = Array.isArray(itens) ? itens : [];
  if (!lista.length) return "";
  const partes = lista.map((item) => {
    const classe = classeDoAnexo(item);
    if (classe === "imagem") return `${item.nome} (imagem p/ visão)`;
    if (classe === "texto" && item.texto) return `${item.nome} (texto lido)`;
    return `${item.nome} (não lido)`;
  });
  return partes.join(" · ");
}
