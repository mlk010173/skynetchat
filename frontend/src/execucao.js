// SKYNET · estado de execução do agente para a interface.
//
// Funções puras que traduzem os eventos reais do backend (passos de
// ferramenta do SSE, atividades do gerenciador de eventos, fontes citadas e
// o modelo informado pelo servidor) no que a tela mostra: progresso,
// ferramentas utilizadas, modelo usado e fontes.
//
// Regra: nada é inventado. Sem evento, sem etapa; sem modelo informado,
// a tela diz que o servidor não informou; progresso percentual só existe
// quando há etapas contáveis.

const PLACEHOLDERS_MODELO = new Set(["auto", "melhor", "best", "automatico", ""]);

/**
 * Modelo realmente usado, a partir do que o servidor informou
 * (evento tipo "modelo", meta do fim do stream ou response.model).
 * "auto"/"melhor" são pedidos, não modelos: devolvem null.
 */
export function modeloUsadoDe(...fontes) {
  for (const fonte of fontes) {
    if (!fonte) continue;
    const bruto = typeof fonte === "string"
      ? fonte
      : fonte.modelo ?? fonte.model ?? fonte.response?.model ?? null;
    const id = String(bruto ?? "").trim();
    if (id && !PLACEHOLDERS_MODELO.has(id.toLowerCase())) return id;
  }
  return null;
}

/** Tentativas do roteador (evento "modelo") já limpas para exibição. */
export function tentativasDe(evento) {
  const lista = Array.isArray(evento?.tentativas) ? evento.tentativas : [];
  return lista.filter((t) => t !== null && t !== undefined && String(t).trim()).map((t) => String(t)).slice(0, 8);
}

const ESTADOS_FINAIS = new Set(["concluida", "concluido", "falhou", "erro", "cancelada", "incompleto"]);
const ESTADOS_CONCLUIDOS = new Set(["concluida", "concluido"]);

/**
 * Texto seguro para a interface: string legível ou "".
 * Objeto/array e JSON bruto de ação (ex.: entrada da ferramenta
 * `{"consulta":"…"}`) nunca vão para a tela como estão — de um JSON
 * só sai um campo humano conhecido (consulta, url, título, erro…);
 * sem campo humano, devolve "" e quem chama esconde o bloco.
 */
const CAMPOS_HUMANOS = [
  "consulta", "query", "q", "pedido", "url", "titulo", "title",
  "mensagem", "message", "erro", "error", "detalhe", "resumo",
  "nome", "name", "cmd", "comando", "texto", "text", "expressao", "expr",
];
const humanoDe = (obj) => {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "";
  // nome/name da ferramenta é o último recurso: o argumento humano
  // (consulta/expressao, inclusive aninhado) descreve melhor a etapa.
  for (const campo of CAMPOS_HUMANOS) {
    if (campo === "nome" || campo === "name") continue;
    const v = obj[campo];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  for (const aninhado of ["payload", "arguments", "args", "parametros"]) {
    const v = humanoDe(obj[aninhado]);
    if (v) return v;
  }
  for (const campo of ["nome", "name"]) {
    const v = obj[campo];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
};
export function textoLegivel(valor) {
  if (typeof valor !== "string") return "";
  const t = valor.trim();
  if (!t) return "";
  // Cerca de código ```json ... ``` em volta do JSON de ação também some.
  const semCerca = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const candidato = semCerca !== t ? semCerca : t;
  if (candidato.startsWith("{") || candidato.startsWith("[")) {
    try {
      return humanoDe(JSON.parse(candidato)); // sem campo humano: não exibir
    } catch {
      // JSON truncado/inválido (ex.: entrada cortada em 240 chars no
      // backend): nunca devolver o fragmento bruto; só um campo humano
      // reconhecível, senão nada.
      const m = candidato.match(
        /"(?:consulta|query|expressao|erro|error|mensagem|message|detalhe|titulo|title|pedido|url)"\s*:\s*"([^"]{1,160})(?:"|$)/,
      );
      return m ? m[1] : "";
    }
  }
  // JSON de ação embutido em texto ("Vou pesquisar {\"consulta\":…}"):
  // troca o bloco pelo campo humano (ou remove) e mantém o resto.
  if (/\{\s*"(?:acao|action|tool|ferramenta|function|name|consulta|expressao)"\s*:/.test(t)) {
    return t.replace(/\{[^{}]*\}/g, (bloco) => {
      try { return humanoDe(JSON.parse(bloco)); } catch { return ""; }
    }).replace(/\s{2,}/g, " ").trim();
  }
  return t;
}

/**
 * Progresso honesto a partir das etapas reais.
 * percentual = etapas finais / total (null quando não há etapa contável,
 * para a tela mostrar estado indeterminado em vez de um número falso).
 */
export function progressoExecucao(passos = [], atividades = []) {
  const itens = [
    ...(Array.isArray(passos) ? passos : []).map((p) => p?.estado),
    ...(Array.isArray(atividades) ? atividades : []).map((a) => a?.estado),
  ].filter(Boolean).map(String);
  const total = itens.length;
  // "feitas" é só o que concluiu: etapa que falhou/cancelou é final para
  // a barra andar, mas nunca vira "concluída" nem 100% (divisão por zero
  // com 1 etapa e erro mostrava "100% · 1 concluída").
  const feitas = itens.filter((e) => ESTADOS_CONCLUIDOS.has(e)).length;
  const finais = itens.filter((e) => ESTADOS_FINAIS.has(e)).length;
  const falharam = itens.filter((e) => e === "falhou" || e === "erro").length;
  const canceladas = itens.filter((e) => e === "cancelada" || e === "cancelado").length;
  const executando = itens.some((e) => e === "executando" || e === "ativo");
  const falhou = falharam > 0;
  const tudoConcluido = total > 0 && feitas === total && !executando;
  const percentual = total === 0
    ? null
    : tudoConcluido
      ? 100
      : Math.min(99, Math.round((finais / total) * 100));
  const rotulo = total === 0
    ? "aguardando o servidor"
    : executando
      ? `etapa ${Math.min(finais + 1, total)} de ${total}`
      : [
          `${total} etapa${total === 1 ? "" : "s"}`,
          `${feitas} concluída${feitas === 1 ? "" : "s"}`,
          falharam ? `${falharam} com erro` : null,
          canceladas ? `${canceladas} cancelada${canceladas === 1 ? "" : "s"}` : null,
        ].filter(Boolean).join(" · ");
  return {
    total,
    feitas,
    finais,
    falharam,
    canceladas,
    executando,
    falhou,
    concluido: tudoConcluido,
    percentual,
    rotulo,
  };
}

/** Ferramentas realmente utilizadas (nomes únicos, na ordem de uso). */
export function ferramentasUsadas(passos = []) {
  const vistas = [];
  for (const p of Array.isArray(passos) ? passos : []) {
    const nome = String(p?.ferramenta ?? "").trim();
    if (nome && !vistas.includes(nome)) vistas.push(nome);
  }
  return vistas;
}

const dominioDe = (url = "") => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/**
 * Fontes normalizadas para o painel: índice, título, domínio e favicon.
 * Aceita os dois formatos reais (ferramenta: {titulo,url}; evento canônico:
 * {indice,url,titulo,dominio,favicon}) e deduplica por URL mantendo a ordem.
 */
export function normalizarFontes(fontes = []) {
  const vistas = new Set();
  const saida = [];
  for (const f of Array.isArray(fontes) ? fontes : []) {
    const url = String(f?.url ?? f?.link ?? "").trim();
    if (!url || vistas.has(url)) continue;
    vistas.add(url);
    const dominio = f?.dominio || f?.domain || dominioDe(url);
    saida.push({
      indice: saida.length + 1,
      url,
      titulo: String(f?.titulo ?? f?.title ?? dominio ?? url),
      dominio,
      favicon: f?.favicon || (dominio
        ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(dominio)}&sz=32`
        : ""),
    });
  }
  return saida;
}

/** Mescla fontes novas nas existentes (sem duplicar, reindexando). */
export function mesclarFontes(existentes = [], novas = []) {
  return normalizarFontes([...(existentes ?? []), ...(novas ?? [])]);
}

/**
 * Marca as etapas em andamento como canceladas (botão parar).
 * Devolve uma lista nova; etapas já finais não mudam.
 */
export function cancelarPassos(passos = []) {
  return (Array.isArray(passos) ? passos : []).map((p) =>
    p?.estado === "executando" ? { ...p, estado: "cancelada" } : p,
  );
}
