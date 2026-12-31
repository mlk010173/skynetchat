// SKYNET · conversas do histórico: normalização, títulos, restauração.
//
// Contrato real do backend (supabase/functions/conversations):
//   GET  -> { ok, conversations: [{ id, title, updated_at }] }
//   GET ?id= -> { ok, messages: [{ role, content, created_at, payload }] }
//   DELETE ?id= -> { ok } (só apaga conversa do próprio dono)
// A UI lia `c.titulo`/`d.conversas` (campos que não existem), então o
// histórico mostrava sempre o texto de reserva e o painel contava zero.
// Este módulo é o único lugar que traduz o contrato; é puro e testável.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ehUuid(valor) {
  return typeof valor === "string" && UUID.test(valor.trim());
}

// Título padrão da coluna (schema: default 'Nova conversa') e reservas
// antigas da UI: não distinguem uma conversa da outra.
const GENERICOS = new Set(["", "nova conversa", "novo chat", "conversa sem título", "conversa sem titulo", "sem título", "sem titulo"]);

function limparTitulo(bruto) {
  return String(bruto ?? "").replace(/\s+/g, " ").trim().slice(0, 90);
}

function quandoCurto(valor) {
  const t = Date.parse(valor ?? "");
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${dd}/${mm} ${hh}:${mi}`;
}

/**
 * Título exibível de uma conversa. Título real do backend manda; o
 * genérico repetido ("Nova conversa") ganha data/hora (e, sem data, o
 * começo do id) para a lista não virar várias linhas idênticas.
 */
export function tituloDaConversa(conv) {
  const bruto = limparTitulo(conv?.title ?? conv?.titulo);
  if (!GENERICOS.has(bruto.toLowerCase())) return bruto;
  const quando = quandoCurto(conv?.updated_at ?? conv?.created_at);
  if (quando) return `Nova conversa · ${quando}`;
  if (ehUuid(conv?.id)) return `Nova conversa · #${conv.id.slice(0, 8)}`;
  return "Nova conversa";
}

/**
 * Lista do backend -> itens da UI. Aceita `conversations` (contrato) e
 * `conversas` (nome antigo que o painel esperava). Descarta id inválido
 * (não dá para abrir/apagar) e duplicata pelo id.
 */
export function normalizarConversas(resposta) {
  const lista = Array.isArray(resposta)
    ? resposta
    : Array.isArray(resposta?.conversations)
      ? resposta.conversations
      : Array.isArray(resposta?.conversas)
        ? resposta.conversas
        : [];
  const vistos = new Set();
  const itens = [];
  for (const c of lista) {
    if (!ehUuid(c?.id) || vistos.has(c.id)) continue;
    vistos.add(c.id);
    itens.push({
      id: c.id,
      title: tituloDaConversa(c),
      tituloOriginal: limparTitulo(c.title ?? c.titulo) || null,
      updated_at: c.updated_at ?? c.created_at ?? null,
    });
  }
  return itens;
}

/**
 * A mensagem inteira é só o eco da chamada de uma ferramenta em JSON
 * (gravado antes da correção do backend, ex.: {"acao":"buscar",
 * "consulta":...} / {"name":"calcular","arguments":{...}})? Na tela
 * vira nota honesta, nunca JSON bruto. JSON legítimo segue intacto.
 */
export function ehEcoJsonFerramenta(textoBruto) {
  let texto = String(textoBruto ?? "").trim();
  const cerca = texto.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (cerca) texto = cerca[1].trim();
  if (!texto.startsWith("{") || !texto.endsWith("}")) return false;
  try {
    const obj = JSON.parse(texto);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const chaves = Object.keys(obj).map((c) => c.toLowerCase());
    const temNome = chaves.some((c) => ["name", "tool", "function", "ferramenta", "acao", "action"].includes(c));
    const temArgs = chaves.some((c) =>
      ["arguments", "args", "parameters", "parametros", "expressao", "input", "consulta", "query"].includes(c));
    if (temNome && temArgs) return true;
    return chaves.length === 1 && ["expressao", "consulta", "query"].includes(chaves[0]);
  } catch {
    return /"(?:name|tool|function|ferramenta|acao|action)"\s*:\s*"[a-z0-9_.-]+"/i.test(texto) &&
      /arguments|expressao|consulta/i.test(texto);
  }
}

/** Mensagens do backend -> formato da tela (mesmo mapeamento da abertura). */
export function mensagensDoHistorico(mensagens) {
  if (!Array.isArray(mensagens)) return [];
  return [...mensagens]
    .sort((a, b) => (a?.created_at && b?.created_at ? String(a.created_at).localeCompare(String(b.created_at)) : 0))
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .map((m) => {
      const midia = m.payload?.midia;
      const quadro = m.payload?.quadro;
      const textoBruto = String(m.content ?? "");
      const ecoJson = m.role === "assistant" && ehEcoJsonFerramenta(textoBruto);
      return {
        role: m.role,
        id: m.id ?? null,
        text: ecoJson
          ? "A resposta anterior foi interrompida (a ferramenta não entregou resultado). Pergunte de novo que eu tento outra vez."
          : textoBruto,
        ...(ecoJson ? { incompleto: true } : {}),
        created_at: m.created_at ?? null,
        ...(midia ? { midia } : quadro?.tipo === "clima" ? { clima: quadro.dados } : {}),
      };
    });
}

/**
 * Mensagens de uma conversa, com resiliência ao backend em transição.
 * Caminho principal: GET conversations?id= (contrato; a branch backend
 * PR #16 já inclui id+payload no SELECT). Se ele falhar — ex.: função
 * antiga selecionando coluna inexistente (`payload`) devolve 500 —
 * cai para a leitura direta em `messages` pela RLS do dono
 * ("dono le mensagens"), sem payload e COM id, que é o que o replay
 * usa para casar message_id. Nunca inventa mensagem: sem os dois
 * caminhos, devolve o erro. Retorna { ok, mensagens, via } ou
 * { ok:false, motivo: "nao-encontrada"|"erro"|"rede", erro }.
 */
export async function buscarMensagensConversa(id, { chamarApi, cliente } = {}) {
  if (!ehUuid(id)) return { ok: false, motivo: "erro", erro: "Conversa sem id válido." };
  let erroApi = null;
  if (typeof chamarApi === "function") {
    try {
      const d = await chamarApi(`conversations?id=${encodeURIComponent(id)}`);
      if (d?.ok && Array.isArray(d.messages)) {
        return { ok: true, mensagens: mensagensDoHistorico(d.messages), via: "api" };
      }
      erroApi = String(d?.error || "");
      if (/não encontrada|nao encontrada/i.test(erroApi)) {
        return { ok: false, motivo: "nao-encontrada", erro: erroApi };
      }
    } catch {
      erroApi = "rede";
    }
  }
  if (cliente?.from) {
    try {
      const { data, error } = await cliente
        .from("messages")
        .select("id, role, content, created_at")
        .eq("conversation_id", id)
        .order("created_at", { ascending: true })
        .limit(500);
      if (!error && Array.isArray(data) && data.length) {
        return { ok: true, mensagens: mensagensDoHistorico(data), via: "rls" };
      }
      if (!error && Array.isArray(data)) {
        // vazia pode ser conversa nova ou conversa que não é sua:
        // a existência pela RLS de conversations distingue.
        const { data: conv } = await cliente
          .from("conversations").select("id").eq("id", id).maybeSingle();
        if (conv?.id === id) return { ok: true, mensagens: [], via: "rls" };
        if (erroApi && erroApi !== "rede") return { ok: false, motivo: "erro", erro: erroApi };
        return { ok: false, motivo: "nao-encontrada", erro: "Conversa não encontrada." };
      }
    } catch { /* cai no erro abaixo */ }
  }
  return erroApi === "rede" || !erroApi
    ? { ok: false, motivo: "rede", erro: "Sem conexão para abrir a conversa." }
    : { ok: false, motivo: "erro", erro: erroApi };
}

/**
 * Exclui UMA conversa pela rota existente (DELETE conversations?id=).
 * `chamarApi` é o api() de lib.js (injetável para teste). Id inválido
 * nunca vira requisição; falha do servidor volta como erro legível e a
 * conversa continua na lista (quem chama só remove em ok).
 */
export async function excluirConversa(id, chamarApi) {
  if (!ehUuid(id)) return { ok: false, erro: "Conversa sem id válido; recarregue o histórico." };
  if (typeof chamarApi !== "function") return { ok: false, erro: "Sem conexão para excluir agora." };
  try {
    const d = await chamarApi(`conversations?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (d?.ok) return { ok: true };
    return { ok: false, erro: String(d?.error || "Não foi possível excluir a conversa.") };
  } catch {
    return { ok: false, erro: "Sem conexão para excluir agora. A conversa continua salva." };
  }
}

// ---- conversa ativa: sobrevive ao reload (só o id; o conteúdo é relido
// do servidor e o replay da atividade roda sobre ele — nada de estado
// inventado no navegador). Novo chat/logout/excluir limpam a chave.
export const CHAVE_CONVERSA_ATIVA = "skynet-conversa-ativa-v1";

function armazenamentoPadrao() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function guardarConversaAtiva(id, armazenamento = armazenamentoPadrao()) {
  try {
    if (!armazenamento) return false;
    if (!ehUuid(id)) { armazenamento.removeItem(CHAVE_CONVERSA_ATIVA); return false; }
    armazenamento.setItem(CHAVE_CONVERSA_ATIVA, id);
    return true;
  } catch { return false; }
}

export function lerConversaAtiva(armazenamento = armazenamentoPadrao()) {
  try {
    const id = armazenamento?.getItem(CHAVE_CONVERSA_ATIVA);
    return ehUuid(id) ? id : null;
  } catch { return null; }
}

export function limparConversaAtiva(armazenamento = armazenamentoPadrao()) {
  try { armazenamento?.removeItem(CHAVE_CONVERSA_ATIVA); } catch { /* sem storage */ }
}

/**
 * Decide se o reload deve restaurar a conversa guardada. Só logado, com
 * id válido, tela ainda vazia e nada gerando — nunca por cima de uma
 * conversa que a pessoa já abriu ou começou.
 */
export function deveRestaurarConversa({ logado, idGuardado, totalMensagens, gerando } = {}) {
  return Boolean(logado && ehUuid(idGuardado) && !totalMensagens && !gerando);
}

/**
 * ID da conta para exibição: nunca o "—" mudo. Devolve o id real quando
 * existe; quem chama mostra "carregando…" enquanto a sessão restaura e
 * um aviso acionável se a sessão vier sem id.
 */
export function idDaConta(usuario, sessao) {
  const id = usuario?.id ?? sessao?.user?.id ?? sessao?.user_id ?? null;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/**
 * Controle de geração: cada envio ganha um token; só o token atual pode
 * desligar o estado "gerando" (botão parar). Sem isto, cancelar e já
 * enviar outra mensagem fazia o envio antigo terminar depois e apagar
 * o botão de parar da geração nova.
 */
export function criarControleGeracao() {
  let atual = 0;
  return {
    iniciar() { atual += 1; return atual; },
    ehAtual(token) { return token === atual && token !== 0; },
    invalidar() { atual += 1; return atual; },
  };
}
