// Parte pura dos artefatos: separar blocos ```artefato``` do texto e resumir
// a spec. Separada de artefatos.jsx (componente + pesquisa) para o chat não
// baixar o painel inteiro no chunk inicial; ele entra lazy quando aparece.

/** Quebra o texto em partes de texto e blocos ```artefato``` prontos para render. */
// Cache por texto: o Home chama isto para TODAS as mensagens a cada render
// (inclusive cada delta do stream); texto igual devolve as mesmas partes.
const cacheSeparar = new Map();
export function separarArtefatos(texto) {
  const chave = String(texto ?? "");
  const guardado = cacheSeparar.get(chave);
  if (guardado) return guardado;
  const partes = separarArtefatosSemCache(chave);
  if (cacheSeparar.size >= 200) cacheSeparar.clear();
  cacheSeparar.set(chave, partes);
  return partes;
}

function separarArtefatosSemCache(texto) {
  const partes = [];
  const re = /```(?:artefato|artifact)\s*\n([\s\S]*?)```/gi;
  let ultimo = 0;
  let m;
  while ((m = re.exec(texto))) {
    if (m.index > ultimo) partes.push({ tipo: "texto", conteudo: texto.slice(ultimo, m.index) });
    try {
      const spec = JSON.parse(m[1].trim());
      partes.push({ tipo: "artefato", spec });
    } catch {
      partes.push({ tipo: "texto", conteudo: m[0] });
    }
    ultimo = m.index + m[0].length;
  }
  if (ultimo < texto.length) partes.push({ tipo: "texto", conteudo: texto.slice(ultimo) });
  return partes;
}

/** Texto curto que acompanha o widget, citando as fontes quando existem. */
export function resumoDoArtefato(entrada) {
  const spec = Array.isArray(entrada) ? entrada[0] : entrada;
  if (!spec) return "";
  if (Array.isArray(entrada) && entrada.length > 1) {
    const f = entrada.find((x) => x.tipo === "fontes");
    const n = (f?.itens || []).length;
    const extras = entrada.length - 1;
    if (!n) return "Painéis prontos abaixo.";
    return extras > 0
      ? `Reuni ${n} ${n === 1 ? "fonte" : "fontes"} e ${extras} ${extras === 1 ? "painel" : "painéis"} de apoio.`
      : `Reuni ${n} ${n === 1 ? "fonte" : "fontes"}.`;
  }
  const n = (spec.itens || []).length;
  if (spec.tipo === "videos") return `Encontrei ${n} vídeos no YouTube agora.`;
  if (spec.tipo === "social") return `Localizei ${n} perfis e publicações públicas no Instagram.`;
  if (spec.tipo === "noticias") return `Levantei ${n} publicações recentes sobre o tema.`;
  if (spec.tipo === "fontes") return `Reuni ${n} fontes com trecho e link.`;
  if (spec.tipo === "clima") return `Clima ao vivo de ${spec.subtitulo || "sua cidade"}.`;
  if (spec.tipo === "fotos") return "Imagem recebida. Toque para ampliar.";
  return "";
}
