// SKYNET · anexos do chat (núcleo puro, sem rede nem env).
//
// Contrato cliente -> edge `chat`:
//   anexos: [{ nome, tipo, tamanho, dados? , texto? }]
//   - imagem: `dados` = data URL (jpeg/png/webp/gif) já redimensionada no
//     navegador; vira parte multimodal `image_url` do provedor (OpenAI-compat)
//     e o roteador é chamado com requisito de visão.
//   - texto/código: `texto` = conteúdo lido no navegador (truncado aqui);
//     entra no prompt delimitado, com o nome do arquivo.
//   - outro binário (PDF, doc, áudio…): só metadados. O modelo é avisado de
//     que NÃO leu o conteúdo — nunca inventar leitura que não houve.
//
// Limites duros (o corpo inteiro também tem teto no provedor):
//   8 anexos, 4 imagens, imagem <= 2,5 MB em data URL, texto <= 20 mil
//   caracteres por arquivo e 60 mil no total.

export interface AnexoEntrada {
  nome?: unknown;
  tipo?: unknown;
  tamanho?: unknown;
  dados?: unknown;
  texto?: unknown;
}

export interface AnexoNormalizado {
  nome: string;
  tipo: string;
  tamanho: number;
  /** data URL da imagem (só imagem) */
  dados?: string;
  /** conteúdo lido (só texto/código) */
  texto?: string;
  /** imagem | texto | metadados */
  classe: "imagem" | "texto" | "metadados";
  truncado?: boolean;
}

export const LIMITE_ANEXOS = 8;
export const LIMITE_IMAGENS = 4;
export const LIMITE_IMAGEM_CHARS = 2_500_000;
export const LIMITE_TEXTO_ARQUIVO = 20_000;
export const LIMITE_TEXTO_TOTAL = 60_000;

const RE_DATA_IMAGEM = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const EXT_TEXTO = /\.(txt|md|markdown|json|csv|log|yml|yaml|js|jsx|ts|tsx|mjs|cjs|py|html|htm|css|xml|sql|sh|toml|ini|env\.example)$/i;

export function classeDoAnexo(nome: string, tipo: string): AnexoNormalizado["classe"] {
  if (/^image\/(jpeg|png|webp|gif)$/i.test(tipo)) return "imagem";
  if (/^text\//i.test(tipo) || tipo === "application/json" || EXT_TEXTO.test(nome)) return "texto";
  return "metadados";
}

function nomeLimpo(bruto: unknown): string {
  // nome de arquivo nunca vira caminho nem quebra o delimitador do prompt
  const n = String(bruto ?? "arquivo")
    .replace(/[\\/\u0000-\u001f<>"]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return n || "arquivo";
}

/**
 * Valida/normaliza a lista vinda do cliente. Item inválido é DESCARTADO com
 * motivo (nunca derruba a mensagem inteira nem passa calado): quem chama
 * devolve os motivos no evento de etapa para a tela mostrar.
 */
export function normalizarAnexos(bruto: unknown): {
  anexos: AnexoNormalizado[];
  recusados: { nome: string; motivo: string }[];
} {
  const lista = Array.isArray(bruto) ? bruto : [];
  const anexos: AnexoNormalizado[] = [];
  const recusados: { nome: string; motivo: string }[] = [];
  let imagens = 0;
  let textoTotal = 0;

  for (const item of lista.slice(0, LIMITE_ANEXOS + 4)) {
    const a = (item ?? {}) as AnexoEntrada;
    const nome = nomeLimpo(a.nome);
    if (anexos.length >= LIMITE_ANEXOS) {
      recusados.push({ nome, motivo: `limite de ${LIMITE_ANEXOS} anexos por mensagem` });
      continue;
    }
    const tipo = String(a.tipo ?? "application/octet-stream").toLowerCase().slice(0, 80);
    const tamanho = Number.isFinite(Number(a.tamanho)) ? Math.max(0, Math.floor(Number(a.tamanho))) : 0;
    const classe = classeDoAnexo(nome, tipo);

    if (classe === "imagem") {
      const dados = typeof a.dados === "string" ? a.dados : "";
      if (!RE_DATA_IMAGEM.test(dados)) {
        recusados.push({ nome, motivo: "imagem sem dados válidos (jpeg/png/webp/gif em base64)" });
        continue;
      }
      if (dados.length > LIMITE_IMAGEM_CHARS) {
        recusados.push({ nome, motivo: "imagem grande demais depois do redimensionamento" });
        continue;
      }
      if (imagens >= LIMITE_IMAGENS) {
        recusados.push({ nome, motivo: `limite de ${LIMITE_IMAGENS} imagens por mensagem` });
        continue;
      }
      imagens++;
      anexos.push({ nome, tipo, tamanho, dados, classe });
      continue;
    }

    if (classe === "texto") {
      const brutoTexto = typeof a.texto === "string" ? a.texto : "";
      if (!brutoTexto) {
        // texto sem conteúdo lido vira metadado honesto, não leitura inventada
        anexos.push({ nome, tipo, tamanho, classe: "metadados" });
        continue;
      }
      const espaco = Math.max(0, LIMITE_TEXTO_TOTAL - textoTotal);
      const corte = Math.min(LIMITE_TEXTO_ARQUIVO, espaco);
      if (corte <= 0) {
        recusados.push({ nome, motivo: "limite total de texto anexado atingido" });
        continue;
      }
      const texto = brutoTexto.slice(0, corte);
      textoTotal += texto.length;
      anexos.push({
        nome, tipo, tamanho, texto, classe,
        ...(brutoTexto.length > texto.length ? { truncado: true } : {}),
      });
      continue;
    }

    anexos.push({ nome, tipo, tamanho, classe });
  }
  return { anexos, recusados };
}

export const temImagem = (anexos: AnexoNormalizado[]) => anexos.some((a) => a.classe === "imagem");

/** Texto que acompanha os anexos no prompt (conteúdo de texto + avisos). */
export function textoDosAnexos(anexos: AnexoNormalizado[]): string {
  const partes: string[] = [];
  for (const a of anexos) {
    if (a.classe === "texto" && a.texto) {
      partes.push(
        `--- arquivo anexado: ${a.nome} (${a.tipo})${a.truncado ? " [truncado no limite de leitura]" : ""} ---\n${a.texto}\n--- fim de ${a.nome} ---`,
      );
    } else if (a.classe === "metadados") {
      partes.push(
        `[anexo não lido: ${a.nome} (${a.tipo}${a.tamanho ? `, ${a.tamanho} bytes` : ""}). ` +
        `O conteúdo deste formato não foi extraído; não invente o que há dentro — diga que ele foi anexado mas não lido.]`,
      );
    }
  }
  return partes.join("\n\n");
}

export type ParteConteudo =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

/**
 * Conteúdo da mensagem do usuário para o provedor. Sem imagem devolve a
 * string de sempre (compatível com todo o resto); com imagem devolve o
 * array multimodal OpenAI-compat que NVIDIA/OpenAI aceitam.
 */
export function conteudoMultimodal(
  texto: string,
  anexos: AnexoNormalizado[],
): string | ParteConteudo[] {
  const extra = textoDosAnexos(anexos);
  const corpo = [texto.trim(), extra].filter(Boolean).join("\n\n")
    || (temImagem(anexos) ? "Descreva e analise a(s) imagem(ns) anexada(s)." : "");
  if (!temImagem(anexos)) return corpo;
  return [
    { type: "text", text: corpo },
    ...anexos
      .filter((a) => a.classe === "imagem" && a.dados)
      .map((a) => ({ type: "image_url" as const, image_url: { url: a.dados! } })),
  ];
}

/** Metadados p/ persistir em messages.payload e reexibir no histórico. */
export function anexosParaHistorico(anexos: AnexoNormalizado[]) {
  return anexos.map((a) => ({
    nome: a.nome,
    tipo: a.tipo,
    tamanho: a.tamanho,
    classe: a.classe,
    // imagem redimensionada cabe no payload e volta no histórico; texto
    // NÃO é duplicado no banco (já foi ao modelo nesta mensagem)
    ...(a.classe === "imagem" && a.dados ? { url: a.dados } : {}),
    ...(a.truncado ? { truncado: true } : {}),
  }));
}

/** Título da conversa quando a 1ª mensagem é só anexo. */
export function tituloComAnexos(texto: string, anexos: AnexoNormalizado[]): string {
  const t = texto.trim();
  if (t) return t.slice(0, 80);
  if (anexos.length) return `Anexo: ${anexos[0].nome}`.slice(0, 80);
  return "Nova conversa";
}
