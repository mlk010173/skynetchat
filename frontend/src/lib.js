// Ligação real com o backend Supabase (Edge Functions + Auth + Realtime).
import { createClient } from "@supabase/supabase-js";
import { cacheSWR, erroDeChamadaApi, esperaBackoff, fetchComTimeout, funcaoAceitaExecucaoId, lerChunkComOciosidade } from "./conexao.js";
import { criarFiltroDuplicadosStream } from "./stream-dedup.js";

export { imagemDeResposta } from "./conexao.js";

export const SUPA_URL = import.meta.env.VITE_SUPABASE_URL;
export const SUPA_ANON = import.meta.env.VITE_SUPABASE_ANON_KEY;
export const API = `${SUPA_URL}/functions/v1`;

export const supabase = createClient(SUPA_URL, SUPA_ANON, {
  auth: { persistSession: true, autoRefreshToken: true, storageKey: "skynet-session" },
});

export async function getSession() {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session ?? null;
  } catch {
    return null;
  }
}

/** Chama uma edge function e devolve o JSON. NUNCA lança: falha de
 *  rede/timeout vira {ok:false,error,erro} — sem isso, login/cadastro/
 *  excluir/widgets/terminal ficavam em loading eterno sem catch.
 *  Timeout sempre; retry com backoff só em GET (ou opts.idempotente), para
 *  nunca duplicar uma escrita. opts.timeoutMs/opts.signal são aceitos. */
export async function api(path, opts = {}) {
  try {
    const session = await getSession();
    const metodo = opts.method ?? "GET";
    const res = await fetchComTimeout(`${SUPA_URL}/functions/v1/${path}`, {
      method: metodo,
      headers: {
        apikey: SUPA_ANON,
        // correlação ponta a ponta SÓ onde o CORS da função libera o
        // header: nas outras o preflight barrava a chamada inteira no
        // navegador e tudo virava "Sem conexão" (bug do Autorizar).
        ...(funcaoAceitaExecucaoId(path)
          ? { "x-execucao-id": opts.execucaoId || novaExecucaoId() }
          : {}),
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }, {
      timeoutMs: opts.timeoutMs ?? (metodo === "GET" ? 20000 : 120000),
      ...(opts.idempotente ? { retry: true } : {}),
      ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
    });
    const dados = await res.json().catch(() => null);
    if (!dados || typeof dados !== "object") {
      // corpo não-JSON (gateway/proxy): o status é a informação honesta
      return erroDeChamadaApi(path, {
        status: res.status,
        detalhe: `Resposta inválida da função ${String(path).split(/[/?#]/)[0]}`,
      });
    }
    if (!res.ok && dados.ok === undefined) dados.ok = false;
    if (!res.ok && !dados.error && !dados.erro) {
      // recusa sem error/erro (ex.: gateway 401): não mascarar como genérico
      const detalhe = typeof dados.message === "string" && dados.message ? dados.message : "";
      const e = erroDeChamadaApi(path, { status: res.status, detalhe });
      return { ...dados, ...e };
    }
    if (!res.ok) return { ...dados, status: res.status };
    return dados;
  } catch (e) {
    if (opts.signal?.aborted || e?.name === "AbortError") {
      return { ok: false, abortado: true, error: "Cancelado.", erro: "Cancelado." };
    }
    return erroDeChamadaApi(path, { timeout: e?.name === "TimeoutError" });
  }
}

/** fetch de stream: timeout até o primeiro byte (cabeçalhos) e AbortController
 *  próprio, que continua valendo para o timeout de ociosidade da leitura. */
async function fetchStream(url, init, sinalExterno, primeiroByteMs) {
  const ctl = new AbortController();
  const aoAbortar = () => ctl.abort(sinalExterno?.reason);
  if (sinalExterno?.aborted) ctl.abort(sinalExterno.reason);
  else sinalExterno?.addEventListener("abort", aoAbortar, { once: true });
  const timer = setTimeout(() => {
    const e = new Error("Tempo esgotado esperando o servidor começar a responder.");
    e.name = "TimeoutError";
    ctl.abort(e);
  }, primeiroByteMs);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    return { res, ctl, desligar: () => sinalExterno?.removeEventListener("abort", aoAbortar) };
  } catch (erro) {
    sinalExterno?.removeEventListener("abort", aoAbortar);
    throw erro;
  } finally {
    clearTimeout(timer);
  }
}

/** Chat em streaming SSE (resposta ao vivo, digitação em tempo real).
 *  Reconexão: só repete quando NADA chegou ainda, para nunca duplicar texto
 *  que o usuário já viu. Se a conexão cair no meio, o conteúdo é preservado
 *  e a interface recebe onIncompleto para oferecer continuar. */
export function novaExecucaoId() {
  const alea = (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, "");
  return `r${alea}`.slice(0, 40);
}

export async function streamChat(opcoesEntrada, handlers) {
  // a MESMA chave vale para as retentativas: o servidor reconhece o reenvio
  // e não processa duas vezes. Só repete quando NADA chegou (o interno
  // devolve "retry" só nesse caso), com backoff exponencial + jitter
  // (1,2s, 2,4s) e no máximo 2 reconexões; cancelar durante a espera
  // interrompe na hora, sem disparar outra tentativa.
  const opcoes = { ...opcoesEntrada, execucaoId: opcoesEntrada.execucaoId || novaExecucaoId() };
  for (let tentativa = 0; ; tentativa++) {
    const resultado = await streamChatInterno(opcoes, handlers);
    if (resultado !== "retry") return;
    if (tentativa >= 2) { handlers.onError("Sem conexão com o servidor."); return; }
    handlers.onReconectando?.(tentativa + 1);
    const espera = esperaBackoff(tentativa, { baseMs: 1200 });
    const cancelou = await new Promise((resolve) => {
      const aoAbortar = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        opcoes.signal?.removeEventListener("abort", aoAbortar);
        resolve(false);
      }, espera);
      opcoes.signal?.addEventListener("abort", aoAbortar, { once: true });
    });
    if (cancelou || opcoes.signal?.aborted) { handlers.onAbort?.(); return; }
  }
}

async function streamChatInterno({ conversationId, content, model, modo, continuar, signal, execucaoId, anexos, ferramenta, agente }, handlers) {
  // Terminal único e onAbort uma vez só: depois de done/erro/cancelado
  // nenhum quadro tardio (delta, etapa, atividade) é despachado.
  let abortNotificado = false;
  const notificarAbort = () => {
    if (abortNotificado) return;
    abortNotificado = true;
    handlers.onAbort?.();
  };
  const session = await getSession();
  if (signal?.aborted) { notificarAbort(); return "abortado"; }
  let res;
  let ctlStream = null;
  let desligarStream = () => {};
  try {
    // timeout de primeiro byte: 60s até os cabeçalhos; depois vale o de ociosidade
    ({ res, ctl: ctlStream, desligar: desligarStream } = await fetchStream(`${SUPA_URL}/functions/v1/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPA_ANON,
        ...(execucaoId ? { "x-execucao-id": execucaoId } : {}),
        ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
      },
      // conversa nova: o campo vai ausente (null faz o servidor recusar)
      // `modo` = preferência de inteligência (automatico|leve|maximo|especifico);
      // `model` segue sendo o que o roteador atual entende (auto|melhor|id).
      // anexos (multimodal/texto lido), ferramenta forçada do atalho e
      // agente selecionado vão estruturados; o edge valida tudo de novo
      body: JSON.stringify({
        ...(conversationId ? { conversationId } : {}),
        ...(continuar ? { continuar } : {}),
        ...(execucaoId ? { execucaoId } : {}),
        ...(modo ? { modo } : {}),
        ...(Array.isArray(anexos) && anexos.length ? { anexos } : {}),
        ...(ferramenta ? { ferramenta } : {}),
        ...(agente ? { agente } : {}),
        content, model,
      }),
    }, signal, 60000));
  } catch (erro) {
    if (signal?.aborted || erro?.name === "AbortError") { notificarAbort(); return "abortado"; }
    return "retry"; // nada chegou ainda (inclusive timeout): repetir é seguro, mesma execucaoId
  }
  const ctype = res.headers.get("content-type") ?? "";
  if (signal?.aborted) { desligarStream(); notificarAbort(); return "abortado"; }
  if (!ctype.includes("text/event-stream")) {
    const data = await res.json().catch(() => null);
    if (res.status === 409 && data?.duplicado) {
      // o servidor já está processando este mesmo envio: não duplica, não mostra erro
      handlers.onDuplicado?.();
      desligarStream();
      return "duplicado";
    }
    if (data?.error) handlers.onError(String(data.error));
    else if (!res.ok) handlers.onError(`Erro do servidor (HTTP ${res.status}).`);
    else handlers.onError("Resposta inesperada do servidor.");
    desligarStream();
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let recebeu = false;
  let recebeuAlgo = false; // qualquer evento (ferramenta etc.): repetir duplicaria a tela
  let terminou = false;
  let eventoAtual = null; // linha "event:" do SSE (Responses API)
  // o mesmo token/fim/erro chega em dois protocolos (canônico + AI SDK/
  // legado): o filtro entrega cada um uma vez só (ver stream-dedup.js)
  const filtro = criarFiltroDuplicadosStream();

  // Eventos canônicos da Responses API: repassa ao gerenciador da interface
  // e mantém o texto fluindo pelo mesmo caminho de antes.
  const despachaCanonico = (ev, tipoForcado) => {
    if (terminou || signal?.aborted) return true; // após terminal/cancelar: descarta
    const tipo = tipoForcado
      || (typeof ev?.type === "string" && (/^response\./.test(ev.type) || ev.type === "error") ? ev.type : null);
    if (!tipo) return false;
    recebeuAlgo = true;
    handlers.onEvento?.({ ...ev, type: tipo });
    if (tipo === "response.output_text.delta" && (ev.delta ?? ev.text)) {
      recebeu = true;
      const texto = String(ev.delta ?? ev.text);
      if (filtro.deltaCanonico(texto)) handlers.onDelta(texto);
    } else if (tipo !== "response.output_text.delta") {
      filtro.outroQuadro();
    }
    if (tipo === "response.output_text.done" && !recebeu) {
      recebeu = true;
      handlers.onDelta(String(ev.text ?? ""));
    }
    if (tipo === "response.completed") {
      terminou = true;
      if (filtro.done()) {
        handlers.onDone({
          conversationId: ev.response?.conversation_id ?? ev.response?.id ?? null,
          model: ev.response?.model ?? null,
          cota: ev.cota ?? null,
        });
      }
    }
    if (tipo === "response.failed" || tipo === "response.incomplete" || tipo === "error") {
      terminou = true;
      const msg = ev.response?.error?.message || ev.message || ev.error?.message
        || (tipo === "response.incomplete" ? "A resposta ficou incompleta." : "A geração falhou.");
      if (filtro.erro()) handlers.onError(String(msg));
    }
    return true;
  };

  while (true) {
    let quadro;
    try {
      // ociosidade: 90s sem nenhum byte = conexão morta, não espera infinita
      quadro = await lerChunkComOciosidade(reader, 90000, () => ctlStream?.abort());
    } catch (erro) {
      desligarStream();
      if (signal?.aborted) { try { reader.cancel(); } catch { /* já fechado */ } notificarAbort(); return "abortado"; }
      if (!recebeu && !recebeuAlgo) return "retry";
      handlers.onIncompleto?.("A conexão caiu antes do fim. O que já chegou está aqui.");
      return "parcial";
    }
    const { done, value } = quadro;
    if (done) break;
    if (signal?.aborted) { desligarStream(); try { reader.cancel(); } catch { /* já fechado */ } notificarAbort(); return "abortado"; }
    buffer += decoder.decode(value, { stream: true });
    // os quadros do AI SDK terminam em "\n" simples; o formato antigo usa "\n\n"
    const linhas = buffer.split("\n");
    buffer = linhas.pop() ?? "";
    for (const bruta of linhas) {
      if (terminou || signal?.aborted) continue; // quadro após terminal/cancelar: descarta
      const linha = bruta.trim();
      if (!linha) continue;
      if (linha.startsWith("event:")) {
        eventoAtual = linha.slice(6).trim();
        continue;
      }
      if (linha.startsWith("data:")) {
        try {
          const ev = JSON.parse(linha.slice(5).trim());
          recebeuAlgo = true;
          if (despachaCanonico(ev, eventoAtual)) { eventoAtual = null; continue; }
          eventoAtual = null;
          // quadro interno de métrica (skynet.usage etc.) não é texto nem
          // etapa: ignorar inteiro, nunca vazar JSON na conversa
          if (typeof ev?.type === "string" && ev.type.startsWith("skynet.")) { filtro.outroQuadro(); continue; }
          if (!ev || typeof ev !== "object") { filtro.outroQuadro(); continue; }
          if (ev.atividade && handlers.onAtividade) handlers.onAtividade(ev.atividade);
          if (ev.tool && handlers.onTool) handlers.onTool(ev);
          if (ev.imagem && handlers.onImage) handlers.onImage(String(ev.imagem));
          if (ev.delta) {
            recebeu = true;
            const texto = String(ev.delta);
            if (filtro.deltaSimples(texto)) handlers.onDelta(texto);
          } else filtro.outroQuadro();
          if (ev.done) { terminou = true; if (filtro.done()) handlers.onDone({ conversationId: ev.conversationId ?? null, model: ev.model, cota: ev.cota ?? null }); }
          if (ev.error && filtro.erro()) { terminou = true; handlers.onError(String(ev.error)); }
        } catch { /* quadro parcial */ }
        continue;
      }
      const sep = linha.indexOf(":");
      if (sep <= 0) continue;
      const tipo = linha.slice(0, sep);
      const corpo = linha.slice(sep + 1);
      try {
        if (tipo === "0") {
          const bruto = JSON.parse(corpo);
          if (!despachaCanonico(bruto)) {
            // 0: é texto; objeto desconhecido aqui é quadro interno, não
            // resposta — nunca concatenar JSON/[object Object] no chat
            if (typeof bruto === "string" && bruto) {
              recebeu = true;
              if (filtro.deltaSimples(bruto)) handlers.onDelta(bruto);
            } else filtro.outroQuadro();
          }
        }
        else if (tipo === "2") {
          filtro.outroQuadro();
          const itens = JSON.parse(corpo);
          for (const it of (Array.isArray(itens) ? itens : [itens])) {
            if (!it) continue;
            if (it.tipo === "atividade" && handlers.onAtividade) {
              handlers.onAtividade(it.evento ?? it);
            } else if (it.tipo === "etapa" && handlers.onTool) {
              handlers.onTool({ tool: it.ferramenta, titulo: it.titulo, status: it.estado, detalhe: it.detalhe, entrada: it.entrada, saida: it.saida, ms: it.ms, fontes: it.fontes, erro: it.erro, quando: it.quando });
            } else if (it.tipo === "permissao" && handlers.onPermissao) {
              handlers.onPermissao({ id: it.id, ferramenta: it.ferramenta, rotulo: it.rotulo, politica: it.politica, resumo: it.resumo });
            } else if (it.tipo === "clima" && handlers.onClima) {
              handlers.onClima(it.dados ?? it);
            } else if ((it.tipo === "conversor" || it.tipo === "relogio") && handlers.onWidgetChat) {
              handlers.onWidgetChat({ tipo: it.tipo, dados: it.dados ?? it });
            } else if (it.tipo === "devtool" && handlers.onDevtool) {
              handlers.onDevtool(it.dados ?? it);
            } else if (it.tipo === "lembrete" && handlers.onLembrete) {
              handlers.onLembrete(it.dados ?? it);
            } else if (it.tipo === "widget" && handlers.onWidget) {
              handlers.onWidget(it.spec ?? it);
            } else if (it.tipo === "arquivo" && handlers.onArquivo) {
              handlers.onArquivo({ nome: it.nome, mime: it.mime, conteudo: it.conteudo });
            } else if (it.tipo === "midia" && handlers.onMidia) {
              handlers.onMidia({ provedor: it.provedor, url: it.url, embed: it.embed, titulo: it.titulo, aviso: it.aviso });
            } else if (it.tipo === "print" && handlers.onPrint) {
              handlers.onPrint({ alvo: it.alvo, url: it.url, provedor: it.provedor });
            } else if (it.tipo === "imagem" && (it.alvo || /^print de/i.test(String(it.legenda || ""))) && handlers.onPrint) {
              const alvo = it.alvo || String(it.legenda || "").replace(/^print de\s*/i, "").trim();
              handlers.onPrint({ alvo, url: it.url, provedor: it.provedor });
            } else if (it.tipo === "imagem" && handlers.onImage) {
              handlers.onImage(String(it.url ?? it.imagem ?? ""));
            } else if (it.tipo === "raciocinio" && handlers.onReason) {
              handlers.onReason(String(it.texto ?? ""));
            } else if (it.tipo === "modelo" && handlers.onModelo) {
              handlers.onModelo(it);
            }
          }
        }
        else if (tipo === "3") { if (filtro.erro()) { terminou = true; handlers.onError(String(JSON.parse(corpo))); } }
        else if (tipo === "d") {
          const meta = JSON.parse(corpo) || {};
          terminou = true;
          if (filtro.done()) handlers.onDone(meta.messageMetadata ?? meta);
        } else filtro.outroQuadro();
      } catch { /* quadro parcial */ }
    }
  }
  desligarStream();
  if (signal?.aborted) { notificarAbort(); return "abortado"; }
  if (!recebeu && !terminou) { handlers.onError("Não foi possível responder agora. Tente de novo em instantes."); return "erro"; }
  if (recebeu && !terminou) {
    handlers.onIncompleto?.("A conexão caiu antes do fim. O que já chegou está aqui.");
    return "parcial";
  }
  return "ok";
}

/** Auth por código de 12 dígitos (modelo do site real). NUNCA lança:
 *  falha de rede/timeout vira {ok:false,error} (loading eterno no
 *  login/cadastro por código era exatamente a falta deste catch). */
export async function codeAuth(action, payload = {}, token = null) {
  try {
    const res = await fetchComTimeout(`${SUPA_URL}/functions/v1/auth-code`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPA_ANON,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ action, ...payload }),
    }, { timeoutMs: 20000 });
    const data = await res.json().catch(() => ({ ok: false, error: "Resposta inválida." }));
    if (data.ok && data.session) {
      await supabase.auth.setSession({ access_token: data.session.access_token, refresh_token: data.session.refresh_token });
    }
    return data;
  } catch (e) {
    const msg = e?.name === "TimeoutError"
      ? "O servidor demorou demais para responder. Tente de novo."
      : "Sem conexão com o servidor. Tente de novo.";
    return { ok: false, error: msg, erro: msg };
  }
}

/** Chamadas da API nova de conta (função `auth`, v39+): /functions/v1/auth?action=… */
const CONTA_ESCRITA = new Set(["logout","new-code","recovery-email","recovery-email-verify","recovery-request","apikey-new","apikey-revoke","admin-set-tier","admin-set-role","admin-novo-codigo","memory-save","memory-forget","support","login","access-code"]);
export async function contaAuth(action, payload = {}, token = null) {
  const temCorpo = (payload && Object.keys(payload).length > 0) || CONTA_ESCRITA.has(action);
  let res;
  try { res = await fetchComTimeout(`${SUPA_URL}/functions/v1/auth?action=${encodeURIComponent(action)}`, {
    method: temCorpo ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPA_ANON,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(temCorpo ? { body: JSON.stringify(payload ?? {}) } : {}),
  }, { timeoutMs: temCorpo ? 30000 : 20000 }); } catch { return { ok: false, error: "Falha de conexão. Tente de novo." }; }
  const data = await res.json().catch(() => ({ ok: false, error: "Resposta inválida." }));
  return data;
}

/** Exclui a PRÓPRIA conta (irreversível). Só a confirmação vai no corpo:
 *  a conta é a da sessão — o servidor recusa qualquer id informado. */
export async function excluirConta(confirmacao) {
  return api("conta-excluir", { method: "POST", body: { confirmacao } });
}

let MODEL_LIST = [];
export function setModelList(list) {
  // normaliza objetos {id} do /models para ids (nunca "[object Object]")
  MODEL_LIST = Array.isArray(list)
    ? [...new Set(list.map((m) => (typeof m === "string" ? m : m?.id)).filter((m) => typeof m === "string" && m))]
    : [];
}

/**
 * UMA chamada ao chat, sempre. Quem faz failover de modelo é o roteador
 * do servidor (pickChain: pedido primeiro + reserva na mesma execução);
 * refazer a cadeia no cliente multiplicava chamadas/ferramentas e
 * anulava o modo leve (auditoria 30, agente 21 P1-1). O retry de rede
 * interno do streamChat reutiliza a mesma execucaoId.
 */
export async function streamChatAuto({ conversationId, content, model, modo, continuar, signal, anexos, ferramenta, agente }, handlers) {
  if (signal?.aborted) { handlers.onAbort?.(); return; }
  const vivo = () => !signal?.aborted;
  const pedido = model || "auto";
  let modeloInformado = null; // modelo real que o servidor diz ter usado
  const r = await new Promise((resolve) => {
    if (signal?.aborted) { resolve({ ok: false, abortado: true }); return; }
    streamChat({ conversationId, content, model: pedido, modo, continuar, signal, anexos, ferramenta, agente, execucaoId: novaExecucaoId() }, {
      onDuplicado: () => resolve({ ok: false, abortado: true }),
      onTool: (toolEv) => { if (vivo()) handlers.onTool?.(toolEv); },
      onAtividade: (ev) => { if (vivo()) handlers.onAtividade?.(ev); },
      onImage: (url) => { if (vivo()) handlers.onImage?.(url); },
      onMidia: (m) => { if (vivo()) handlers.onMidia?.(m); },
      onPrint: (p) => { if (vivo()) handlers.onPrint?.(p); },
      onClima: (d) => { if (vivo()) handlers.onClima?.(d); },
      onLembrete: (l) => { if (vivo()) handlers.onLembrete?.(l); },
      onDevtool: (d) => { if (vivo()) handlers.onDevtool?.(d); },
      onWidget: (s) => { if (vivo()) handlers.onWidget?.(s); },
      onArquivo: (a) => { if (vivo()) handlers.onArquivo?.(a); },
      onReason: (txt) => { if (vivo()) handlers.onReason?.(txt); },
      onEvento: (ev) => { if (vivo()) handlers.onEvento?.(ev); },
      // incompleto também resolve: sem isto a promessa nunca assentava
      // e o send() ficava pendurado para sempre após uma queda no meio
      onIncompleto: (motivo) => { if (vivo()) handlers.onIncompleto?.(motivo); resolve({ ok: false, incompleto: true, erro: motivo }); },
      onReconectando: (tentativa) => handlers.onReconectando?.(tentativa),
      onModelo: (info) => { modeloInformado = info?.modelo ?? info?.model ?? modeloInformado; if (vivo()) handlers.onModelo?.(info); },
      onPermissao: (perm) => { if (vivo()) handlers.onPermissao?.(perm); },
      onDelta: (t) => { if (!vivo()) return; handlers.onDelta(t); },
      onDone: (info) => resolve({ ok: true, info: info ?? {} }),
      onError: (msg, configured) => resolve({ ok: false, erro: msg, configured }),
      onAbort: () => resolve({ ok: false, abortado: true }),
    });
  });
  if (r.abortado || signal?.aborted) { handlers.onAbort?.(); return; } // done tardio após cancelar não entrega
  if (r.incompleto) return; // já avisado via onIncompleto; sem onError duplicado
  if (r.ok) {
    // modelo usado de verdade (evento "modelo"/meta) vence o pedido
    // (auto/melhor); sem informação do servidor, fica o pedido e a tela
    // degrada honestamente em vez de inventar um modelo.
    const real = [modeloInformado, r.info?.model].find(
      (m) => m && !["auto", "melhor", "best"].includes(String(m).toLowerCase()),
    );
    handlers.onDone({ ...(r.info ?? {}), model: real ?? pedido, modeloPedido: pedido, switched: !!real && real !== pedido });
    return;
  }
  handlers.onError(r.erro ?? "Nao foi possivel responder agora.");
}


// ---------- ferramentas do agente (Render) ----------
export const AGENT_URL = String(import.meta.env.VITE_AGENT_URL ?? "").replace(/\/+$/, "");

/** GET no agente (ex.: /tools). Timeout generoso: o Render free demora a acordar. */
export async function agentGet(caminho) {
  if (!AGENT_URL) return { ok: false, erro: "agente nao configurado (VITE_AGENT_URL)" };
  try {
    const res = await fetchComTimeout(`${AGENT_URL}${caminho}`, { headers: { accept: "application/json" } }, { timeoutMs: 30000, retries: 1 });
    return await res.json();
  } catch { return { ok: false, erro: "sem conexao com o agente" }; }
}

/** /tools com cache stale-while-revalidate: devolve o guardado na hora e
 *  chama aoAtualizar quando o agente (acordado) responder. */
export function buscarTools(aoAtualizar) {
  return cacheSWR("tools", () => agentGet("/tools"), {
    ttlMs: 5 * 60 * 1000,
    aoAtualizar,
    validar: (d) => d?.ok === true && Array.isArray(d.ferramentas),
  });
}

/** Catálogo /models com cache stale-while-revalidate (muda raramente). */
export function buscarModelos(aoAtualizar) {
  return cacheSWR("models", () => api("models", { timeoutMs: 8000, retries: 1 }), {
    ttlMs: 15 * 60 * 1000,
    aoAtualizar,
    validar: (d) => d?.ok === true && Array.isArray(d.models) && d.models.length > 0,
  });
}

let ultimoPrewarm = 0;
/** Acorda o agente do Render em segundo plano, sem bloquear a interface.
 *  No máximo uma vez a cada 4 minutos; erro é ignorado de propósito. */
export function preaquecerAgente() {
  if (!AGENT_URL) return;
  const agora = Date.now();
  if (agora - ultimoPrewarm < 4 * 60 * 1000) return;
  ultimoPrewarm = agora;
  fetchComTimeout(`${AGENT_URL}/health`, { headers: { accept: "application/json" } }, { timeoutMs: 60000, retries: 0 })
    .then((r) => r.body?.cancel())
    .catch(() => { /* acordar é oportunista */ });
}

/** Executa uma ferramenta do agente pelo backend (a ponte `agent` guarda o token). */
export async function runTool(nome, args = {}) {
  const session = await getSession();
  try {
    const res = await fetchComTimeout(`${API}/agent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPA_ANON,
        // sem x-execucao-id: o CORS da ponte `agent` não libera o header
        // e o preflight barraria a chamada (mesmo bug do Autorizar)
        ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
      },
      body: JSON.stringify({ tool: nome, payload: args ?? {} }),
    }, { timeoutMs: 120000 });
    const data = await res.json().catch(() => null);
    if (!data) return { ok: false, erro: `Erro do servidor (HTTP ${res.status}).` };
    return data.ok ? data.resultado : { ok: false, erro: data.error };
  } catch { return { ok: false, erro: "sem conexao com o agente" }; }
}

/** Resposta completa (consome o SSE) para quando o texto ja esta pronto.
 *  Timeout de primeiro byte (60s) e de ociosidade (90s); sem retry, para não
 *  gerar a resposta duas vezes. Falha de rede vira { ok:false, erro }. */
export async function askOnce({ conversationId, content, model, modo, anexos, ferramenta, agente }) {
  const session = await getSession();
  const execucaoId = novaExecucaoId();
  let res; let ctl = null; let desligar = () => {};
  try {
    ({ res, ctl, desligar } = await fetchStream(`${SUPA_URL}/functions/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPA_ANON, "x-execucao-id": execucaoId, ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}) },
      body: JSON.stringify({
        ...(conversationId ? { conversationId } : {}),
        ...(modo ? { modo } : {}),
        ...(Array.isArray(anexos) && anexos.length ? { anexos } : {}),
        ...(ferramenta ? { ferramenta } : {}),
        ...(agente ? { agente } : {}),
        content, model, execucaoId,
      }),
    }, null, 60000));
  } catch {
    return { ok: false, erro: "Sem conexão com o servidor." };
  }
  try {
    const ctype = res.headers.get("content-type") ?? "";
    if (!ctype.includes("text/event-stream")) {
      const d = await res.json().catch(() => null);
      return { ok: false, erro: d?.error ?? `Erro do servidor (HTTP ${res.status}).` };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = ""; let texto = ""; let convId = conversationId ?? null; let usado = model;
    try {
      for (;;) {
        const { done, value } = await lerChunkComOciosidade(reader, 90000, () => ctl?.abort());
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const linhas = buf.split("\n");
        buf = linhas.pop() ?? "";
        for (const l of linhas) {
          const parte = l.startsWith("data:") ? l.slice(5).trim() : "";
          if (!parte || parte === "[DONE]") continue;
          try {
            const j = JSON.parse(parte);
            if (typeof j.delta === "string") texto += j.delta;
            if (j.conversationId) convId = j.conversationId;
            if (j.model) usado = j.model;
          } catch { /* ignora linha parcial */ }
        }
      }
    } catch {
      if (texto) return { ok: true, texto, conversationId: convId, model: usado, incompleto: true };
      return { ok: false, erro: "A conexão caiu antes da resposta." };
    }
    return { ok: true, texto, conversationId: convId, model: usado };
  } finally {
    desligar();
  }
}
