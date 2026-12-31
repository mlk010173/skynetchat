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
};

const ORDEM: Record<Politica, number> = { livre: 0, leve: 1, critico: 2, bloqueado: 3 };

export const ehPolitica = (v: unknown): v is Politica =>
  v === "livre" || v === "leve" || v === "critico" || v === "bloqueado";

/** Piso da ferramenta: o padrão dela (desconhecida = critico, fail-closed). */
export function pisoPolitica(ferramenta: string): Politica {
  return PADROES[ferramenta] ?? "critico";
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
