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

/**
 * Progresso honesto a partir das etapas reais.
 * percentual = etapas finais / total (null quando não há etapa contável,
 * para a tela mostrar estado indeterminado em vez de um número falso).
 */
export function progressoExecucao(passos = [], atividades = []) {
  const itens = [
    ...(Array.isArray(passos) ? passos : []).map((p) => p?.estado),
    ...(Array.isArray(atividades) ? atividades : []).map((a) => a?.estado),
  ].filter(Boolean);
  const total = itens.length;
  const feitas = itens.filter((e) => ESTADOS_FINAIS.has(String(e))).length;
  const executando = itens.some((e) => e === "executando" || e === "ativo");
  const falhou = itens.some((e) => e === "falhou" || e === "erro");
  return {
    total,
    feitas,
    executando,
    falhou,
    percentual: total > 0 ? Math.round((feitas / total) * 100) : null,
    rotulo: total === 0
      ? "aguardando o servidor"
      : executando
        ? `etapa ${Math.min(feitas + 1, total)} de ${total}`
        : `${total} etapa${total === 1 ? "" : "s"} · ${feitas} concluída${feitas === 1 ? "" : "s"}`,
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
