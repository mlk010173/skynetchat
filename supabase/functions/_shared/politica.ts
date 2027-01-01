// politica — núcleo puro das permissões de ferramenta (sem banco/rede).
//
// livre     -> roda direto (leitura, cálculo, consulta)
// leve      -> pede autorização uma vez por dia
// critico   -> pede autorização a cada execução
// bloqueado -> não roda nunca
//
// PISO DE CONSENTIMENTO: a política gravada pelo usuário pode apertar
// (critico/bloqueado), nunca afrouxar abaixo do padrão da ferramenta.
// Sem o piso, terminal/sandbox/mcp/deploy/devtool podiam ser postos em
// "livre" na página de Permissões e o cartão de autorização sumia —
// contra a matriz ("crítico pede sempre, mesmo ADM"). Linha antiga
// abaixo do piso também não vale: aplicarPiso corrige na leitura.

export type Politica = "livre" | "leve" | "critico" | "bloqueado";

export const PADROES: Record<string, Politica> = {
  // leitura e cálculo
  web_pesquisar: "livre",
  abrir: "livre",
  navegar: "livre",
  calcular: "livre",
  moeda: "livre",
  clima: "livre",
  hora: "livre",
  sistema: "livre",
  infra: "leve",
  github: "livre",
  memoria: "livre",
  midia: "livre",
  print: "livre",
  habilidade: "livre", // cálculo/texto puro, sem execução no servidor
  perguntar: "livre", // pergunta ao próprio chat (cota do chat continua valendo)
  // gera ou grava algo
  imagem: "leve",
  widget: "leve",
  arquivo: "leve",
  lembrete: "leve", // grava no painel do usuário
  crm: "livre", // consulta read-only do CRM
  mcp: "critico", // comandos via MCP sempre pedem autorização
  // mexe no servidor
  terminal: "critico",
  deploy: "critico",
  sandbox: "critico",
  devtool: "critico",
  computer: "critico", // navegador controlado: mesma classe do terminal
  video: "leve", // geração cara: autorização 1x/dia no chat, clique direto vale
};

export const ROTULOS: Record<string, string> = {
  web_pesquisar: "Pesquisar na web",
  abrir: "Abrir página",
  navegar: "Navegar no site",
  calcular: "Calcular",
  moeda: "Consultar câmbio",
  clima: "Consultar clima",
  hora: "Ver hora",
  sistema: "Checar o sistema",
  infra: "Consultar infraestrutura",
  github: "Consultar GitHub",
  memoria: "Memória",
  midia: "Tocar mídia",
  print: "Capturar tela do site",
  habilidade: "Usar habilidade",
  perguntar: "Perguntar ao SKYNET",
  imagem: "Gerar imagem",
  widget: "Criar widget",
  arquivo: "Gerar arquivo",
  lembrete: "Criar lembrete",
  crm: "Consultar o CRM",
  mcp: "Usar ferramenta MCP",
  terminal: "Executar comando no servidor",
  deploy: "Publicar/deploy",
  sandbox: "Executar no sandbox",
  devtool: "Ferramentas de engenharia",
  computer: "Usar o computador",
  video: "Gerar vídeo",
};

/** Nomes de execução (agent/MCP) -> ferramenta canônica configurável. */
export const ALIASES_FERRAMENTA: Record<string, string> = {
  memoria_salvar: "memoria",
  memoria_buscar: "memoria",
  skynet_memoria: "memoria",
  skynet_imagem: "imagem",
  skynet_print: "print",
  skynet_infra: "infra",
  skynet_midia: "midia",
  computador: "computer",
  codex: "terminal",
};

export const ferramentaCanonica = (ferramenta: string): string =>
  ALIASES_FERRAMENTA[ferramenta] ?? ferramenta;

/**
 * Política de uma linha gravada, com a janela leve->livre de 24h.
 * aprovado_em no futuro NÃO libera (relógio/linha adulterada): só vale
 * 0 <= idade < 24h. Sem isto, timestamp futuro liberava até ele + 24h.
 */
export function politicaDaLinha(
  ferramenta: string,
  politicaGravada: unknown,
  aprovadoEm: unknown,
  agora = Date.now(),
): Politica {
  const politica = aplicarPiso(ferramentaCanonica(ferramenta), politicaGravada);
  if (politica !== "leve" || !aprovadoEm) return politica;
  const horas = (agora - Date.parse(String(aprovadoEm))) / 3_600_000;
  return horas >= 0 && horas < 24 ? "livre" : "leve";
}

/** Mais restritiva entre políticas (leitura dupla JWT x x-session). */
export function politicaMaisRestritiva(politicas: Politica[]): Politica {
  let pior: Politica = "livre";
  for (const p of politicas) if (ORDEM[p] > ORDEM[pior]) pior = p;
  return pior;
}

const ORDEM: Record<Politica, number> = { livre: 0, leve: 1, critico: 2, bloqueado: 3 };

export const ehPolitica = (v: unknown): v is Politica =>
  v === "livre" || v === "leve" || v === "critico" || v === "bloqueado";

/** Piso da ferramenta: o padrão dela (desconhecida = critico, fail-closed). */
export function pisoPolitica(ferramenta: string): Politica {
  return PADROES[ferramentaCanonica(ferramenta)] ?? "critico";
}

/** Política efetiva: nunca abaixo do piso; valor inválido cai no piso. */
export function aplicarPiso(ferramenta: string, politica: unknown): Politica {
  const piso = pisoPolitica(ferramenta);
  if (!ehPolitica(politica)) return piso;
  return ORDEM[politica] < ORDEM[piso] ? piso : politica;
}

export type ModoConta = "novato" | "cliente" | "pro" | "adm";

/**
 * Modo efetivo da conta para permissões do agente.
 * - novato: sem login (não autoriza nada)
 * - cliente: logado free (avançadas fechadas)
 * - pro: tier pro (avançadas com autorização)
 * - adm: role admin/dev/owner/dono ou tier admin (leve vira livre no
 *   chat; crítico continua pedindo sempre)
 */
export function modoDaConta(opts: { logado: boolean; papel?: string; tier?: string }): ModoConta {
  if (!opts.logado) return "novato";
  const papel = String(opts.papel ?? "").trim().toLowerCase();
  if (["admin", "dev", "owner", "dono"].includes(papel) || opts.tier === "admin") return "adm";
  if (opts.tier === "pro") return "pro";
  return "cliente";
}

// --- Aliases da frente RBAC (mesma semântica estrita da auditoria) ---
export const ferramentaConhecida = (ferramenta: string): boolean =>
  Object.prototype.hasOwnProperty.call(PADROES, ferramenta);
export const pisoDa = pisoPolitica;
export const politicaEfetiva = aplicarPiso;

/** A escolha pode ser gravada? (ferramenta conhecida + política >= piso) */
export function escolhaPermitida(
  ferramenta: string,
  politica: unknown,
): { ok: true } | { ok: false; erro: string } {
  if (!ferramentaConhecida(ferramenta)) {
    return { ok: false, erro: `Ferramenta desconhecida: ${ferramenta || "(vazia)"}.` };
  }
  if (!ehPolitica(politica)) {
    return { ok: false, erro: "Informe 'politica' (livre, leve, critico ou bloqueado)." };
  }
  const piso = pisoPolitica(ferramenta);
  if (ORDEM[politica] < ORDEM[piso]) {
    return {
      ok: false,
      erro: `${ROTULOS[ferramenta] ?? ferramenta} pede autorização ${
        piso === "critico" ? "a cada execução" : "1x por dia"
      } e isso não pode ser desligado. Você pode bloquear a ferramenta.`,
    };
  }
  return { ok: true };
}

/**
 * Resumo HUMANO e HONESTO do pedido de autorização (cartão + texto do
 * chat + painel). O cartão é o que a pessoa lê antes de autorizar, então
 * ele não pode esconder o que está autorizando:
 * - vários campos legíveis relevantes por ferramenta (allowlist), não só
 *   o primeiro: devtool mostra ação+texto+pedido, MCP mostra
 *   ferramenta+pedido+args, memória/CRM/computador mostram a ação;
 * - campo fora da allowlist (interno/desconhecido) nunca entra, e valor
 *   com cara de segredo (Bearer, JWT, token=…, senha=…, credencial em
 *   URL) é redigido — mostra que há um segredo, sem vazar o segredo;
 * - truncamento mostra cabeça E cauda com `…[+N caracteres]…`: cauda
 *   escondida era onde cabia um `&& rm …` depois do teto antigo de 160;
 * - o total cabe em 240 caracteres, que é o teto do `resumo` gravado
 *   (permissoes.ts corta em 240): nada some em silêncio na gravação.
 * Sem campo legível, só o rótulo — nunca JSON do payload, nunca alvo
 * inventado (o antigo "deploy em: render/vercel" sem alvo no payload).
 */
const TETO_RESUMO = 240;

type ParteResumo = { rotulo: string | null; valor: string; peso: number };

/** Redige segredo óbvio dentro de um valor legível, sem esconder o resto. */
function redigirSegredos(texto: string): string {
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

/** Valor escalar legível (string/número/booleano true/lista de escalares). */
function valorLegivel(v: unknown): string {
  if (typeof v === "string") return redigirSegredos(v.replace(/\s+/g, " ").trim());
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (v === true) return "sim";
  if (Array.isArray(v)) {
    return v.map((item) => valorLegivel(item)).filter(Boolean).join(", ");
  }
  return "";
}

/** Corta no meio mostrando cabeça e cauda, com o tamanho do que sumiu. */
function truncarValor(valor: string, limite: number): string {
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
function montarResumo(prefixoBruto: string, partesBrutas: ParteResumo[]): string {
  const prefixo = truncarValor(prefixoBruto, 60);
  const vistas = new Set<string>();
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
  // mínimo por parte + repartição do resto por peso, sem passar do valor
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

// Allowlist de campos legíveis. Campo fora daqui é interno/desconhecido
// e não aparece no cartão, mesmo que o payload o traga.
const CAMPOS_GENERICOS = [
  "acao", "ferramenta", "cmd", "comando", "codigo", "prompt", "consulta", "query",
  "titulo", "pedido", "texto", "mensagem", "pergunta", "nome", "url", "cidade",
  "expressao", "alvo", "repo", "busca", "chave", "valor", "quando", "tipo",
  "formato", "estilo", "tamanho", "provedor", "plataforma", "ambiente", "branch",
  "linguagem", "seletor", "extra", "conteudo", "duracao",
];
const CAMPOS_ARGS = [...CAMPOS_GENERICOS, "modelo", "limite", "de", "para"];

// ferramenta -> [prefixo, [campo, rótulo da parte][]] na ordem de leitura;
// a primeira parte pesa mais na repartição do teto.
const ESPEC_RESUMO: Record<string, [string, [string, string | null][]]> = {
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

export function resumoHumanoPedido(ferramenta: string, payload: unknown): string {
  const p = (payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload
    : {}) as Record<string, unknown>;
  const rotulo = ROTULOS[ferramenta] ?? ferramenta;
  const usados = new Set<string>();
  const parte = (campo: string, rotuloParte: string | null, peso: number): ParteResumo => {
    usados.add(campo);
    return { rotulo: rotuloParte, valor: valorLegivel(p[campo]), peso };
  };

  let prefixo = rotulo;
  let partes: ParteResumo[] = [];
  const acao = valorLegivel(p.acao);
  if (ferramenta === "devtool") {
    const extra = valorLegivel(p.extra);
    usados.add("acao");
    usados.add("extra");
    prefixo = `devtool${acao ? ` ${acao}` : ""}${extra ? `/${extra}` : ""}`;
    partes = [parte("texto", null, 3), parte("pedido", "pedido", 1)];
  } else if (ferramenta === "mcp") {
    // skynet_status é o padrão real da execução quando falta a ferramenta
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

  // Args aninhados (MCP/modelo): só subcampos da allowlist, rotulados.
  const argsBrutos = p.args ?? p.arguments ?? p.parametros;
  if (argsBrutos && typeof argsBrutos === "object" && !Array.isArray(argsBrutos)) {
    const args = argsBrutos as Record<string, unknown>;
    for (const campo of CAMPOS_ARGS) {
      const valor = valorLegivel(args[campo]);
      if (valor) partes.push({ rotulo: `args.${campo}`, valor, peso: 1 });
    }
  }
  usados.add("args");
  usados.add("arguments");
  usados.add("parametros");

  // Demais campos legíveis da allowlist que o payload trouxer (forma nova
  // de payload não some do cartão), com peso menor que os da ferramenta.
  let temValor = partes.some((parteResumo) => parteResumo.valor);
  for (const campo of CAMPOS_GENERICOS) {
    if (usados.has(campo)) continue;
    const valor = valorLegivel(p[campo]);
    if (!valor) continue;
    // primeiro campo legível vai sem rótulo (é o assunto do cartão);
    // os demais vão rotulados para não virar uma frase só confusa
    const principal = ["prompt", "consulta", "query", "titulo", "pedido", "texto", "nome", "url", "cidade", "expressao", "cmd", "alvo"].includes(campo);
    partes.push({ rotulo: !temValor && principal ? null : campo, valor, peso: 0.5 });
    temValor = true;
  }

  if (!partes.some((parteResumo) => parteResumo.valor)) return truncarValor(rotulo, TETO_RESUMO);
  return montarResumo(prefixo, partes);
}
