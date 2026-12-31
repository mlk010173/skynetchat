// Chamada de ferramenta escrita pelo próprio modelo no texto (XML ou
// JSON de ação) e o emissor que nunca deixa esse markup chegar ao
// usuário. Extraído de chat/index.ts na reconciliação Activity UI
// (2026-12-31) para ser testável na suíte Node (tests/modelo-ferramenta).
// Só ferramentas de leitura/geração entram por aqui; ação sensível
// continua no fluxo de permissão normal (detectTools + autorização).

// ---------------------------------------------------------------------------
// Chamada de ferramenta no formato do próprio modelo.
// Alguns modelos pequenos, quando não recebem "tools" no corpo da requisição,
// escrevem o pedido em XML dentro do texto: <tool_call><tool_name>buscar_web
// </tool_name><arg_key>consulta</arg_key><arg_value>...</arg_value></tool_call>
// Isso NÃO pode vazar para a tela e também não pode ser ignorado: aqui a gente
// lê, executa de verdade e devolve o resultado ao modelo.
export const APELIDOS_DE_FERRAMENTA: Record<string, string> = {
  buscar_web: "web_pesquisar",
  buscar_site: "web_pesquisar",
  web_search: "web_pesquisar",
  search_web: "web_pesquisar",
  google_search: "web_pesquisar",
  pesquisar_web: "web_pesquisar",
  pesquisar: "web_pesquisar",
  buscar: "web_pesquisar",
  abrir_url: "abrir",
  open_url: "abrir",
  navegar: "abrir",
  browse: "abrir",
  gerar_imagem: "imagem",
  generate_image: "imagem",
  previsao_tempo: "clima",
  weather: "clima",
  tempo_agora: "clima",
  cotacao: "moeda",
  exchange_rate: "moeda",
  calculadora: "calcular",
};

// Só ferramentas de leitura/geração entram por aqui. Ação sensível continua
// exigindo o fluxo de permissão normal (detectTools + cartão de autorização).
export const FERRAMENTAS_DO_MODELO = ["web_pesquisar", "abrir", "clima", "hora", "calcular", "moeda", "imagem", "github"];

// JSON de ação do modelo (nu ou em cerca ```json): {"acao":"pesquisar",
// "consulta":"…"}, {"name":"calcular","arguments":{"expressao":"1/0"}}.
// Só é ação quando tem chave de ação ou nome de ferramenta conhecida —
// JSON comum de resposta não entra aqui.
export function lerJsonAcao(texto: string): { nome: string; args: Record<string, string> } | null {
  const t = String(texto ?? "").trim()
    .replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (!t.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(t); } catch { return null; }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const bruto = String(obj.acao ?? obj.action ?? obj.tool ?? obj.ferramenta ??
    obj.function ?? obj.name ?? "").trim().toLowerCase();
  const nome = APELIDOS_DE_FERRAMENTA[bruto] ?? bruto;
  const aninhado = (obj.arguments ?? obj.args ?? obj.payload ?? obj.parametros) as
    Record<string, unknown> | undefined;
  const fonte = aninhado && typeof aninhado === "object" ? aninhado : obj;
  const args: Record<string, string> = {};
  for (const [k, v] of Object.entries(fonte)) {
    if (["acao", "action", "tool", "ferramenta", "function", "name"].includes(k)) continue;
    if (v != null && typeof v !== "object") args[k] = String(v);
  }
  if (nome && FERRAMENTAS_DO_MODELO.includes(nome)) return { nome, args };
  // Sem nome, mas com argumento típico de ferramenta: ainda é pedido de
  // ação, não resposta — quem chama decide executar ou só esconder.
  if (args.consulta || args.query) return { nome: "web_pesquisar", args };
  if (args.expressao || args.expr) return { nome: "calcular", args };
  return null;
}

export function lerChamadasDoModelo(texto: string): { nome: string; args: Record<string, string> }[] {
  const out: { nome: string; args: Record<string, string> }[] = [];
  const jsonAcao = lerJsonAcao(texto);
  if (jsonAcao) out.push(jsonAcao);
  const blocos = String(texto ?? "").match(/<(tool_call|tool_use|function_call)>[\s\S]*?<\/\1>/gi) ?? [];
  for (const b of blocos) {
    const nome = (
      b.match(/<tool_name>([\s\S]*?)<\/tool_name>/i)?.[1] ??
      b.match(/<(?:tool_call|tool_use|function_call)>\s*([A-Za-z0-9_.-]+)/i)?.[1] ??
      ""
    ).trim().toLowerCase();
    const args: Record<string, string> = {};
    const re = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(b))) args[m[1].trim()] = m[2].trim();
    if (nome) out.push({ nome, args });
  }
  return out;
}

// Remove markup/JSON de ferramenta do texto do modelo (XML, JSON nu ou
// em cerca ```json). JSON comum (sem chave de ação/ferramenta conhecida)
// é resposta legítima e passa.
export function limparTextoModelo(s: string): string {
  let t = String(s ?? "");
  t = t.replace(/<(tool_call|tool_use|function_call)>[\s\S]*?<\/\1>/gi, "");
  t = t.replace(/<(tool_call|tool_use|function_call)>[\s\S]*$/i, "");
  t = t.replace(/<\/?(tool_call|tool_use|function_call|tool_name|arg_key|arg_value|arg_name|parameter)\b[^>]*>/gi, "");
  // cerca ```json ... ``` fechada com JSON de ação dentro
  t = t.replace(/```(?:json)?\s*([\s\S]*?)```/gi, (bloco, dentro) =>
    lerJsonAcao(String(dentro)) ? "" : bloco);
  // cerca ainda aberta no fim do stream: segura até fechar/decidir
  t = t.replace(/```(?:json)?\s*\{[\s\S]*$/i, (trecho) =>
    /"(?:acao|action|tool|ferramenta|function|name|consulta|expressao)"\s*:/.test(trecho) ? "" : trecho);
  // JSON de ação nu ocupando a resposta inteira (ou o fim dela)
  const nu = t.trim();
  if (lerJsonAcao(nu)) return "";
  t = t.replace(/\{[^{}]*\}\s*$/, (bloco) => (lerJsonAcao(bloco) ? "" : bloco));
  // JSON de ação ainda incompleto no fim do stream: esconde da abertura
  t = t.replace(/\{\s*"(?:acao|action|tool|ferramenta|function|name|consulta|expressao)"[\s\S]*$/,
    (trecho) => (trecho.includes("}") ? trecho : ""));
  return t;
}

// Emissor que nunca deixa markup de ferramenta chegar ao usuário.
// Streama por diferença: acumula o bruto, limpa e emite apenas o que cresceu.
export function criarEmissorLimpo(emitir: (t: string) => void) {
  let cru = "";
  let emitido = "";
  const limpar = (s: string) => {
    // Eco da chamada em JSON (produção 2026-12-31, "Calcule 10/0"): o texto
    // inteiro é `{"name":"calcular","arguments":{...}}` (inclusive a
    // variante malformada `"arguments: {`) ou só `{"expressao":"10/0"}`.
    // Esconde desde a abertura para nunca streamar JSON bruto — inclusive
    // nome de ferramenta desconhecido, que o lerJsonAcao não reconhece.
    // JSON legítimo fechado e sem arguments/expressao é liberado inteiro.
    const inicio = s.trimStart().replace(/^```(?:json)?\s*/i, "");
    // A primeira chave ainda pode estar chegando ("{\n  \"na"): segura o
    // stream até decidir — o emissor por diferença não des-emite vazamento.
    const primeiraChave = inicio.match(/^\{\s*"?([A-Za-z_]*)/)?.[1]?.toLowerCase() ?? null;
    const chavesAcao = ["name", "tool", "function", "ferramenta", "expressao", "acao", "action", "consulta", "query"];
    if (primeiraChave !== null && chavesAcao.some((c) => c.startsWith(primeiraChave)) &&
        (!inicio.trimEnd().endsWith("}") || /arguments|expressao|consulta|query/i.test(inicio))) {
      return "";
    }
    return limparTextoModelo(s);
  };
  return {
    push(delta: string) {
      cru += delta;
      const limpo = limpar(cru);
      if (limpo.length > emitido.length) {
        emitir(limpo.slice(emitido.length));
        emitido = limpo;
      }
    },
    get texto() {
      return limpar(cru).trim();
    },
    get bruto() {
      return cru;
    },
  };
}

