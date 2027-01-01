// Backend do agente SKYNET (Render). Sem dependencias externas.
// Rotas: /health, /tools (catalogo), /mcp (JSON-RPC: tools/list, tools/call, ping),
//        /tools/web_pesquisar, /tools/abrir, /tools/memoria_salvar, /tools/memoria_buscar,
//        /tools/terminal (com whitelist e token).
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { criarComputador, ACOES_DISPONIVEIS as ACOES_COMPUTADOR, executarAcao } from "./computer.mjs";
import { criarToolRegistry } from "./engine/tool-registry.mjs";
import { AGENTES, selecionarAgente, planejarTarefa } from "./engine/agents.mjs";
import { criarTaskEngine } from "./engine/task-engine.mjs";
import { negacaoAvancado, planoDosHeaders, recursoDaFerramenta } from "./plano.mjs";

const run = promisify(execFile);

// Cancelamento real: o sinal da requisição (cliente desconectou) chega a
// cada handler combinado com o timeout próprio de cada fetch/processo.
export function sinalComTimeout(sinal, ms) {
  const timeout = AbortSignal.timeout(ms);
  if (!sinal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([sinal, timeout]);
  const ctl = new AbortController();
  for (const s of [sinal, timeout]) {
    if (s.aborted) { ctl.abort(s.reason); break; }
    s.addEventListener("abort", () => ctl.abort(s.reason), { once: true });
  }
  return ctl.signal;
}
export function lancarSeCancelado(sinal) {
  if (sinal?.aborted) {
    const e = sinal.reason instanceof Error ? sinal.reason : new Error("execução cancelada");
    if (!e.codigo) e.codigo = "cancelado";
    throw e;
  }
}
const PORT = process.env.PORT ?? 10000;
const TOKEN = process.env.AGENT_TOKEN ?? "";
const SUPA_URL = process.env.SUPABASE_URL ?? "";
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_ANON_KEY ?? "";
const memoriaOk = () => Boolean(SUPA_URL && SUPA_KEY);

// Sentry (monitoramento de erros): ativa só com SENTRY_DSN no ambiente.
// Import dinâmico para o agente seguir rodando sem a dependência instalada
// (a suite do CI roda sem npm install) e sem quebrar se o SDK faltar.
if (process.env.SENTRY_DSN) {
  import("@sentry/node")
    .then((Sentry) => Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.SENTRY_ENVIRONMENT ?? "production",
      tracesSampleRate: 0.1,
      sendDefaultPii: false,
    }))
    .catch((e) => console.warn("sentry: SDK indisponivel (" + (e?.message ?? e) + ")"));
}

// SKYNET COMPUTER montado no mesmo processo: /compute/<acao> exige o mesmo token
// do agente. O navegador (Chromium) só sobe quando alguém chama "iniciar".
const computador = criarComputador({ autorizado: agenteAutorizado, prefixo: "/compute", instalarSinais: true });

function agenteAutorizado(req) {
  const authorization = req?.headers?.authorization ?? req?.headers?.Authorization ?? "";
  const token = String(authorization).replace(/^Bearer\s+/i, "");
  if (!TOKEN || !token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}
/**
 * Lê o corpo de uma resposta com teto de bytes (streaming, cancela o resto).
 * Sem teto, uma página/feed gigante estourava a memória do worker free
 * antes do slice de texto. Devolve { texto, truncado }.
 */
export async function lerTextoLimitado(res, maxBytes) {
  const corpo = res?.body;
  if (!corpo || typeof corpo.getReader !== "function") {
    const texto = typeof res.text === "function"
      ? String(await res.text())
      : JSON.stringify(await res.json());
    return { texto: texto.slice(0, maxBytes), truncado: texto.length > maxBytes };
  }
  const leitor = corpo.getReader();
  const decodificador = new TextDecoder();
  let texto = "";
  let lidos = 0;
  let truncado = false;
  try {
    for (;;) {
      const { done, value } = await leitor.read();
      if (done) break;
      lidos += value.byteLength;
      if (lidos > maxBytes) {
        const excesso = lidos - maxBytes;
        texto += decodificador.decode(value.subarray(0, value.byteLength - excesso), { stream: true });
        truncado = true;
        await leitor.cancel().catch(() => {});
        break;
      }
      texto += decodificador.decode(value, { stream: true });
    }
  } finally {
    try { leitor.releaseLock(); } catch { /* já liberado */ }
  }
  texto += decodificador.decode();
  return { texto, truncado };
}

/**
 * Detector de conteúdo sensível p/ o portão de escrita de memória
 * (espelho enxuto de _shared/memoria.ts:detectarSensivel — o Render não
 * importa TS da edge). Conservador de propósito: falso positivo custa
 * uma memória a menos; falso negativo custa segredo no prompt/painel.
 */
export function detectarSensivelMemoria(texto) {
  const t = String(texto ?? "");
  const motivos = [];
  if (/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/.test(t)) motivos.push("jwt");
  if (/\bsk-[A-Za-z0-9_-]{10,}/.test(t)) motivos.push("chave_openai");
  if (/\b[rs]k_(live|test)_[A-Za-z0-9]{10,}/.test(t)) motivos.push("chave_stripe");
  if (/\bgh[pousr]_[A-Za-z0-9]{16,}/.test(t) || /\bgithub_pat_[A-Za-z0-9_]{20,}/.test(t)) motivos.push("token_github");
  if (/\bsbp_[A-Za-z0-9]{16,}/.test(t) || /\bsb_(secret|publishable)_[A-Za-z0-9_-]{10,}/.test(t)) motivos.push("token_supabase");
  if (/\bAKIA[0-9A-Z]{16}\b/.test(t)) motivos.push("chave_aws");
  if (/\bAIza[0-9A-Za-z_-]{20,}/.test(t)) motivos.push("chave_google");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t)) motivos.push("chave_privada");
  if (/\bbearer\s+[A-Za-z0-9._-]{20,}/i.test(t)) motivos.push("bearer_token");
  if (/\b(postgres|postgresql|mysql|mongodb(\+srv)?|redis):\/\/[^\s]+:[^\s]+@/i.test(t)) motivos.push("url_com_senha");
  if (/(?:^|[^\w])(senha|password|passwd|pwd|passphrase|credencial)\b[^.\n]{0,24}?(?::|=|é|eh|\be\b)\s*["']?([^\s"',;]{3,})/i.test(t)) motivos.push("senha");
  if (/\b(api[\s_-]?key|apikey|access[\s_-]?token|auth[\s_-]?token|refresh[\s_-]?token|client[\s_-]?secret|secret[\s_-]?key|chave\s+de\s+api|token\s+de\s+acesso)\b\s*(?::|=|é|eh)?\s*["']?([A-Za-z0-9_\-.]{12,})/i.test(t)) motivos.push("token_generico");
  return { sensivel: motivos.length > 0, motivos };
}

async function memoriaSalvar(email, texto, sinal) {
  if (!memoriaOk()) return memoriaIndisponivel();
  if (!texto || typeof texto !== "string" || !texto.trim()) return { ok: false, erro: "texto obrigatorio" };
  if (texto.length > 4000) return { ok: false, erro: "texto longo demais (max. 4000)" };
  // Portão de escrita: dono identificado é obrigatório (nada de balde
  // "anonimo" compartilhado) e segredo nunca vira memória.
  if (typeof email !== "string" || !email.trim() || email.length > 200) {
    return { ok: false, erro: "dono obrigatorio para guardar memoria" };
  }
  const sensivel = detectarSensivelMemoria(texto);
  if (sensivel.sensivel) {
    return { ok: false, erro: "nao guardo conteudo sensivel em memoria (" + sensivel.motivos.join(", ") + ")" };
  }
  lancarSeCancelado(sinal); // não grava memória após cancelar
  try {
    const r = await fetch(SUPA_URL.replace(/\/+$/, "") + "/rest/v1/agent_memory", {
      method: "POST",
      headers: { "content-type": "application/json", apikey: SUPA_KEY, authorization: "Bearer " + SUPA_KEY, prefer: "return=minimal" },
      body: JSON.stringify({ email: email.trim(), texto: texto.slice(0, 4000) }),
      signal: sinalComTimeout(sinal, 10000),
    });
    if (!r.ok) return { ok: false, erro: "falha ao gravar (" + r.status + ")" };
    return { ok: true, gravado: true };
  } catch {
    return { ok: false, erro: "falha ao gravar (timeout ou rede)" };
  }
}
async function memoriaBuscar(email, consulta, sinal) {
  if (!memoriaOk()) return memoriaIndisponivel();
  if (consulta !== undefined && consulta !== null && typeof consulta !== "string") {
    return { ok: false, erro: "consulta invalida" };
  }
  // Sem dono, nada de busca global em agent_memory (memória de todos).
  if (typeof email !== "string" || !email.trim() || email.length > 200) {
    return { ok: false, erro: "dono obrigatorio para buscar memoria" };
  }
  // "*" também é curinga no ilike do PostgREST: fora, junto de % e _.
  const limpo = String(consulta || "").replace(/[%_*]/g, "").slice(0, 120);
  let url = SUPA_URL.replace(/\/+$/, "") + "/rest/v1/agent_memory?select=texto,criado_em&order=criado_em.desc&limit=5&texto=ilike." + encodeURIComponent("*" + limpo + "*");
  url += "&email=eq." + encodeURIComponent(email.trim());
  try {
    const r = await fetch(url, {
      headers: { apikey: SUPA_KEY, authorization: "Bearer " + SUPA_KEY },
      signal: sinalComTimeout(sinal, 10000),
    });
    if (!r.ok) return { ok: false, erro: "falha na busca (" + r.status + ")" };
    const { texto } = await lerTextoLimitado(r, 128 * 1024);
    return { ok: true, resultados: JSON.parse(texto || "[]") };
  } catch {
    return { ok: false, erro: "falha na busca (timeout ou rede)" };
  }
}
const VERSION = "1.3.3";
const MAX_TEXTO = 9000;
const UA = "Mozilla/5.0 (compatible; skynet-agent/" + VERSION + ")";

// Somente leitura e diagnostico do servidor. Execucao de codigo (node, python3, sh, git)
// fica FORA de proposito: um token comprometido nao pode rodar codigo arbitrario nem
// consultar variaveis de ambiente do processo.
const COMANDOS = {
  ls: "ls", pwd: "pwd", df: "df", free: "free", uptime: "uptime",
  cat: "cat", head: "head", tail: "tail", grep: "grep", wc: "wc",
  hostname: "hostname", uname: "uname", id: "id", whoami: "whoami",
  nproc: "nproc", date: "date", lsb_release: "lsb_release", tree: "tree",
};

// Nenhum argumento pode apontar para segredo, credencial ou area de processo.
const ARG_PROIBIDO = /(\.env|environ|process\.|\.ssh|id_rsa|id_ed25519|id_ecdsa|id_dsa|\.keystore|\.jks|\.pem|\.crt|\.key\b|\.p12|\.pfx|\.keytab|\.npmrc|\.netrc|\.pgpass|\.my\.cnf|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.terraform|tfstate|service[-_]?account|auth\.json|wp-config|gcloud|\/proc|\/etc\/|\/root|passwd|shadow|credential|secret|token|api[_-]?key|\.git\/|\.temp\/)/i;
const PROIBIDO = /[;&|`$><\n\r\\'"*?~]/;

// Flags que quebram o "somente leitura": recursão sem teto (grep -R . lê
// inclusive arquivo de segredo do diretório, furando o ARG_PROIBIDO),
// seguir arquivo (tail -f prende até o timeout), ler padrão de arquivo,
// gravar saída (tree -o) e MUTAR o sistema (date -s / hostname <nome>).
const FLAGS_PROIBIDAS = {
  grep: { curtas: "rRdf", longas: ["--recursive", "--directories", "--file"] },
  ls: { curtas: "R", longas: ["--recursive"] },
  tail: { curtas: "fF", longas: ["--follow", "--retry"] },
  date: { curtas: "sf", longas: ["--set", "--file"] },
  hostname: { curtas: "F", longas: ["--file"] },
  tree: { curtas: "o", longas: ["--output"] },
};

function flagProibida(bin, arg) {
  const regra = FLAGS_PROIBIDAS[bin];
  if (!regra || !arg.startsWith("-") || arg === "-") return false;
  if (arg.startsWith("--")) return regra.longas.some((f) => arg === f || arg.startsWith(f + "="));
  // flags curtas agrupadas: -rn, -laR, -f etc. (valor colado tipo -n5 ok)
  return [...arg.slice(1)].some((c) => regra.curtas.includes(c));
}

export function sanitizar(texto) {
  return String(texto ?? "")
    .replace(/sk-[A-Za-z0-9_\-]{8,}/g, "[removido]")
    .replace(/gsk_[A-Za-z0-9_\-]{8,}/g, "[removido]")
    .replace(/nvapi-[A-Za-z0-9_\-]{8,}/g, "[removido]")
    .replace(/AIza[A-Za-z0-9_\-]{8,}/g, "[removido]")
    .replace(/eyJ[A-Za-z0-9_\-.]{20,}/g, "[removido]")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [removido]");
}

// ---- observabilidade: mesmo ID de execução do frontend/edge (x-execucao-id)
export function execucaoIdValido(v) {
  return typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v);
}
export function resolverExecucaoId(headers = {}) {
  const bruto = headers["x-execucao-id"] ?? headers["x-request-id"] ?? "";
  if (execucaoIdValido(String(bruto).trim())) return String(bruto).trim();
  return "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}
/** Log estruturado de uma linha, sem conteúdo/segredo (só metadados). */
export function montarLogAgente({ evento, execucaoId, metodo, rota, status, duracaoMs }) {
  return {
    ts: new Date().toISOString(), nivel: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
    servico: "skynet-agent", evento,
    ...(execucaoIdValido(execucaoId) ? { execucao_id: execucaoId } : {}),
    ...(metodo ? { metodo } : {}), ...(rota ? { rota: String(rota).slice(0, 80) } : {}),
    ...(Number.isFinite(status) ? { status } : {}),
    ...(Number.isFinite(duracaoMs) ? { duracaoMs: Math.max(0, Math.round(duracaoMs)) } : {}),
  };
}

export function validarComando(linha) {
  if (typeof linha !== "string" || !linha.trim()) return { ok: false, erro: "comando vazio" };
  if (linha.length > 300) return { ok: false, erro: "comando longo demais" };
  if (PROIBIDO.test(linha)) return { ok: false, erro: "metacaractere nao permitido" };
  const partes = linha.trim().split(/\s+/);
  const bin = partes[0];
  if (!COMANDOS[bin]) return { ok: false, erro: "binario fora da whitelist: " + bin };
  const args = partes.slice(1);
  if (args.length > 8) return { ok: false, erro: "argumentos demais (max. 8)" };
  if (args.some((arg) => ARG_PROIBIDO.test(arg))) {
    return { ok: false, erro: "argumento aponta para arquivo sensivel: " + bin };
  }
  // "-" sozinho = stdin: cat/head/tail/grep ficariam presos até o timeout.
  if (args.includes("-")) return { ok: false, erro: "stdin nao permitido" };
  const proibida = args.find((arg) => flagProibida(bin, arg));
  if (proibida) return { ok: false, erro: "flag nao permitida no terminal de diagnostico: " + proibida };
  // hostname <nome> TROCA o hostname (mutação); só flags de leitura.
  if (bin === "hostname" && args.some((arg) => !arg.startsWith("-"))) {
    return { ok: false, erro: "hostname somente leitura (sem nome novo)" };
  }
  // tree é recursivo por natureza: teto de profundidade sempre.
  if (bin === "tree" && !args.some((arg) => arg === "-L" || arg.startsWith("-L") || arg.startsWith("--level"))) {
    args.unshift("-L", "3");
  }
  return { ok: true, bin, args };
}

// ---------- ferramentas de rede ----------
function ipv4NaoPublico(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

function ipNaoPublico(ip) {
  const tipo = isIP(ip);
  if (tipo === 4) return ipv4NaoPublico(ip);
  if (tipo !== 6) return false;
  const h = ip.toLowerCase();
  // Bloqueia endereços IPv6 especiais, mapeados em IPv4, locais e documentação.
  if (h.startsWith("::ffff:") || h === "::" || h === "::1" || h.startsWith("fc") || h.startsWith("fd") ||
      /^fe[89ab]/.test(h) || h.startsWith("ff") || h.startsWith("2001:db8:")) return true;
  // Só permite unicast global 2000::/3.
  return !/^[23][0-9a-f]{0,3}:/i.test(h);
}

function hostnameLocal(host) {
  const h = String(host ?? "").replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") ||
    h.endsWith(".internal") || h.endsWith(".test") || h === "metadata.google.internal";
}

export function urlPermitida(valor) {
  let u;
  try { u = new URL(String(valor ?? "").trim()); } catch { return { ok: false, erro: "url invalida" }; }
  if (u.protocol !== "https:") return { ok: false, erro: "somente https" };
  if (u.username || u.password) return { ok: false, erro: "credenciais na URL nao permitidas" };
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostnameLocal(host) || (isIP(host) && ipNaoPublico(host))) return { ok: false, erro: "host nao publico" };
  return { ok: true, url: u.toString() };
}

async function urlRedePermitida(valor) {
  const validada = urlPermitida(valor);
  if (!validada.ok) return validada;
  const host = new URL(validada.url).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return ipNaoPublico(host) ? { ok: false, erro: "IP nao publico bloqueado" } : validada;
  try {
    const enderecos = await lookup(host, { all: true, verbatim: true });
    if (!enderecos.length || enderecos.some((e) => ipNaoPublico(e.address))) {
      return { ok: false, erro: "host resolve para endereco nao publico" };
    }
    return validada;
  } catch {
    return { ok: false, erro: "nao foi possivel validar o host" };
  }
}

export function htmlParaTexto(html) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function limparUrl(href) {
  let h = String(href ?? "").trim();
  if (h.startsWith("//")) h = "https:" + h;
  const m = h.match(/[?&]uddg=([^&]+)/);
  if (m) { try { return decodeURIComponent(m[1]); } catch { return h; } }
  return h;
}

export function extrairResultados(html, limite = 6) {
  const texto = String(html ?? "");
  const itens = [];
  const reLink = /<a[^>]*class="[^"]*result(?:-link|__a)[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = reLink.exec(texto)) && itens.length < limite) {
    const url = limparUrl(m[1]);
    const titulo = htmlParaTexto(m[2]).slice(0, 160);
    if (url && titulo) itens.push({ titulo, url });
  }
  const reSnip = /<(?:td|a|div)[^>]*class="[^"]*result(?:-snippet|__snippet)[^"]*"[^>]*>([\s\S]*?)<\/(?:td|a|div)>/gi;
  let s; let i = 0;
  while ((s = reSnip.exec(texto)) && i < itens.length) {
    const t = htmlParaTexto(s[1]).slice(0, 300);
    if (t) { itens[i].trecho = t; i++; }
  }
  return itens;
}

export function extrairRSS(xml, fonte, limite = 5) {
  const out = [];
  for (const bruto of String(xml ?? "").split(/<item>/i).slice(1)) {
    if (out.length >= limite) break;
    const corpo = bruto.split(/<\/item>/i)[0];
    const semCdata = (t) => String(t ?? "").replace(/<!\[CDATA\[|\]\]>/g, "");
    const titulo = htmlParaTexto(semCdata(corpo.match(/<title>([\s\S]*?)<\/title>/i)?.[1])).slice(0, 180);
    const url = semCdata(corpo.match(/<link>([\s\S]*?)<\/link>/i)?.[1]).trim();
    const trecho = htmlParaTexto(semCdata(corpo.match(/<description>([\s\S]*?)<\/description>/i)?.[1])).slice(0, 260);
    const data = semCdata(corpo.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1]).trim();
    if (titulo && /^https?:\/\//i.test(url)) {
      out.push({ titulo, url, trecho, fonte, ...(data ? { quando: data } : {}) });
    }
  }
  return out;
}

async function buscarRSS(url, fonte, limite, sinal) {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA, accept: "application/rss+xml, application/xml, text/xml" },
      signal: sinalComTimeout(sinal, 12000),
    });
    if (!res.ok) return [];
    const { texto } = await lerTextoLimitado(res, 512 * 1024);
    return extrairRSS(texto, fonte, limite);
  } catch { return []; }
}

async function buscarWikipedia(consulta, sinal) {
  try {
    const res = await fetch(`https://pt.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(consulta)}&format=json&utf8=1&srlimit=3`, {
      headers: { "user-agent": UA }, signal: sinalComTimeout(sinal, 10000),
    });
    const d = JSON.parse((await lerTextoLimitado(res, 256 * 1024)).texto || "{}");
    return (d?.query?.search ?? []).map((r) => ({
      titulo: r.title,
      url: "https://pt.wikipedia.org/wiki/" + encodeURIComponent(String(r.title).replace(/ /g, "_")),
      trecho: htmlParaTexto(r.snippet).slice(0, 260),
      fonte: "wikipedia",
    }));
  } catch { lancarSeCancelado(sinal); return []; }
}

async function buscarDuckDuckGo(consulta, sinal) {
  for (const alvo of ["https://html.duckduckgo.com/html/", "https://lite.duckduckgo.com/lite/"]) {
    try {
      const res = await fetch(alvo, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA },
        body: new URLSearchParams({ q: consulta }).toString(),
        signal: sinalComTimeout(sinal, 12000),
      });
      const achados = extrairResultados((await lerTextoLimitado(res, 512 * 1024)).texto, 4).map((r) => ({ ...r, fonte: "duckduckgo" }));
      if (achados.length) return achados;
    } catch { lancarSeCancelado(sinal); /* tenta o proximo */ }
  }
  return [];
}

// Feeds de notícia com URL REAL do publicador e data de publicação.
// O RSS de busca do Google News foi removido: ele devolve link opaco
// (news.google.com/rss/articles/CBMi...) que nao abre a materia e nao traz data util.
const FEEDS_NOTICIAS = [
  { url: "https://agenciabrasil.ebc.com.br/rss/politica/feed.xml", fonte: "Agencia Brasil (EBC)", oficial: true },
  { url: "https://agenciabrasil.ebc.com.br/rss/geral/feed.xml", fonte: "Agencia Brasil (EBC)", oficial: true },
  { url: "https://g1.globo.com/rss/g1/politica/", fonte: "G1 Politica", oficial: false },
  { url: "https://www.poder360.com.br/feed/", fonte: "Poder360", oficial: false },
  { url: "https://feeds.folha.uol.com.br/poder/rss091.xml", fonte: "Folha Poder", oficial: false },
];

const PARADAS = new Set(["para","com","sobre","hoje","agora","quais","qual","noticia","noticias","notícia","notícias","governo","ultimas","últimas","mais","recente","recentes","favor","diga","mostre","lista","sobre"]);

export function termosDaConsulta(q) {
  return String(q || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 4 && !PARADAS.has(t))
    .slice(0, 8);
}

// RFC 822 ("Thu, 12 Nov 2026 20:48:00 -0300") ou ISO -> Date
export function dataDePublicacao(bruta) {
  const t = String(bruta ?? "").trim();
  if (!t) return null;
  const d = new Date(t.replace(/\s+[A-Z]{2,4}$/, ""));
  if (Number.isNaN(d.getTime())) {
    const d2 = new Date(t);
    return Number.isNaN(d2.getTime()) ? null : d2;
  }
  return d;
}

async function buscarNoticias(consulta, limite = 10, sinal) {
  const blocos = await Promise.all(FEEDS_NOTICIAS.map((f) => buscarRSS(f.url, f.fonte, 6, sinal)));
  const termos = termosDaConsulta(consulta);
  const todas = [];
  blocos.forEach((lista, i) => {
    for (const r of lista || []) {
      const data = dataDePublicacao(r.quando);
      todas.push({
        titulo: r.titulo,
        url: r.url,
        trecho: r.trecho,
        fonte: r.fonte,
        oficial: FEEDS_NOTICIAS[i].oficial,
        publicado_em: data ? data.toISOString() : null,
        quando: data ? data.toISOString() : r.quando || "",
        _ts: data ? data.getTime() : 0,
      });
    }
  });
  if (!todas.length) return [];
  // relevância: casa termos do pedido no título/trecho; sem casar nada, mantém as mais recentes
  const pontuada = todas.map((r) => {
    const alvo = `${r.titulo} ${r.trecho}`.toLowerCase();
    const acertos = termos.filter((t) => alvo.includes(t)).length;
    return { ...r, _acertos: acertos };
  });
  const relevantes = pontuada.filter((r) => r._acertos > 0);
  const base = relevantes.length >= 3 ? relevantes : pontuada;
  base.sort((a, b) => (b._acertos - a._acertos) || (b._ts - a._ts));
  return base.slice(0, limite).map(({ _ts, _acertos, ...r }) => r);
}

const PEDE_NOTICIA = /\b(not[ií]cia|not[ií]cias|manchete|manchetes|jornal|governo|planalto|congresso|stf|pol[ií]tica|economia|infla[cç][aã]o|d[oó]lar|hoje|agora|atuais|recentes)\b/i;

async function pesquisarWeb(consulta, sinal) {
  const q = String(consulta ?? "").trim().slice(0, 300);
  if (!q) return { ok: false, erro: "consulta vazia" };
  const enc = encodeURIComponent(q);
  const querNoticia = PEDE_NOTICIA.test(q);
  lancarSeCancelado(sinal);
  const [noticias, web, wiki] = await Promise.all([
    buscarNoticias(q, querNoticia ? 10 : 4, sinal),
    buscarRSS(`https://www.bing.com/search?q=${enc}&format=rss&setlang=pt-BR`, "web", 5, sinal),
    buscarWikipedia(q, sinal),
  ]);
  lancarSeCancelado(sinal); // sem reserva DuckDuckGo após cancelar
  let resultados = [...noticias, ...web, ...wiki];
  if (!resultados.length) resultados = await buscarDuckDuckGo(q, sinal);
  const vistos = new Set();
  const unicos = [];
  for (const r of resultados) {
    if (vistos.has(r.url) || unicos.length >= 8) continue;
    vistos.add(r.url); unicos.push(r);
  }
  if (!unicos.length) return { ok: false, erro: "nenhuma fonte respondeu agora" };
  return {
    ok: true,
    consulta: q,
    quando: new Date().toISOString(),
    coletado_em: new Date().toISOString(),
    fontes: ["agencia-brasil", "g1", "poder360", "folha", "bing", "wikipedia"],
    noticias_com_data: unicos.filter((r) => r.publicado_em).length,
    resultados: unicos,
  };
}

const SUPA_FN = "https://rkgwhhtenfozdwzpvxjj.supabase.co/functions/v1";

export async function gerarImagem(prompt, aspect, sinal) {
  const p = String(prompt ?? "").trim().slice(0, 1200);
  if (!p) return { ok: false, erro: "prompt vazio" };
  try {
    const r = await fetch(`${SUPA_FN}/imagem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: p, aspect_ratio: aspect || "1:1" }),
      signal: sinalComTimeout(sinal, 90000),
    });
    const d = JSON.parse((await lerTextoLimitado(r, 8 * 1024 * 1024)).texto || "{}");
    if (!d?.ok) return { ok: false, erro: String(d?.error ?? d?.detalhe ?? "falha na geracao").slice(0, 200) };
    // A edge /imagem não devolve mais imagem_base64 (duplicava o payload):
    // usa tamanho_base64 quando vem e, no caminho Pollinations (sem o campo),
    // mede a parte base64 do próprio data_url.
    const dataUrl = typeof d.data_url === "string" ? d.data_url : "";
    const tamanho = Number.isFinite(d.tamanho_base64)
      ? d.tamanho_base64
      : (dataUrl.includes(",") ? dataUrl.length - dataUrl.indexOf(",") - 1 : 0);
    return { ok: true, modelo: d.modelo, formato: d.formato, seed: d.seed, data_url: dataUrl, tamanho_base64: tamanho };
  } catch (e) {
    lancarSeCancelado(sinal);
    return { ok: false, erro: sanitizar(e?.message ?? "falha ao gerar imagem") };
  }
}

async function abrirPagina(alvo, sinal) {
  const primeira = urlPermitida(alvo);
  if (!primeira.ok) return { ok: false, erro: primeira.erro };
  let destino = primeira.url;
  // Cada salto de redirecionamento é validado ANTES de fazer a próxima requisição.
  for (let salto = 0; salto <= 5; salto++) {
    lancarSeCancelado(sinal); // não segue redirect após cancelar
    const segura = await urlRedePermitida(destino);
    if (!segura.ok) return { ok: false, erro: segura.erro };
    try {
      const res = await fetch(segura.url, {
        headers: { "user-agent": UA },
        signal: sinalComTimeout(sinal, 15000),
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return { ok: false, erro: "redirecionamento sem destino" };
        if (salto === 5) return { ok: false, erro: "redirecionamentos demais" };
        let proximo;
        try { proximo = new URL(location, segura.url).toString(); }
        catch { return { ok: false, erro: "redirecionamento invalido" }; }
        const validacao = urlPermitida(proximo);
        if (!validacao.ok) return { ok: false, erro: "redirecionamento bloqueado" };
        destino = validacao.url;
        continue;
      }
      const tipo = res.headers.get("content-type") ?? "";
      if (!/text\/html|text\/plain|application\/json/i.test(tipo)) return { ok: false, erro: "conteudo nao textual: " + tipo };
      const { texto: bruto, truncado } = await lerTextoLimitado(res, 1024 * 1024);
      const texto = /json/i.test(tipo) ? bruto.slice(0, MAX_TEXTO) : htmlParaTexto(bruto).slice(0, MAX_TEXTO);
      const titulo = (bruto.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim().slice(0, 140);
      return { ok: true, url: segura.url, status: res.status, titulo, texto, ...(truncado ? { truncado: true } : {}) };
    } catch (e) {
      lancarSeCancelado(sinal);
      return { ok: false, erro: sanitizar(e?.message ?? "falha ao abrir") };
    }
  }
  return { ok: false, erro: "redirecionamentos demais" };
}

function memoriaIndisponivel() {
  return { ok: false, erro: "memoria de longo prazo nao configurada neste servidor (defina as variaveis do Supabase no Render)" };
}

async function executar(linha, sinal) {
  const v = validarComando(linha);
  if (!v.ok) return { ok: false, erro: v.erro };
  try {
    const { stdout, stderr } = await run(v.bin, v.args, {
      timeout: 8000, killSignal: "SIGKILL", maxBuffer: 200 * 1024, cwd: process.cwd(),
      // Ambiente mínimo: o filho não herda AGENT_TOKEN/chaves do processo.
      env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", TZ: "America/Sao_Paulo" },
      ...(sinal ? { signal: sinal } : {}),
    });
    return { ok: true, saida: sanitizar(stdout).slice(0, 8000), erro_saida: sanitizar(stderr).slice(0, 2000) };
  } catch (e) {
    lancarSeCancelado(sinal);
    return { ok: false, erro: sanitizar(e?.message ?? "falha ao executar") };
  }
}


// ---------- ferramentas de dia a dia ----------
/**
 * Extrai a expressão aritmética de uma frase ("17*19 e responda só o
 * resultado." -> "17*19"). O modelo/roteador às vezes manda a frase inteira
 * como `expressao`; sem extrair, o parser recusava tudo. Regras: precisa de
 * operador binário entre números (ou a entrada inteira ser a expressão),
 * aceita ×/÷/x entre números, vírgula decimal e "vezes"/"dividido por".
 * Documento/telefone/data sem operador não vira conta.
 */
export function extrairExpressao(texto) {
  const bruto = String(texto ?? "").slice(0, 400);
  const normalizado = bruto
    .replace(/(\d)\s*[x×]\s*(?=[\d(])/gi, "$1*")
    .replace(/÷/g, "/")
    .replace(/(\d)\s+vezes\s+(?=[\d(])/gi, "$1*")
    .replace(/(\d)\s+dividido\s+por\s+(?=[\d(])/gi, "$1/")
    .replace(/(\d),(\d)/g, "$1.$2");
  const candidatos = normalizado.match(/\(?-?\d[\d.\s+\-*/%^()]*/g) ?? [];
  let melhor = "";
  for (const c of candidatos) {
    const limpo = c.replace(/\s+/g, "").replace(/[+\-*/%^.(]+$/, "");
    if (!limpo || limpo.length > 200) continue;
    // documento/data/telefone têm cara de conta mas não são: CPF/CNPJ
    // (número com 2+ pontos), data dd/mm/aaaa e (DD) NNNNN-NNNN.
    if (/\d+\.\d+\.\d+/.test(limpo)) continue;
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(limpo)) continue;
    if (/^\(\d{2}\)\d{4,5}-\d{4}$/.test(limpo)) continue;
    const abre = (limpo.match(/\(/g) ?? []).length;
    const fecha = (limpo.match(/\)/g) ?? []).length;
    if (abre !== fecha) continue;
    const temOperador = /\d\s*[+\-*/%^]\s*-?[\d(]/.test(limpo) || /\)\s*[+\-*/%^]/.test(limpo);
    const ehTudo = limpo === normalizado.replace(/\s+/g, "").replace(/[?.!]+$/, "");
    if ((temOperador || ehTudo) && limpo.length > melhor.length) melhor = limpo;
  }
  return melhor;
}

export function calcular(expr) {
  const s = extrairExpressao(expr);
  if (!s) return { ok: false, erro: String(expr ?? "").trim() ? "expressao invalida" : "expressao vazia" };
  let i = 0;
  const peek = () => s[i];
  function numero() {
    const j = i;
    while (i < s.length && /[0-9.]/.test(s[i])) i++;
    if (j === i) throw new Error("numero esperado");
    return parseFloat(s.slice(j, i));
  }
  function fator() {
    if (peek() === "(") { i++; const v = raiz(); if (peek() !== ")") throw new Error("falta )"); i++; return v; }
    if (peek() === "-") { i++; return -fator(); }
    if (peek() === "+") { i++; return fator(); }
    let b = numero();
    if (peek() === "^") { i++; b = Math.pow(b, fator()); }
    else if (peek() === "%") { i++; b = b % fator(); }
    return b;
  }
  function termo() {
    let v = fator();
    while (peek() === "*" || peek() === "/") { const op = s[i++]; const r = fator(); v = op === "*" ? v * r : v / r; }
    return v;
  }
  function raiz() {
    let v = termo();
    while (peek() === "+" || peek() === "-") { const op = s[i++]; const r = termo(); v = op === "+" ? v + r : v - r; }
    return v;
  }
  try {
    const v = raiz();
    if (i !== s.length || !Number.isFinite(v)) return { ok: false, erro: "expressao invalida" };
    return { ok: true, expressao: s, resultado: v };
  } catch { return { ok: false, erro: "expressao invalida" }; }
}

async function converterMoeda(de, para, valor, sinal) {
  const base = String(de || "USD").toUpperCase(), alvo = String(para || "BRL").toUpperCase();
  const qtd = Number(valor ?? 1) || 1;
  if (!/^[A-Z]{3}$/.test(base) || !/^[A-Z]{3}$/.test(alvo)) return { ok: false, erro: "use codigos de 3 letras (USD, BRL, EUR)" };
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/" + base, { signal: sinalComTimeout(sinal, 8000) });
    const d = JSON.parse((await lerTextoLimitado(r, 128 * 1024)).texto || "{}");
    const taxa = d?.rates?.[alvo];
    if (!taxa) return { ok: false, erro: "moeda nao encontrada" };
    return { ok: true, de: base, para: alvo, valor: qtd, taxa, resultado: +(qtd * taxa).toFixed(4), atualizado: d.time_last_update_utc };
  } catch { lancarSeCancelado(sinal); return { ok: false, erro: "falha ao consultar a cotacao" }; }
}

async function clima(cidade, sinal) {
  const c = String(cidade || "").trim();
  if (!c) return { ok: false, erro: "informe a cidade" };
  try {
    const r = await fetch("https://wttr.in/" + encodeURIComponent(c) + "?format=j1", { signal: sinalComTimeout(sinal, 9000), headers: { "user-agent": "curl/8.0" } });
    const d = JSON.parse((await lerTextoLimitado(r, 256 * 1024)).texto || "{}");
    const cur = d?.current_condition?.[0];
    if (!cur) return { ok: false, erro: "sem dados de clima" };
    return { ok: true, cidade: c, temperatura_c: cur.temp_C, sensacao_c: cur.FeelsLikeC, umidade: cur.humidity, vento_kmh: cur.windspeedKmph, descricao: cur.weatherDesc?.[0]?.value };
  } catch { lancarSeCancelado(sinal); return { ok: false, erro: "falha ao consultar o clima" }; }
}

export function agora() {
  const d = new Date();
  return { ok: true, iso_utc: d.toISOString(), sao_paulo: d.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "full", timeStyle: "short" }), timestamp: d.getTime() };
}

// ---------- inteligencia: o agente pensa usando o backend de IA ----------
async function perguntar(pergunta, email, execucaoId, sinal) {
  const p = String(pergunta || "").trim();
  if (!p) return { ok: false, erro: "informe a pergunta" };
  if (!SUPA_URL) return { ok: false, erro: "backend de IA nao configurado" };
  try {
    const r = await fetch(SUPA_URL + "/functions/v1/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json", apikey: SUPA_KEY,
        ...(execucaoIdValido(execucaoId) ? { "x-execucao-id": execucaoId } : {}),
      },
      body: JSON.stringify({ content: p, email, ...(execucaoIdValido(execucaoId) ? { execucaoId } : {}) }),
      signal: sinalComTimeout(sinal, 60000),
    });
    const txt = (await lerTextoLimitado(r, 512 * 1024)).texto;
    const deltas = [...txt.matchAll(/"delta":"((?:[^"\\]|\\.)*)"/g)].map((m) => { try { return JSON.parse('"' + m[1] + '"'); } catch { return ""; } });
    const resposta = deltas.join("");
    lancarSeCancelado(sinal); // resposta tardia do chat não é entregue
    return resposta ? { ok: true, pergunta: p, resposta } : { ok: false, erro: "sem resposta da IA" };
  } catch { lancarSeCancelado(sinal); return { ok: false, erro: "falha ao consultar a IA" }; }
}


// ---------- Tool Engine: registry com contrato (server/engine/) ----------
// As 11 ferramentas da vitrine + computer entram no mesmo contrato (schema,
// permissão, timeout, cota por usuário, aprovação p/ sensível, trilha).
// As rotas legadas continuam devolvendo o formato antigo (desembrulhado);
// o formato estruturado fica em /engine/* e no registro de execução.
const str = (maxLength, extra = {}) => ({ type: "string", minLength: 1, maxLength, ...extra });
export const toolRegistry = criarToolRegistry();
const DEFINICOES = [
  { id: "web_pesquisar", nome: "Pesquisar na web", permissao: "READ", timeoutMs: 30000, conteudoExterno: true,
    descricao: "Pesquisa agora: notícias RSS (Agência Brasil, G1, Poder360, Folha), Bing RSS e Wikipédia, com DuckDuckGo de reserva; devolve título, link, trecho e data quando há",
    inputSchema: { type: "object", properties: { consulta: str(300), q: str(300) }, anyOf: [{ required: ["consulta"] }, { required: ["q"] }], anyOfMensagem: "consulta vazia", additionalProperties: false },
    limite: { max: 60, janelaMs: 60000 }, handler: (a, ctx) => pesquisarWeb(a.consulta ?? a.q, ctx?.signal) },
  { id: "abrir", nome: "Abrir página", permissao: "READ", timeoutMs: 60000, conteudoExterno: true,
    descricao: "Abre uma página https pública (anti-SSRF: bloqueia localhost/IP privado e redirect para host privado) e devolve título e texto principal",
    inputSchema: { type: "object", properties: { url: str(2000) }, required: ["url"], additionalProperties: false },
    limite: { max: 60, janelaMs: 60000 }, handler: (a, ctx) => abrirPagina(a.url, ctx?.signal) },
  { id: "imagem", nome: "Gerar imagem", permissao: "WRITE", timeoutMs: 95000,
    descricao: "Gera imagem pela edge /imagem (NVIDIA flux, Pollinations de reserva) e devolve data_url + tamanho_base64",
    inputSchema: { type: "object", properties: { prompt: str(1200), p: str(1200), aspect_ratio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"] } }, anyOf: [{ required: ["prompt"] }, { required: ["p"] }], anyOfMensagem: "prompt vazio", additionalProperties: false },
    limite: { max: 20, janelaMs: 60000 }, handler: (a, ctx) => gerarImagem(a.prompt ?? a.p, a.aspect_ratio, ctx?.signal) },
  { id: "terminal", nome: "Terminal (diagnóstico)", permissao: "ADMIN", timeoutMs: 10000, sensivel: true,
    descricao: "Diagnóstico somente-leitura do servidor: binário de whitelist fixa (ls, cat, head, tail, grep, wc, df, free, uptime, hostname, uname, id, whoami, nproc, date, pwd, tree, lsb_release); sem shell, sem node/python/git e sem ler segredos",
    inputSchema: { type: "object", properties: { cmd: str(300) }, required: ["cmd"], additionalProperties: false },
    limite: { max: 30, janelaMs: 60000 }, handler: (a, ctx) => executar(a.cmd, ctx?.signal) },
  { id: "memoria_salvar", nome: "Salvar memória", permissao: "WRITE", timeoutMs: 15000,
    descricao: "Grava um fato na tabela agent_memory do Supabase (exige SUPABASE_URL/chave no servidor; sem isso responde indisponível)",
    inputSchema: { type: "object", properties: { texto: str(4000), email: { type: "string", maxLength: 200 } }, required: ["texto"], additionalProperties: false },
    limite: { max: 60, janelaMs: 60000 }, handler: (a, ctx) => memoriaSalvar(a.email, a.texto, ctx?.signal) },
  { id: "memoria_buscar", nome: "Buscar memória", permissao: "READ", timeoutMs: 15000,
    descricao: "Busca fatos na tabela agent_memory do Supabase por trecho de texto (exige SUPABASE_URL/chave no servidor)",
    inputSchema: { type: "object", properties: { consulta: { type: "string", maxLength: 120 }, email: { type: "string", maxLength: 200 } }, additionalProperties: false },
    limite: { max: 60, janelaMs: 60000 }, handler: (a, ctx) => memoriaBuscar(a.email, a.consulta, ctx?.signal) },
  { id: "calcular", nome: "Calcular", permissao: "READ", timeoutMs: 5000,
    descricao: "Calculadora própria com parser seguro (+ - * / ( ) % ^), sem eval",
    inputSchema: { type: "object", properties: { expressao: str(200), expr: str(200), q: str(200) }, anyOf: [{ required: ["expressao"] }, { required: ["expr"] }, { required: ["q"] }], anyOfMensagem: "expressao vazia", additionalProperties: false },
    limite: { max: 120, janelaMs: 60000 }, handler: (a) => calcular(a.expressao ?? a.expr ?? a.q) },
  { id: "moeda", nome: "Cotação de moeda", permissao: "READ", timeoutMs: 10000, conteudoExterno: true,
    descricao: "Cotação de moedas via open.er-api.com (ex.: de USD para BRL)",
    inputSchema: { type: "object", properties: { de: { type: "string", pattern: "^[A-Za-z]{3}$" }, para: { type: "string", pattern: "^[A-Za-z]{3}$" }, valor: { type: "number", minimum: 0 } }, additionalProperties: false },
    limite: { max: 60, janelaMs: 60000 }, handler: (a, ctx) => converterMoeda(a.de, a.para, a.valor, ctx?.signal) },
  { id: "clima", nome: "Clima", permissao: "READ", timeoutMs: 12000, conteudoExterno: true,
    descricao: "Clima atual de uma cidade via wttr.in (temperatura, sensação, umidade, vento)",
    inputSchema: { type: "object", properties: { cidade: str(120), q: str(120) }, anyOf: [{ required: ["cidade"] }, { required: ["q"] }], anyOfMensagem: "cidade vazia", additionalProperties: false },
    limite: { max: 60, janelaMs: 60000 }, handler: (a, ctx) => clima(a.cidade ?? a.q, ctx?.signal) },
  { id: "hora", nome: "Hora atual", permissao: "READ", timeoutMs: 5000,
    descricao: "Data e hora atuais do servidor (America/Sao_Paulo e UTC); sem entrada",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    limite: { max: 120, janelaMs: 60000 }, handler: () => agora() },
  { id: "perguntar", nome: "Perguntar à IA", permissao: "WRITE", timeoutMs: 65000,
    descricao: "Pergunta em linguagem natural ao cérebro de IA do SKYNET (edge /chat do Supabase) e devolve a resposta em texto",
    inputSchema: { type: "object", properties: { pergunta: str(4000), q: str(4000), prompt: str(4000), email: { type: "string", maxLength: 200 } }, anyOf: [{ required: ["pergunta"] }, { required: ["q"] }, { required: ["prompt"] }], anyOfMensagem: "pergunta vazia", additionalProperties: false },
    limite: { max: 30, janelaMs: 60000 }, handler: (a, ctx) => perguntar(a.pergunta ?? a.q ?? a.prompt, a.email, ctx?.execucaoId, ctx?.signal) },
  { id: "computer", nome: "Computer (navegador)", permissao: "ADMIN", timeoutMs: 60000, sensivel: true, conteudoExterno: true,
    descricao: "SKYNET Computer (Playwright anti-SSRF): ações de /compute/<acao> — iniciar, navegar, clique, digitar, tecla, rolar, estado, tela, abas, inspecionar, logs, encerrar etc. Ação sensível: exige aprovação",
    inputSchema: { type: "object", properties: { acao: { type: "string", enum: ACOES_COMPUTADOR } }, required: ["acao"] },
    limite: { max: 60, janelaMs: 60000 }, handler: (a, ctx) => executarAcao(a.acao, a, ctx?.signal) },
];
// A edge `agent` injeta `email` (identidade autenticada) em todo payload:
// o campo é aceito em todas as ferramentas, mesmo nas que o ignoram.
for (const def of DEFINICOES) {
  def.inputSchema.properties ??= {};
  def.inputSchema.properties.email ??= { type: "string", maxLength: 200 };
  toolRegistry.registrar(def);
}
export const taskEngine = criarTaskEngine({ registry: toolRegistry });
export { AGENTES };

// Catálogo público (/tools e MCP tools/list): lista as 11 ferramentas.
// Todas as rotas de execução exigem Authorization: Bearer $AGENT_TOKEN
// (401 sem token, fail-closed) — "protegida" marca isso na vitrine.
export const FERRAMENTAS = [
  { nome: "web_pesquisar", desc: "Pesquisa agora: notícias RSS (Agência Brasil, G1, Poder360, Folha), Bing RSS e Wikipédia, com DuckDuckGo de reserva; devolve título, link, trecho e data quando há", entrada: "consulta", endpoint: "POST /tools/web_pesquisar", protegida: true },
  { nome: "abrir", desc: "Abre uma página https pública (anti-SSRF: bloqueia localhost/IP privado e redirect para host privado) e devolve título e texto principal", entrada: "url", endpoint: "POST /tools/abrir", protegida: true },
  { nome: "imagem", desc: "Gera imagem pela edge /imagem (NVIDIA flux, Pollinations de reserva) e devolve data_url + tamanho_base64", entrada: "prompt", endpoint: "POST /tools/imagem", protegida: true },
  { nome: "terminal", desc: "Diagnóstico somente-leitura do servidor: binário de whitelist fixa (ls, cat, head, tail, grep, wc, df, free, uptime, hostname, uname, id, whoami, nproc, date, pwd, tree, lsb_release); sem shell, sem node/python/git e sem ler segredos", entrada: "cmd", endpoint: "POST /tools/terminal", protegida: true },
  { nome: "memoria_salvar", desc: "Grava um fato na tabela agent_memory do Supabase (exige SUPABASE_URL/chave no servidor; sem isso responde indisponível)", entrada: "texto", endpoint: "POST /tools/memoria_salvar", protegida: true },
  { nome: "memoria_buscar", desc: "Busca fatos na tabela agent_memory do Supabase por trecho de texto (exige SUPABASE_URL/chave no servidor)", entrada: "consulta", endpoint: "POST /tools/memoria_buscar", protegida: true },
  { nome: "calcular", desc: "Calculadora própria com parser seguro (+ - * / ( ) % ^), sem eval", entrada: "expressao", endpoint: "POST /tools/calcular", protegida: true },
  { nome: "moeda", desc: "Cotação de moedas via open.er-api.com (ex.: de USD para BRL)", entrada: "de", endpoint: "POST /tools/moeda", protegida: true },
  { nome: "clima", desc: "Clima atual de uma cidade via wttr.in (temperatura, sensação, umidade, vento)", entrada: "cidade", endpoint: "POST /tools/clima", protegida: true },
  { nome: "hora", desc: "Data e hora atuais do servidor (America/Sao_Paulo e UTC); sem entrada", entrada: null, endpoint: "GET /tools/hora", protegida: true },
  { nome: "perguntar", desc: "Pergunta em linguagem natural ao cérebro de IA do SKYNET (edge /chat do Supabase) e devolve a resposta em texto", entrada: "pergunta", endpoint: "POST /tools/perguntar", protegida: true },
];

for (const f of FERRAMENTAS) {
  const registrada = toolRegistry.obter(f.nome);
  if (registrada) Object.assign(f, {
    id: registrada.id, permissao: registrada.permissao, timeoutMs: registrada.timeoutMs,
    sensivel: registrada.sensivel, conteudoExterno: registrada.conteudoExterno,
    inputSchema: registrada.inputSchema,
  });
}

const json = (res, code, body) => {
  if (res.writableEnded || res.destroyed) return; // cliente já foi embora
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, x-execucao-id, x-request-id",
    "access-control-expose-headers": "x-execucao-id",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(body));
};

const MAX_CORPO = 64 * 1024;
async function lerCorpo(req) {
  const partes = [];
  let bytes = 0;
  const inicio = Date.now();
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    bytes += buf.byteLength;
    // Teto em BYTES (não caracteres) e prazo total: corpo pingando devagar
    // não segura a conexão além do requestTimeout do servidor.
    if (bytes > MAX_CORPO || Date.now() - inicio > 15000) return null;
    partes.push(buf);
  }
  const corpo = Buffer.concat(partes).toString("utf8");
  try {
    const dados = JSON.parse(corpo || "{}");
    return dados && typeof dados === "object" && !Array.isArray(dados) ? dados : null;
  } catch { return null; }
}

/**
 * Executa uma ferramenta pelo nome (rotas legadas e MCP), passando pelo
 * Tool Registry (schema/permissão/cota/trilha) e desembrulhando para o
 * formato antigo { ok, ... } / { ok:false, erro }.
 * ctx padrão = chamador com AGENT_TOKEN (serviço interno; a aprovação do
 * usuário e o tier são checados antes, na edge agent/permissoes).
 */
// Manutenção (Render direto): lê o estado real no Supabase (cache 15s,
// fail-open se não medir). Admin/dev repassado pela edge passa; chamada
// direta só com token do agente pausa junto (sistema). /health não passa
// por aqui e segue respondendo.
let manutCache = { em: 0, modo: null };
export async function modoManutencaoRender(agora = Date.now()) {
  if (agora - manutCache.em < 15_000) return manutCache.modo;
  let modo = null;
  try {
    if (SUPA_URL && SUPA_KEY) {
      const r = await fetch(SUPA_URL.replace(/\/+$/, "") + "/rest/v1/manutencao_estado?id=eq.1&select=modo,expira_em", {
        headers: { apikey: SUPA_KEY, authorization: "Bearer " + SUPA_KEY },
        signal: AbortSignal.timeout(2500),
      });
      if (r.ok) {
        const linhas = JSON.parse((await lerTextoLimitado(r, 16 * 1024)).texto || "[]");
        const linha = Array.isArray(linhas) ? linhas[0] : null;
        if (linha && !(linha.expira_em && new Date(linha.expira_em).getTime() <= agora)) modo = linha.modo ?? null;
        else if (linha) modo = "normal";
      }
    }
  } catch { modo = null; }
  manutCache = { em: agora, modo };
  return modo;
}
export async function executarFerramenta(nome, args = {}, ctx = {}) {
  const tierCtx = String(ctx?.plano?.tier ?? "").toLowerCase();
  if (!["admin", "dev", "owner", "dono"].includes(tierCtx)) {
    const modo = await modoManutencaoRender();
    if (modo === "manutencao" || modo === "somente_leitura") {
      return { ok: false, erro: "SKYNETchat em manutenção: ferramentas pausadas.", codigo: modo, status: 503 };
    }
  }
  const recurso = recursoDaFerramenta(nome);
  if (recurso && ctx?.plano && !ctx.plano.pode) return negacaoAvancado(recurso, ctx.plano.tier);
  const r = await toolRegistry.executar(nome, args ?? {}, {
    userId: "agent-token", permissao: "ADMIN", aprovado: true, ...ctx,
  });
  if (r.status === "completed") {
    const resultado = r.resultado && typeof r.resultado === "object" ? r.resultado : { ok: true, resultado: r.resultado };
    return r.conteudoExterno
      ? { ...resultado, conteudo_externo_nao_confiavel: true, ...(r.injecao?.suspeito ? { aviso_injecao: true } : {}) }
      : resultado;
  }
  if (r.resultado && typeof r.resultado === "object") return r.resultado; // {ok:false,erro} do handler
  return { ok: false, erro: r.erro?.mensagem ?? "falha na ferramenta", codigo: r.erro?.codigo ?? r.status };
}

function contextoDaRequisicao(req, res) {
  // Um controlador por requisição: cliente desconectar (res close antes de
  // terminar / req aborted) aborta a ferramenta em voo, não só a resposta.
  if (req && !req._ctrlCancelamento) {
    const ctl = new AbortController();
    req._ctrlCancelamento = ctl;
    const aoFechar = () => { if (!res?.writableEnded) ctl.abort(new Error("execução cancelada")); };
    if (typeof res?.on === "function") res.on("close", aoFechar);
    if (typeof req.on === "function") req.on("aborted", aoFechar);
  }
  return {
    userId: String(req?.headers?.["x-skynet-user"] ?? "agent-token").slice(0, 120),
    permissao: "ADMIN",
    aprovado: true,
    execucaoId: req?.execucaoId,
    plano: planoDosHeaders(req?.headers ?? {}),
    signal: req?._ctrlCancelamento?.signal,
  };
}

/** 403 se o plano repassado pela edge é free e a ferramenta é Computador/Codex. */
function recusarPlano(req, res, recurso) {
  const plano = planoDosHeaders(req?.headers ?? {});
  if (!recurso || plano.pode) return false;
  json(res, 403, negacaoAvancado(recurso, plano.tier));
  return true;
}

/**
 * Parse seguro da URL da requisição (P0 Render): "GET //" e afins faziam
 * `new URL("//", base)` lançar fora de qualquer try — a promise do
 * handler rejeitava sem resposta e derrubava o processo (reproduzido
 * local). Devolve null p/ URL inválida; o chamador responde 400.
 */
export function parseUrlSegura(bruto) {
  try {
    return new URL(bruto ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

const handlerInterno = async (req, res) => {
  const inicio = Date.now();
  const execucaoId = resolverExecucaoId(req.headers ?? {});
  req.execucaoId = execucaoId;
  if (typeof res.setHeader === "function") {
    try { res.setHeader("x-execucao-id", execucaoId); } catch { /* mock/encerrado */ }
  }
  if (typeof res.on === "function") {
    res.on("finish", () => {
      try {
        console.log(JSON.stringify(montarLogAgente({
          evento: "requisicao", execucaoId, metodo: req.method,
          rota: parseUrlSegura(req.url)?.pathname ?? "(url invalida)",
          status: res.statusCode, duracaoMs: Date.now() - inicio,
        })));
      } catch { /* log nunca derruba */ }
    });
  }
  const url = parseUrlSegura(req.url);
  if (!url) return json(res, 400, { ok: false, erro: "url invalida", codigo: "url_invalida" });
  if (req.method === "OPTIONS") return json(res, 204, {});

  if (url.pathname === "/health") return json(res, 200, { ok: true, servico: "skynet-agent", versao: VERSION, ferramentas: FERRAMENTAS.length, computador: ACOES_COMPUTADOR.length, engine: { ferramentas_registradas: toolRegistry.listar().length, agentes: AGENTES.length } });

  // ---- SKYNET COMPUTER / LIVE WORKSPACE (/compute/iniciar, /compute/tela, ...) ----
  if (url.pathname === "/compute" || url.pathname.startsWith("/compute/")) {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    if (recusarPlano(req, res, "computador")) return;
    if (url.pathname === "/compute" && req.method !== "POST") {
      return json(res, 200, { ok: true, acoes: ACOES_COMPUTADOR });
    }
    await computador.atender(req, res, url);
    return;
  }
  if (url.pathname === "/tools") return json(res, 200, { ok: true, total: FERRAMENTAS.length, ferramentas: FERRAMENTAS });

  if (url.pathname === "/mcp" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { jsonrpc: "2.0", error: { code: -32001, message: "nao autorizado" } });
    const msg = await lerCorpo(req);
    if (!msg || typeof msg.method !== "string") return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON invalido" } });
    const id = msg.id ?? null;
    if (msg.method === "initialize") {
      return json(res, 200, { jsonrpc: "2.0", id, result: {
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "skynet-agent", version: VERSION },
      } });
    }
    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      return json(res, 202, {});
    }
    if (msg.method === "tools/list") return json(res, 200, { jsonrpc: "2.0", id, result: { tools: FERRAMENTAS.map((f) => ({ name: f.nome, description: f.desc, inputSchema: f.inputSchema })) } });
    if (msg.method === "tools/call") {
      const nome = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      // Só o catálogo anunciado: "computer" não está na vitrine do MCP e
      // não pode ser chamado por aqui (rota própria /compute + engine).
      if (!FERRAMENTAS.some((f) => f.nome === nome) || !args || typeof args !== "object" || Array.isArray(args)) {
        return json(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: "ferramenta nao anunciada neste MCP: " + String(nome ?? "") } });
      }
      const r = await executarFerramenta(nome, args, contextoDaRequisicao(req, res));
      return json(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(r).slice(0, 12000) }], isError: !r.ok } });
    }
    if (msg.method === "ping") return json(res, 200, { jsonrpc: "2.0", id, result: {} });
    return json(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "metodo nao suportado" } });
  }

  if (url.pathname === "/tools/terminal" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    if (recusarPlano(req, res, "codex")) return;
    const dados = await lerCorpo(req);
    if (!dados) return json(res, 400, { ok: false, erro: "JSON invalido" });
    return json(res, 200, await executarFerramenta("terminal", dados, contextoDaRequisicao(req, res)));
  }

  if (url.pathname === "/tools/web_pesquisar" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const dados = await lerCorpo(req);
    if (!dados) return json(res, 400, { ok: false, erro: "JSON invalido" });
    return json(res, 200, await executarFerramenta("web_pesquisar", dados, contextoDaRequisicao(req, res)));
  }

  if (url.pathname === "/tools/imagem" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const dados = await lerCorpo(req);
    if (!dados) return json(res, 400, { ok: false, erro: "JSON invalido" });
    return json(res, 200, await executarFerramenta("imagem", dados, contextoDaRequisicao(req, res)));
  }

  if (url.pathname === "/tools/abrir" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const dados = await lerCorpo(req);
    if (!dados) return json(res, 400, { ok: false, erro: "JSON invalido" });
    return json(res, 200, await executarFerramenta("abrir", dados, contextoDaRequisicao(req, res)));
  }

  if (url.pathname === "/tools/calcular" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const b = await lerCorpo(req); return json(res, 200, await executarFerramenta("calcular", b ?? {}, contextoDaRequisicao(req, res)));
  }
  if (url.pathname === "/tools/moeda" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const b = await lerCorpo(req); return json(res, 200, await executarFerramenta("moeda", b ?? {}, contextoDaRequisicao(req, res)));
  }
  if (url.pathname === "/tools/clima" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const b = await lerCorpo(req); return json(res, 200, await executarFerramenta("clima", b ?? {}, contextoDaRequisicao(req, res)));
  }
  if (url.pathname === "/tools/hora") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    return json(res, 200, await executarFerramenta("hora", {}, contextoDaRequisicao(req, res)));
  }
  if (url.pathname === "/tools/perguntar" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const b = await lerCorpo(req); return json(res, 200, await executarFerramenta("perguntar", b ?? {}, contextoDaRequisicao(req, res)));
  }
  if (url.pathname === "/tools/memoria_salvar" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const b = await lerCorpo(req);
    if (!b) return json(res, 400, { ok: false, erro: "JSON invalido" });
    return json(res, 200, await executarFerramenta("memoria_salvar", b, contextoDaRequisicao(req, res)));
  }
  if (url.pathname === "/tools/memoria_buscar" && req.method === "POST") {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const b = await lerCorpo(req);
    return json(res, 200, await executarFerramenta("memoria_buscar", b ?? {}, contextoDaRequisicao(req, res)));
  }


  // ---- Tool Engine / agentes / Task Engine (formato estruturado) ----
  if (url.pathname.startsWith("/engine/")) {
    if (!agenteAutorizado(req)) return json(res, 401, { ok: false, erro: "nao autorizado" });
    const ctx = contextoDaRequisicao(req, res);
    if (url.pathname === "/engine/tools" && req.method === "GET") {
      return json(res, 200, { ok: true, total: toolRegistry.listar().length, ferramentas: toolRegistry.listar() });
    }
    if (url.pathname === "/engine/agents" && req.method === "GET") {
      return json(res, 200, { ok: true, total: AGENTES.length, agentes: AGENTES });
    }
    if (url.pathname === "/engine/agents/select" && req.method === "POST") {
      const b = await lerCorpo(req);
      const selecao = selecionarAgente(b?.texto ?? "", { ferramenta: b?.ferramenta, agenteId: b?.agenteId });
      return json(res, selecao.ok ? 200 : 400, selecao.ok
        ? { ok: true, agente: selecao.agente, pontuacao: selecao.pontuacao, motivos: selecao.motivos, ranking: selecao.ranking, plano: planejarTarefa(b?.texto ?? "") }
        : { ok: false, erro: selecao.erro });
    }
    if (url.pathname === "/engine/executions" && req.method === "GET") {
      return json(res, 200, { ok: true, execucoes: toolRegistry.listarExecucoes({ userId: url.searchParams.get("userId") || undefined, toolId: url.searchParams.get("toolId") || undefined }) });
    }
    const mTool = url.pathname.match(/^\/engine\/tools\/([a-z0-9_]+)$/);
    if (mTool && req.method === "POST") {
      if (recusarPlano(req, res, recursoDaFerramenta(mTool[1]))) return;
      const b = (await lerCorpo(req)) ?? {};
      // Execução direta estruturada: sensível exige aprovado:true explícito
      // do chamador interno (a aprovação do usuário vem da edge/permissoes).
      const r = await toolRegistry.executar(mTool[1], b.args ?? b, {
        ...ctx, aprovado: b.aprovado === true, agenteId: b.agenteId ?? null,
        ferramentasPermitidas: b.agenteId ? (AGENTES.find((a) => a.id === b.agenteId)?.ferramentas ?? []) : null,
        permissao: b.permissao ?? ctx.permissao,
      });
      return json(res, 200, r);
    }
    if (url.pathname === "/engine/tasks" && req.method === "POST") {
      const b = (await lerCorpo(req)) ?? {};
      const passoAvancado = (Array.isArray(b.passos) ? b.passos : [])
        .map((p) => recursoDaFerramenta(p?.toolId)).find(Boolean);
      if (recusarPlano(req, res, passoAvancado ?? null)) return;
      const criada = taskEngine.criarTarefa({
        userId: b.userId ?? ctx.userId, titulo: b.titulo, passos: b.passos,
        idempotencyKey: b.idempotencyKey, maxTentativas: b.maxTentativas,
        permissao: b.permissao ?? "ADMIN",
      });
      if (!criada.ok) return json(res, 400, criada);
      if (b.executar !== false && !criada.duplicada) {
        // Roda em segundo plano; o cliente acompanha por GET /engine/tasks/:id
        taskEngine.executar(criada.tarefa.id).catch(() => {});
      }
      return json(res, criada.duplicada ? 200 : 201, criada);
    }
    if (url.pathname === "/engine/tasks" && req.method === "GET") {
      return json(res, 200, { ok: true, tarefas: taskEngine.listarTarefas({ userId: url.searchParams.get("userId") || undefined, estado: url.searchParams.get("estado") || undefined }) });
    }
    const mTask = url.pathname.match(/^\/engine\/tasks\/([A-Za-z0-9_]+)(?:\/(cancel|approve|retry))?$/);
    if (mTask) {
      const [, id, acao] = mTask;
      if (!acao && req.method === "GET") {
        const tarefa = taskEngine.obterTarefa(id);
        return tarefa ? json(res, 200, { ok: true, tarefa }) : json(res, 404, { ok: false, erro: "tarefa não encontrada" });
      }
      if (acao && req.method === "POST") {
        // aprovar/retentar executa o passo: plano free repassado não aprova
        // terminal/computer criado antes (a criação já recusava; sem isto,
        // bastava aprovar depois com headers free).
        if (acao !== "cancel") {
          const existente = taskEngine.obterTarefa(id);
          const passoAvancado = (existente?.passos ?? [])
            .map((p) => recursoDaFerramenta(p?.toolId)).find(Boolean);
          if (recusarPlano(req, res, passoAvancado ?? null)) return;
        }
        const b = (await lerCorpo(req)) ?? {};
        const r = acao === "cancel" ? taskEngine.cancelar(id, b.motivo)
          : acao === "approve" ? await taskEngine.aprovar(id, { indice: b.indice, por: ctx.userId })
          : await taskEngine.retentar(id);
        return json(res, r.ok ? 200 : 400, r);
      }
    }
    return json(res, 404, { ok: false, erro: "rota engine nao encontrada" });
  }

  return json(res, 404, { ok: false, erro: "rota nao encontrada" });
};

/**
 * Wrapper do handler: NENHUMA exceção de rota derruba o processo nem
 * deixa a requisição pendurada. Erro inesperado vira 500 honesto (sem
 * stack/payload no corpo; log só com método/rota/status/execução).
 */
export const handler = async (req, res) => {
  try {
    await handlerInterno(req, res);
  } catch (e) {
    try {
      console.log(JSON.stringify(montarLogAgente({
        evento: "erro_handler",
        execucaoId: req?.execucaoId ?? null,
        metodo: req?.method ?? null,
        rota: parseUrlSegura(req?.url)?.pathname ?? "(url invalida)",
        status: 500,
        duracaoMs: 0,
      })));
    } catch { /* log nunca derruba */ }
    if (!res.writableEnded && !res.destroyed) {
      try {
        json(res, 500, { ok: false, erro: "erro interno do agente", codigo: "erro_interno" });
      } catch { try { res.destroy(); } catch { /* ja foi */ } }
    }
  }
};

export const server = createServer(handler);
// Slowloris/corpo pingando: prazo p/ headers e p/ receber a requisição
// inteira (não limita o handler: imagem/computer podem levar ~95s depois
// do corpo recebido). Keep-alive curto libera socket no worker free.
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
if (process.env.SKYNET_AGENT_NO_LISTEN !== "1") {
  server.listen(PORT, () => console.log("skynet-agent v" + VERSION + " ouvindo na porta " + PORT));
}
