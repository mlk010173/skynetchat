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
 * Resumo HUMANO do pedido de autorização (cartão + texto do chat + painel).
 * Nunca JSON do payload: antes o fallback era
 * `Gerar imagem: {"prompt":"Lua roxa"}` na cara do usuário. Só campos
 * legíveis entram, um por vez, com teto; sem campo legível, só o rótulo.
 */
const CAMPOS_RESUMO: Record<string, [string, string]> = {
  // ferramenta -> [campo do payload, prefixo legível]
  imagem: ["prompt", "imagem"],
  terminal: ["cmd", "comando"],
  sandbox: ["cmd", "comando no sandbox"],
  deploy: ["alvo", "deploy em"],
  arquivo: ["nome", "arquivo"],
  widget: ["pedido", "widget"],
  mcp: ["ferramenta", "MCP"],
  web_pesquisar: ["consulta", "pesquisa"],
  abrir: ["url", "página"],
  navegar: ["url", "página"],
  print: ["alvo", "captura de"],
  clima: ["cidade", "clima em"],
  calcular: ["expressao", "cálculo"],
  lembrete: ["titulo", "lembrete"],
  midia: ["titulo", "mídia"],
  memoria: ["chave", "memória"],
  habilidade: ["pedido", "habilidade"],
};
const CAMPOS_GENERICOS = ["prompt", "consulta", "query", "titulo", "pedido", "texto", "nome", "url", "cidade", "expressao", "cmd", "alvo", "ferramenta"];

export function resumoHumanoPedido(ferramenta: string, payload: unknown): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const limpo = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  const especifico = CAMPOS_RESUMO[ferramenta];
  if (especifico) {
    const valor = limpo(p[especifico[0]]) || (ferramenta === "arquivo" ? limpo(p.pedido) : "")
      || (ferramenta === "widget" ? limpo(p.tipo) : "")
      || (ferramenta === "deploy" ? "render/vercel" : "")
      || (ferramenta === "mcp" ? "skynet_status" : "");
    if (valor) return `${especifico[1]}: ${valor}`;
  }
  for (const campo of CAMPOS_GENERICOS) {
    const valor = limpo(p[campo]);
    if (valor) return `${ROTULOS[ferramenta] ?? ferramenta}: ${valor}`;
  }
  return ROTULOS[ferramenta] ?? ferramenta;
}
