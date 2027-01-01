// Task Engine do SKYNET — núcleo puro e testável sobre o Tool Registry.
//
// Estados: pending -> queued -> running -> completed | failed | cancelled,
// com waiting_approval quando um passo sensível aguarda o usuário (aprovar
// retoma do mesmo passo; recusar/cancelar encerra). Progresso, histórico de
// eventos, retry com backoff, cancelamento (AbortSignal p/ a ferramenta) e
// idempotência por (userId, idempotencyKey).
//
// Persistência: o núcleo guarda em memória e expõe snapshot()/restaurar()
// (JSON) + hook aoMudar(tarefa) para o adaptador gravar onde quiser. A tabela
// correspondente está em supabase/migrations/20261228010000_tool_task_engine.sql
// (aditiva, ainda NÃO aplicada em produção). Sem o adaptador, reinício do
// processo perde tarefas em voo — limitação declarada, não escondida.
// HONESTIDADE (auditoria 30): este motor é API interna do Render
// (/engine/tasks, com token), NÃO está ligado ao fluxo do chat nem a
// subagentes; a visão pública declara persistencia/ligadoAoChat p/ ninguém
// vender como coordenação multiagente do produto.
import { obterAgente, validarPlano } from "./agents.mjs";

export const ESTADOS_TAREFA = ["pending", "queued", "running", "waiting_approval", "completed", "failed", "cancelled"];
const TERMINAIS = new Set(["completed", "failed", "cancelled"]);
const TRANSICOES = {
  pending: ["queued", "cancelled"],
  queued: ["running", "cancelled", "waiting_approval"],
  running: ["waiting_approval", "completed", "failed", "cancelled", "queued"],
  waiting_approval: ["queued", "running", "cancelled", "failed"],
  completed: [],
  failed: ["queued"], // retry manual
  cancelled: [],
};
const ERROS_RETRIAVEIS = new Set(["timeout", "excecao", "erro_da_ferramenta"]);

let contador = 0;
const idPadrao = (p) => `${p}_${Date.now().toString(36)}${(++contador).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export function criarTaskEngine(opcoes = {}) {
  const registry = opcoes.registry;
  if (!registry) throw new Error("task engine exige um tool registry");
  const agora = opcoes.agora ?? (() => Date.now());
  const gerarId = opcoes.gerarId ?? idPadrao;
  const dormir = opcoes.dormir ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const aoMudar = opcoes.aoMudar ?? null;
  const maxAtivasPorUsuario = opcoes.maxAtivasPorUsuario ?? 5;
  const maxPassos = opcoes.maxPassos ?? 25;
  const maxTarefas = opcoes.maxTarefas ?? 200;

  const tarefas = new Map(); // id -> tarefa
  const porIdempotencia = new Map(); // `${userId}:${chave}` -> id
  const controladores = new Map(); // id -> AbortController da execução atual
  const emVoo = new Map(); // id -> Promise da execução (single-flight)

  const iso = () => new Date(agora()).toISOString();

  function evento(tarefa, tipo, detalhe = {}) {
    tarefa.historico.push({ em: iso(), tipo, ...detalhe });
    tarefa.atualizadaEm = iso();
    if (aoMudar) { try { Promise.resolve(aoMudar(structuredClone(tarefa))).catch(() => {}); } catch { /* hook não quebra */ } }
  }

  function transitar(tarefa, novo) {
    if (tarefa.estado === novo) return { ok: true };
    if (!TRANSICOES[tarefa.estado].includes(novo)) {
      return { ok: false, erro: `transição inválida: ${tarefa.estado} -> ${novo}` };
    }
    const anterior = tarefa.estado;
    tarefa.estado = novo;
    evento(tarefa, "estado", { de: anterior, para: novo });
    return { ok: true };
  }

  function progresso(tarefa) {
    const total = tarefa.passos.length;
    const feitos = tarefa.passos.filter((p) => p.estado === "completed").length;
    return { total, feitos, percentual: total ? Math.round((feitos / total) * 100) : 100 };
  }

  function visao(tarefa) {
    return {
      ...structuredClone(tarefa),
      progresso: progresso(tarefa),
      // estado real, não vitrine: memória do processo, fora do chat
      persistencia: aoMudar ? "hook_aoMudar" : "memoria_do_processo",
      ligadoAoChat: false,
    };
  }

  /**
   * Cria a tarefa (pending). passos: [{ toolId, args, agenteId, descricao,
   * dependeDe: [índices], aprovado }]. Sem toolId = passo só de raciocínio
   * (conclui registrando a descrição; quem raciocina é o modelo, fora daqui).
   */
  function criarTarefa(entrada = {}) {
    const userId = entrada.userId ?? "anonimo";
    const passosBrutos = entrada.passos ?? [];
    if (!Array.isArray(passosBrutos) || passosBrutos.length === 0) return { ok: false, erro: "tarefa sem passos" };
    if (passosBrutos.length > maxPassos) return { ok: false, erro: `passos demais (máximo ${maxPassos})` };

    if (entrada.idempotencyKey) {
      const existenteId = porIdempotencia.get(`${userId}:${entrada.idempotencyKey}`);
      if (existenteId && tarefas.has(existenteId)) {
        const existente = tarefas.get(existenteId);
        const mesmoPayload = JSON.stringify(existente.passos.map((p) => [p.toolId, p.args])) ===
          JSON.stringify(passosBrutos.map((p) => [p.toolId ?? null, p.args ?? {}]));
        return { ok: true, tarefa: visao(existente), duplicada: true, payloadDivergente: !mesmoPayload };
      }
    }

    const ativas = [...tarefas.values()].filter((t) => t.userId === userId && !TERMINAIS.has(t.estado)).length;
    if (ativas >= maxAtivasPorUsuario) {
      return { ok: false, erro: `limite de ${maxAtivasPorUsuario} tarefas ativas por usuário atingido` };
    }

    if (passosBrutos.some((p) => !p || typeof p !== "object" || Array.isArray(p))) {
      return { ok: false, erro: "passo inválido (esperado objeto)" };
    }
    const passos = passosBrutos.map((p, i) => ({
      indice: i,
      descricao: String(p.descricao ?? p.toolId ?? `passo ${i}`),
      agenteId: p.agenteId ?? "general",
      toolId: p.toolId ?? null,
      args: p.args ?? {},
      dependeDe: p.dependeDe ?? (i === 0 ? [] : [i - 1]),
      aprovado: p.aprovado === true,
      estado: "pending",
      tentativas: 0,
      resultado: null,
      erro: null,
    }));
    const validacao = validarPlano(passos, registry);
    if (!validacao.ok) return { ok: false, erro: validacao.erros.join("; "), erros: validacao.erros };

    const tarefa = {
      id: gerarId("task"),
      userId,
      titulo: String(entrada.titulo ?? "Tarefa").slice(0, 160),
      estado: "pending",
      passos,
      tentativas: 0,
      maxTentativas: Number.isFinite(entrada.maxTentativas) ? Math.min(Math.max(entrada.maxTentativas, 0), 5) : 2,
      permissao: entrada.permissao ?? "READ",
      idempotencyKey: entrada.idempotencyKey ?? null,
      historico: [],
      criadaEm: iso(),
      atualizadaEm: iso(),
    };
    // Teto de memória: despeja as terminais mais antigas (ativas nunca).
    // Sem isso o Map só crescia no processo de vida longa do Render.
    if (tarefas.size >= maxTarefas) {
      for (const [idAntiga, antiga] of tarefas) {
        if (tarefas.size < maxTarefas) break;
        if (!TERMINAIS.has(antiga.estado)) continue;
        tarefas.delete(idAntiga);
        if (antiga.idempotencyKey) porIdempotencia.delete(`${antiga.userId}:${antiga.idempotencyKey}`);
      }
    }
    tarefas.set(tarefa.id, tarefa);
    if (tarefa.idempotencyKey) porIdempotencia.set(`${userId}:${tarefa.idempotencyKey}`, tarefa.id);
    evento(tarefa, "criada", { passos: passos.length });
    return { ok: true, tarefa: visao(tarefa), duplicada: false };
  }

  const obterTarefa = (id) => (tarefas.has(id) ? visao(tarefas.get(id)) : null);
  const listarTarefas = (filtro = {}) => [...tarefas.values()]
    .filter((t) => (!filtro.userId || t.userId === filtro.userId) && (!filtro.estado || t.estado === filtro.estado))
    .map(visao);

  function enfileirar(id) {
    const tarefa = tarefas.get(id);
    if (!tarefa) return { ok: false, erro: "tarefa não encontrada" };
    const r = transitar(tarefa, "queued");
    return r.ok ? { ok: true, tarefa: visao(tarefa) } : r;
  }

  function cancelar(id, motivo = "cancelada pelo usuário") {
    const tarefa = tarefas.get(id);
    if (!tarefa) return { ok: false, erro: "tarefa não encontrada" };
    if (TERMINAIS.has(tarefa.estado)) return { ok: false, erro: `tarefa já está ${tarefa.estado}` };
    controladores.get(id)?.abort();
    for (const passo of tarefa.passos) {
      if (passo.estado === "pending" || passo.estado === "running" || passo.estado === "waiting_approval") {
        passo.estado = "cancelled";
      }
    }
    tarefa.motivoCancelamento = motivo;
    transitar(tarefa, "cancelled");
    evento(tarefa, "cancelada", { motivo });
    return { ok: true, tarefa: visao(tarefa) };
  }

  /** Aprova o passo sensível que aguarda (ou um passo específico) e retoma. */
  async function aprovar(id, opcoesAprovacao = {}) {
    const tarefa = tarefas.get(id);
    if (!tarefa) return { ok: false, erro: "tarefa não encontrada" };
    if (TERMINAIS.has(tarefa.estado)) return { ok: false, erro: `tarefa já está ${tarefa.estado}` };
    const alvo = opcoesAprovacao.indice != null
      ? tarefa.passos[opcoesAprovacao.indice]
      : tarefa.passos.find((p) => p.estado === "waiting_approval");
    // Aprovar passo que não aguarda (ex.: durante running) duplicava a
    // execução da ferramenta (agente 02 A3): só waiting_approval aprova.
    if (!alvo || alvo.estado !== "waiting_approval") {
      return { ok: false, erro: "nenhum passo aguardando aprovação" };
    }
    alvo.aprovado = true;
    if (alvo.estado === "waiting_approval") alvo.estado = "pending";
    evento(tarefa, "aprovada", { passo: alvo.indice, por: opcoesAprovacao.por ?? tarefa.userId });
    if (tarefa.estado === "waiting_approval") transitar(tarefa, "queued");
    return executar(id);
  }

  /** Retry manual de tarefa failed: volta os passos falhos p/ pending. */
  async function retentar(id) {
    const tarefa = tarefas.get(id);
    if (!tarefa) return { ok: false, erro: "tarefa não encontrada" };
    if (tarefa.estado !== "failed") return { ok: false, erro: `retry só de tarefa failed (atual: ${tarefa.estado})` };
    for (const passo of tarefa.passos) {
      if (passo.estado === "failed") { passo.estado = "pending"; passo.erro = null; }
    }
    evento(tarefa, "retry_manual", {});
    transitar(tarefa, "queued");
    return executar(id);
  }

  /**
   * Executa até concluir, falhar, cancelar ou parar em waiting_approval.
   * Passos cujas dependências concluíram rodam; independentes em paralelo
   * até o paralelismo do agente do passo (teto global 3).
   */
  function executar(id) {
    // Single-flight por tarefa: chamadas concorrentes (approve/retry/
    // background) compartilham a MESMA execução — a ferramenta roda 1 vez.
    const atual = emVoo.get(id);
    if (atual) return atual;
    const promessa = executarInterno(id).finally(() => {
      if (emVoo.get(id) === promessa) emVoo.delete(id);
    });
    emVoo.set(id, promessa);
    return promessa;
  }

  async function executarInterno(id) {
    const tarefa = tarefas.get(id);
    if (!tarefa) return { ok: false, erro: "tarefa não encontrada" };
    if (TERMINAIS.has(tarefa.estado)) return { ok: true, tarefa: visao(tarefa) };
    if (tarefa.estado === "pending") transitar(tarefa, "queued");
    if (tarefa.estado === "waiting_approval") {
      const aguardando = tarefa.passos.some((p) => p.estado === "waiting_approval");
      if (aguardando) return { ok: true, tarefa: visao(tarefa) };
      transitar(tarefa, "queued");
    }
    transitar(tarefa, "running");
    const controlador = new AbortController();
    controladores.set(id, controlador);

    try {
      for (;;) {
        if (tarefa.estado === "cancelled") break;
        const prontos = tarefa.passos.filter((p) =>
          p.estado === "pending" &&
          p.dependeDe.every((d) => tarefa.passos[d].estado === "completed"));
        if (!prontos.length) break;
        const teto = Math.min(3, Math.max(...prontos.map((p) => obterAgente(p.agenteId)?.limites.paralelismo ?? 1)));
        const lote = prontos.slice(0, teto);
        const resultados = await Promise.all(lote.map((passo) => executarPasso(tarefa, passo, controlador.signal)));
        if (resultados.some((r) => r === "waiting_approval")) {
          if (tarefa.estado === "running") transitar(tarefa, "waiting_approval");
          break;
        }
        if (resultados.some((r) => r === "failed")) break;
      }
    } finally {
      controladores.delete(id);
    }

    if (tarefa.estado === "running") {
      if (tarefa.passos.every((p) => p.estado === "completed")) transitar(tarefa, "completed");
      else if (tarefa.passos.some((p) => p.estado === "failed")) transitar(tarefa, "failed");
      else if (tarefa.passos.some((p) => p.estado === "waiting_approval")) transitar(tarefa, "waiting_approval");
      else {
        // Dependência falhou/cancelou e sobrou passo pending inalcançável.
        for (const p of tarefa.passos) if (p.estado === "pending") p.estado = "failed", p.erro = { codigo: "dependencia_falhou", mensagem: "dependência não concluiu" };
        transitar(tarefa, "failed");
      }
    }
    evento(tarefa, "progresso", progresso(tarefa));
    return { ok: tarefa.estado === "completed" || tarefa.estado === "waiting_approval", tarefa: visao(tarefa) };
  }

  async function executarPasso(tarefa, passo, signal) {
    if (!passo.toolId) {
      passo.estado = "completed";
      passo.resultado = { ok: true, nota: "passo de raciocínio/planejamento (sem ferramenta)" };
      evento(tarefa, "passo_concluido", { passo: passo.indice });
      return "completed";
    }
    const agente = obterAgente(passo.agenteId);
    for (;;) {
      passo.estado = "running";
      passo.tentativas += 1;
      const r = await registry.executar(passo.toolId, passo.args, {
        userId: tarefa.userId,
        permissao: tarefa.permissao,
        aprovado: passo.aprovado,
        agenteId: passo.agenteId,
        ferramentasPermitidas: agente?.ferramentas ?? null,
        signal,
        taskId: tarefa.id,
      });
      if (r.status === "waiting_approval") {
        passo.estado = "waiting_approval";
        evento(tarefa, "aguardando_aprovacao", { passo: passo.indice, toolId: passo.toolId });
        return "waiting_approval";
      }
      if (r.status === "cancelled" || tarefa.estado === "cancelled") {
        passo.estado = "cancelled";
        return "cancelled";
      }
      if (r.ok) {
        passo.estado = "completed";
        passo.resultado = r.resultado ?? null;
        passo.erro = null;
        evento(tarefa, "passo_concluido", { passo: passo.indice, toolId: passo.toolId, executionId: r.executionId });
        return "completed";
      }
      passo.erro = r.erro;
      const retriavel = ERROS_RETRIAVEIS.has(r.erro?.codigo) && passo.tentativas <= tarefa.maxTentativas;
      if (!retriavel) {
        passo.estado = "failed";
        evento(tarefa, "passo_falhou", { passo: passo.indice, toolId: passo.toolId, erro: r.erro });
        return "failed";
      }
      evento(tarefa, "passo_retry", { passo: passo.indice, tentativa: passo.tentativas, erro: r.erro });
      await dormir(Math.min(100 * 2 ** passo.tentativas, 2000));
      if (signal.aborted || tarefa.estado === "cancelled") { passo.estado = "cancelled"; return "cancelled"; }
    }
  }

  function snapshot() {
    return JSON.stringify({ versao: 1, tarefas: [...tarefas.values()] });
  }
  function restaurar(json) {
    let dados;
    try { dados = typeof json === "string" ? JSON.parse(json) : json; }
    catch { return { ok: false, erro: "snapshot inválido (JSON)" }; }
    // Valida o snapshot INTEIRO antes de limpar: snapshot malformado não
    // destrói o estado bom nem deixa parcial (agente 02 B3).
    if (!dados || typeof dados !== "object" || !Array.isArray(dados.tarefas)) {
      return { ok: false, erro: "snapshot inválido (tarefas ausentes)" };
    }
    const ids = new Set();
    for (const tarefa of dados.tarefas) {
      if (!tarefa || typeof tarefa !== "object" || !tarefa.id || ids.has(tarefa.id)
        || !ESTADOS_TAREFA.includes(tarefa.estado) || !Array.isArray(tarefa.passos)
        || tarefa.passos.some((p) => !p || typeof p !== "object")) {
        return { ok: false, erro: "snapshot inválido (tarefa malformada)" };
      }
      ids.add(tarefa.id);
    }
    const novas = dados.tarefas.slice(-maxTarefas);
    tarefas.clear(); porIdempotencia.clear();
    for (const tarefa of novas) {
      // Execução em voo não sobrevive a reinício: running volta p/ queued.
      if (tarefa.estado === "running") tarefa.estado = "queued";
      for (const p of tarefa.passos) if (p.estado === "running") p.estado = "pending";
      tarefas.set(tarefa.id, tarefa);
      if (tarefa.idempotencyKey) porIdempotencia.set(`${tarefa.userId}:${tarefa.idempotencyKey}`, tarefa.id);
    }
    return { ok: true, tarefas: tarefas.size };
  }

  return { criarTarefa, obterTarefa, listarTarefas, enfileirar, executar, aprovar, retentar, cancelar, snapshot, restaurar };
}
