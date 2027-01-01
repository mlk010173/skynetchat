// SKYNET · fluxo do cartão de permissão (permissão -> decisão -> execução).
//
// O cartão chega no meio do stream, com o chat ainda "busy". Antes, clicar
// em "Autorizar e executar" nesse instante registrava a decisão no backend
// mas a retomada caía no guard silencioso do send() (busy) e nada acontecia
// na tela: o botão parecia morto. Erro de rede na decisão também sumia sem
// feedback (api() lança, ninguém capturava), negar não marcava o cartão como
// resolvido e autorizar marcava `resolvido` mas o render ignorava o campo,
// deixando os botões clicáveis para sempre (duplo clique = dupla retomada).
//
// Este módulo é a parte pura/testável: estado do cartão e transições.
// Quem chama (Home.jsx) faz a rede; aqui só decide o que a tela mostra.

/** Estados possíveis do cartão, derivados do objeto `permissao` da mensagem. */
export function estadoCartao(perm) {
  if (!perm) return "ausente";
  if (!perm.id) return "sem-id"; // backend não conseguiu registrar o pedido
  if (perm.decidindo) return "decidindo";
  if (perm.resolvido) return perm.negado ? "negado" : "autorizado";
  if (perm.erroDecisao) return "erro";
  return "pendente";
}

/** Só o estado pendente/erro aceita clique; o resto é terminal ou em curso. */
export function podeDecidir(perm) {
  const e = estadoCartao(perm);
  return e === "pendente" || e === "erro";
}

/**
 * Rótulo imediato do botão clicado. Antes, clicar em "Negar" mostrava
 * "Registrando…" no botão de AUTORIZAR (o rótulo não sabia a escolha).
 * Agora a transição "decidindo" guarda `escolha` e cada botão sabe se
 * foi ele: "Autorizando…" / "Negando…" com spinner no clicado, o outro
 * só desabilitado.
 */
export function rotuloBotaoDecisao(perm, autorizar) {
  if (estadoCartao(perm) === "decidindo" && perm.escolha === (autorizar ? "autorizar" : "negar")) {
    return autorizar ? "Autorizando…" : "Negando…";
  }
  return autorizar ? "Autorizar e executar" : "Negar";
}

/** O spinner vai só no botão que a pessoa clicou. */
export function decisaoEmCurso(perm, autorizar) {
  return estadoCartao(perm) === "decidindo" && perm.escolha === (autorizar ? "autorizar" : "negar");
}

/**
 * Aplica uma transição ao cartão da mensagem dona do pedido.
 * Devolve a MESMA lista quando nada muda (evita re-render à toa).
 * transicao: "decidindo" | "autorizado" | "negado" | "erro" (+ mensagem)
 * `escolha` ("autorizar" | "negar") acompanha o "decidindo" para o
 * feedback imediato cair no botão certo.
 */
export function aplicarTransicao(messages, pedidoId, transicao, erro = null, escolha = null) {
  if (!Array.isArray(messages) || !pedidoId) return messages;
  let mudou = false;
  const proxima = messages.map((m) => {
    if (m?.permissao?.id !== pedidoId) return m;
    const atual = m.permissao;
    let permissao = atual;
    if (transicao === "decidindo") {
      permissao = { ...atual, decidindo: true, erroDecisao: null, escolha: escolha === "negar" ? "negar" : "autorizar" };
    } else if (transicao === "autorizado") {
      permissao = { ...atual, decidindo: false, resolvido: true, negado: false, erroDecisao: null, escolha: null };
    } else if (transicao === "negado") {
      permissao = { ...atual, decidindo: false, resolvido: true, negado: true, erroDecisao: null, escolha: null };
    } else if (transicao === "erro") {
      permissao = { ...atual, decidindo: false, escolha: null, erroDecisao: String(erro || "Não consegui registrar a decisão.") };
    }
    if (permissao === atual) return m;
    mudou = true;
    return { ...m, permissao };
  });
  return mudou ? proxima : messages;
}

/**
 * O que fazer depois que o backend aceitou a autorização:
 * - chat livre: retomar já;
 * - chat ocupado (stream ainda fechando): enfileirar a retomada para o
 *   instante em que busy cair — nunca descartar em silêncio.
 */
export function destinoRetomada({ ocupado }) {
  return ocupado ? "enfileirar" : "retomar-agora";
}

/**
 * Resumo legível do cartão, mesmo para pedido gravado antes da correção
 * do backend. JSON legado SÓ é tratado como legado quando tem a forma
 * exata que o backend antigo gravava — `Rótulo da ferramenta: {json}`
 * ou o JSON puro — com parse válido e objeto de campos legíveis
 * (allowlist, vários campos, mesma regra do backend em politica.ts).
 *
 * Qualquer outra chave é texto humano e passa INTEIRO: antes, qualquer
 * `{` virava "JSON legado", então `comando: echo {a,b} && rm …` mostrava
 * só `comando: echo` e `comando: curl x {"prompt":"oi"}` virava
 * `imagem: oi` — o cartão escondia justamente o que autorizava.
 * Legado truncado/ilegível (rótulo conhecido + `{"…` sem fechar) não
 * mostra o JSON cru (pode ter campo interno/segredo): mostra o rótulo
 * com indicação de que o detalhe está truncado/ilegível.
 * Truncamento de valor mostra cabeça e cauda com `…[+N caracteres]…`,
 * e segredo óbvio (Bearer/JWT/token=…) é redigido também no texto
 * humano gravado antes da correção.
 */
const TETO_RESUMO = 240;

const ROTULOS_FERRAMENTA = {
  web_pesquisar: "Pesquisar na web", abrir: "Abrir página", navegar: "Navegar no site",
  calcular: "Calcular", moeda: "Consultar câmbio", clima: "Consultar clima", hora: "Ver hora",
  sistema: "Checar o sistema", infra: "Consultar infraestrutura", github: "Consultar GitHub",
  memoria: "Memória", midia: "Tocar mídia", print: "Capturar tela do site",
  habilidade: "Usar habilidade", perguntar: "Perguntar ao SKYNET", imagem: "Gerar imagem",
  widget: "Criar widget", arquivo: "Gerar arquivo", lembrete: "Criar lembrete",
  crm: "Consultar o CRM", mcp: "Usar ferramenta MCP", terminal: "Executar comando no servidor",
  deploy: "Publicar/deploy", sandbox: "Executar no sandbox", devtool: "Ferramentas de engenharia",
  computer: "Usar o computador", video: "Gerar vídeo",
};
const FERRAMENTA_POR_ROTULO = Object.fromEntries(
  Object.entries(ROTULOS_FERRAMENTA).map(([ferramenta, rotulo]) => [rotulo, ferramenta]),
);

function redigirSegredos(texto) {
  return texto
    .replace(/(--(?:password|passwd|senha|token|secret|api[_-]?key)\s+)[^\s,;"]+/gi, "$1[oculto]")
    .replace(/\b(Authorization\s*[:=]\s*)(?:Bearer|Basic)?\s*[^\s,;"]+/gi, "$1[oculto]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [oculto]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[jwt oculto]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16})\b/g, "[chave oculta]")
    .replace(/\b([a-z][a-z0-9+.-]{0,15}:\/\/)[^/@\s:]+:[^/@\s]+@/gi, "$1[oculto]@")
    .replace(/([?&](?:token|api[_-]?key|key|secret|senha|password|auth)=)[^&\s]+/gi, "$1[oculto]")
    .replace(
      /\b([A-Za-z0-9_-]{0,24}?(?:token|secret|senha|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]{0,24}\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[oculto]",
    );
}

function valorLegivel(v) {
  if (typeof v === "string") return redigirSegredos(v.replace(/\s+/g, " ").trim());
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (v === true) return "sim";
  if (Array.isArray(v)) return v.map((item) => valorLegivel(item)).filter(Boolean).join(", ");
  return "";
}

/** Corta no meio mostrando cabeça e cauda, com o tamanho do que sumiu. */
function truncarValor(valor, limite) {
  if (valor.length <= limite) return valor;
  let omitidos = valor.length - limite;
  for (let i = 0; i < 3; i++) {
    const marcador = ` …[+${omitidos} caracteres]… `;
    const visivel = Math.max(0, limite - marcador.length);
    const cabeca = Math.ceil(visivel * 0.6);
    const cauda = visivel - cabeca;
    const reais = valor.length - cabeca - cauda;
    if (reais === omitidos) {
      return valor.slice(0, cabeca) + marcador + (cauda ? valor.slice(-cauda) : "");
    }
    omitidos = reais;
  }
  return valor.slice(0, Math.max(0, limite - 1)) + "…";
}

/** Monta prefixo + partes dentro do teto, repartindo o espaço por peso. */
function montarResumo(prefixoBruto, partesBrutas) {
  const prefixo = truncarValor(prefixoBruto, 60);
  const vistas = new Set();
  let partes = partesBrutas.filter((p) => {
    if (!p.valor || vistas.has(p.valor)) return false;
    vistas.add(p.valor);
    return true;
  });
  if (!partes.length) return prefixo;
  let ocultos = 0;
  if (partes.length > 6) {
    ocultos = partes.length - 6;
    partes = partes.slice(0, 6);
  }
  const overhead = () =>
    prefixo.length + 2 +
    partes.reduce((s, p) => s + (p.rotulo ? p.rotulo.length + 2 : 0), 0) +
    3 * (partes.length - 1) +
    (ocultos ? ` (+${ocultos} campo(s) não exibido(s))`.length : 0);
  while (partes.length > 1 && overhead() + partes.length * 16 > TETO_RESUMO) {
    partes = partes.slice(0, -1);
    ocultos++;
  }
  const orcamento = Math.max(partes.length * 8, TETO_RESUMO - overhead());
  const alocacao = partes.map((p) => Math.min(p.valor.length, 16));
  let resto = orcamento - alocacao.reduce((s, n) => s + n, 0);
  while (resto > 0) {
    const abertos = partes
      .map((p, i) => ({ i, falta: p.valor.length - alocacao[i], peso: p.peso }))
      .filter((a) => a.falta > 0);
    if (!abertos.length) break;
    const pesoTotal = abertos.reduce((s, a) => s + a.peso, 0);
    let avancou = false;
    for (const a of abertos) {
      const ganho = Math.min(a.falta, resto, Math.max(1, Math.floor((resto * a.peso) / pesoTotal)));
      if (ganho > 0) {
        alocacao[a.i] += ganho;
        resto -= ganho;
        avancou = true;
      }
      if (resto <= 0) break;
    }
    if (!avancou) break;
  }
  const corpo = partes
    .map((p, i) => `${p.rotulo ? `${p.rotulo}: ` : ""}${truncarValor(p.valor, alocacao[i])}`)
    .join(" · ");
  return `${prefixo}: ${corpo}${ocultos ? ` (+${ocultos} campo(s) não exibido(s))` : ""}`;
}

// Allowlist de campos legíveis (espelho de politica.ts): campo fora daqui
// é interno/desconhecido e não aparece no cartão.
const CAMPOS_GENERICOS = [
  "acao", "ferramenta", "cmd", "comando", "codigo", "prompt", "consulta", "query",
  "titulo", "pedido", "texto", "mensagem", "pergunta", "nome", "url", "cidade",
  "expressao", "alvo", "repo", "busca", "chave", "valor", "quando", "tipo",
  "formato", "estilo", "tamanho", "provedor", "plataforma", "ambiente", "branch",
  "linguagem", "seletor", "extra", "conteudo", "duracao",
];
const CAMPOS_ARGS = [...CAMPOS_GENERICOS, "modelo", "limite", "de", "para"];
const ESPEC_RESUMO = {
  imagem: ["imagem", [["prompt", null], ["estilo", "estilo"], ["tamanho", "tamanho"], ["formato", "formato"]]],
  video: ["vídeo", [["prompt", null], ["pedido", "pedido"], ["texto", "texto"], ["estilo", "estilo"], ["duracao", "duração"]]],
  terminal: ["comando", [["cmd", null], ["comando", null], ["cwd", "pasta"]]],
  sandbox: ["comando no sandbox", [["cmd", null], ["codigo", "código"], ["linguagem", "linguagem"], ["cwd", "pasta"]]],
  arquivo: ["arquivo", [["nome", null], ["formato", "formato"], ["tipo", "tipo"], ["pedido", "pedido"], ["conteudo", "conteúdo"]]],
  widget: ["widget", [["tipo", null], ["pedido", "pedido"], ["texto", "texto"]]],
  web_pesquisar: ["pesquisa", [["consulta", null], ["query", null]]],
  abrir: ["página", [["url", null], ["alvo", null]]],
  navegar: ["página", [["url", null], ["consulta", "consulta"], ["alvo", "alvo"]]],
  print: ["captura de", [["url", null], ["alvo", null], ["pedido", "pedido"]]],
  clima: ["clima em", [["cidade", null]]],
  calcular: ["cálculo", [["expressao", null], ["expr", null]]],
  lembrete: ["lembrete", [["titulo", null], ["quando", "quando"], ["pedido", "pedido"]]],
  midia: ["mídia", [["titulo", null], ["consulta", null], ["url", "url"], ["provedor", "provedor"]]],
  github: ["GitHub", [["repo", null], ["acao", "ação"], ["pedido", "pedido"]]],
  sistema: ["sistema", [["pedido", null], ["texto", "texto"]]],
  infra: ["infraestrutura", [["pedido", null], ["texto", "texto"]]],
  habilidade: ["habilidade", [["nome", null], ["pedido", "pedido"], ["texto", "texto"]]],
  perguntar: ["pergunta", [["mensagem", null], ["pergunta", null], ["pedido", "pedido"], ["texto", "texto"], ["prompt", "prompt"]]],
};

/** Resumo a partir do payload legado; null se nenhum campo legível. */
function resumoDoPayload(ferramenta, dados) {
  const p = dados && typeof dados === "object" && !Array.isArray(dados) ? dados : {};
  const rotulo = ROTULOS_FERRAMENTA[ferramenta] ?? ferramenta;
  const usados = new Set();
  const parte = (campo, rotuloParte, peso) => {
    usados.add(campo);
    return { rotulo: rotuloParte, valor: valorLegivel(p[campo]), peso };
  };
  let prefixo = rotulo;
  let partes = [];
  const acao = valorLegivel(p.acao);
  if (ferramenta === "devtool") {
    const extra = valorLegivel(p.extra);
    usados.add("acao");
    usados.add("extra");
    prefixo = `devtool${acao ? ` ${acao}` : ""}${extra ? `/${extra}` : ""}`;
    partes = [parte("texto", null, 3), parte("pedido", "pedido", 1)];
  } else if (ferramenta === "mcp") {
    prefixo = `MCP ${valorLegivel(p.ferramenta) || "skynet_status"}`;
    usados.add("ferramenta");
    partes = [parte("pedido", null, 2)];
  } else if (ferramenta === "memoria") {
    usados.add("acao");
    prefixo = `memória${acao ? ` ${acao}` : ""}`;
    partes = [
      parte("texto", null, 3), parte("valor", "valor", 2),
      parte("consulta", "consulta", 2), parte("chave", "chave", 1), parte("tipo", "tipo", 1),
    ];
  } else if (ferramenta === "crm") {
    usados.add("acao");
    prefixo = `CRM${acao ? ` ${acao}` : ""}`;
    partes = [parte("busca", null, 2), parte("pedido", "pedido", 2)];
  } else if (ferramenta === "computer") {
    usados.add("acao");
    prefixo = `computador${acao ? ` ${acao}` : ""}`;
    partes = [
      parte("url", null, 2), parte("texto", "texto", 2), parte("alvo", "alvo", 1),
      parte("seletor", "seletor", 1), parte("pedido", "pedido", 1),
    ];
    const x = valorLegivel(p.x);
    const y = valorLegivel(p.y);
    usados.add("x");
    usados.add("y");
    if (x && y) partes.push({ rotulo: "posição", valor: `${x},${y}`, peso: 1 });
  } else if (ferramenta === "deploy") {
    prefixo = valorLegivel(p.alvo) ? "deploy em" : "deploy";
    partes = [
      parte("alvo", null, 2), parte("ambiente", "ambiente", 1), parte("branch", "branch", 1),
      parte("acao", "ação", 1), parte("pedido", "pedido", 2),
    ];
  } else if (ferramenta === "moeda") {
    const valor = valorLegivel(p.valor);
    const de = valorLegivel(p.de);
    const para = valorLegivel(p.para);
    usados.add("valor");
    usados.add("de");
    usados.add("para");
    prefixo = "moeda";
    partes = valor || de || para
      ? [{ rotulo: null, valor: [valor, de && para ? `${de} → ${para}` : de || para].filter(Boolean).join(" "), peso: 2 }]
      : [];
  } else if (ESPEC_RESUMO[ferramenta]) {
    const [prefixoEspec, campos] = ESPEC_RESUMO[ferramenta];
    prefixo = prefixoEspec;
    partes = campos.map(([campo, rotuloParte], i) => parte(campo, rotuloParte, i === 0 ? 3 : 1));
    if (ferramenta === "lembrete" && p.listar === true) prefixo = "lembrete listar";
    if (ferramenta === "infra" && p.tudo === true) {
      partes.push({ rotulo: "escopo", valor: "tudo", peso: 1 });
    }
    usados.add("listar");
    usados.add("tudo");
  }
  const argsBrutos = p.args ?? p.arguments ?? p.parametros;
  if (argsBrutos && typeof argsBrutos === "object" && !Array.isArray(argsBrutos)) {
    for (const campo of CAMPOS_ARGS) {
      const valor = valorLegivel(argsBrutos[campo]);
      if (valor) partes.push({ rotulo: `args.${campo}`, valor, peso: 1 });
    }
  }
  usados.add("args");
  usados.add("arguments");
  usados.add("parametros");
  let temValor = partes.some((parteResumo) => parteResumo.valor);
  for (const campo of CAMPOS_GENERICOS) {
    if (usados.has(campo)) continue;
    const valor = valorLegivel(p[campo]);
    if (!valor) continue;
    const principal = ["prompt", "consulta", "query", "titulo", "pedido", "texto", "nome", "url", "cidade", "expressao", "cmd", "alvo"].includes(campo);
    partes.push({ rotulo: !temValor && principal ? null : campo, valor, peso: 0.5 });
    temValor = true;
  }
  if (!partes.some((parteResumo) => parteResumo.valor)) return null;
  return montarResumo(prefixo, partes);
}

export function resumoLegivel(perm) {
  const bruto = String(perm?.resumo ?? "").replace(/\s+/g, " ").trim();
  const ferramenta = String(perm?.ferramenta ?? "");
  const rotulo = String(perm?.rotulo || ROTULOS_FERRAMENTA[ferramenta] || ferramenta || "esta ação");
  if (!bruto) return "o SKYNET quer executar esta ação";

  // Forma legada exata: `Rótulo conhecido: {"campo":…}` (ou o nome da
  // ferramenta como prefixo, que era o fallback do rótulo antigo).
  const comRotulo = bruto.match(/^([^:{]{1,60}?):\s*(\{[\s\S]*)$/);
  if (comRotulo) {
    const prefixo = comRotulo[1].trim();
    const resto = comRotulo[2];
    const ferramentaDoRotulo = FERRAMENTA_POR_ROTULO[prefixo];
    const ehLegado = ferramentaDoRotulo || prefixo === rotulo || prefixo === ferramenta;
    if (ehLegado && /^\{\s*"/.test(resto)) {
      try {
        const dados = JSON.parse(resto);
        if (dados && typeof dados === "object" && !Array.isArray(dados)) {
          return resumoDoPayload(ferramentaDoRotulo || ferramenta, dados) ?? prefixo;
        }
      } catch { /* legado truncado: não mostrar cru nem inventar */ }
      return `${prefixo} (detalhe truncado ou ilegível)`;
    }
  }
  // JSON puro legado: o resumo inteiro é o objeto do payload.
  if (/^\{\s*"/.test(bruto)) {
    try {
      const dados = JSON.parse(bruto);
      if (dados && typeof dados === "object" && !Array.isArray(dados)) {
        return resumoDoPayload(ferramenta, dados) ?? rotulo;
      }
    } catch { /* idem */ }
    return `${rotulo} (detalhe truncado ou ilegível)`;
  }
  // Texto humano (inclusive comando com chaves): inteiro, só redigindo
  // segredo óbvio gravado antes da correção do backend.
  return redigirSegredos(bruto);
}
