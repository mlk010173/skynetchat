import { gravarLocal } from "./consentimento.js";
// SKYNET · agentes especialistas selecionáveis (espelho do backend).
//
// A seleção NÃO é cosmética: o id vai no corpo do POST /chat (`agente`), o
// orquestrador (supabase/functions/_shared/agent-core/orquestrador.ts) troca
// agente/especialidade do plano, a atividade sai com esse agent_id, a
// instrução do especialista entra no system prompt e o Pesquisador força a
// ferramenta web_pesquisar de verdade. "auto" = classificação de sempre.

export const AGENTES = [
  { id: "auto", rotulo: "Automático", desc: "O SKYNET classifica o pedido e escolhe o especialista." },
  { id: "conversa", rotulo: "Conversa", desc: "Resposta direta e natural, sem relatório." },
  { id: "pesquisador", rotulo: "Pesquisador", desc: "Pesquisa na web de verdade e responde com fontes citadas." },
  { id: "programador", rotulo: "Programador", desc: "Código completo, com linguagem e risco apontado." },
  { id: "analista", rotulo: "Analista", desc: "Análise estruturada: dados, comparação e conclusão." },
  { id: "criador", rotulo: "Criador", desc: "Texto e imagem criativos prontos para usar." },
  { id: "operador", rotulo: "Operador", desc: "Executa a ação com as ferramentas e confirma o resultado." },
];

const CHAVE = "skynet-agente-selecionado-v1";

export function normalizarAgenteId(bruto) {
  const id = String(bruto ?? "").trim().toLowerCase();
  return AGENTES.some((a) => a.id === id) ? id : "auto";
}

export function agentePorId(id) {
  return AGENTES.find((a) => a.id === normalizarAgenteId(id)) ?? AGENTES[0];
}

export function lerAgenteSelecionado(armazenamento) {
  try {
    const store = armazenamento ?? globalThis.localStorage;
    return normalizarAgenteId(store?.getItem(CHAVE));
  } catch {
    return "auto";
  }
}

export function salvarAgenteSelecionado(id, armazenamento) {
  const limpo = normalizarAgenteId(id);
  try {
    const store = armazenamento ?? globalThis.localStorage;
    gravarLocal(CHAVE, limpo, store);
  } catch { /* modo privado: vale só nesta sessão */ }
  return limpo;
}

/** Campo `agente` do payload: auto vai ausente (backend classifica). */
export function payloadAgente(id) {
  const limpo = normalizarAgenteId(id);
  return limpo === "auto" ? {} : { agente: limpo };
}
