// Edge Function: chat — SKYNET
// Chat real com: autenticação opcional, rate-limit anônimo no banco,
// histórico persistido, MEMÓRIA VETORIAL (pgvector) entre conversas,
// detecção de FERRAMENTAS REAIS e resposta em STREAMING (SSE).
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  avaliarTextoFinal, candidatosFallbackTexto, catalog, executarFallbackTexto, hedgeMs,
  ocioStreamMs, orcamentoMs, pickChain, providerOf, registrar, SEGURAR_TEXTO_CHARS, timeoutMs,
} from "../_shared/router.ts";
import { AGENTES_ESPECIALISTAS, normalizarAgente, planejar } from "../_shared/agent-core/orquestrador.ts";
import {
  anexosParaHistorico, conteudoMultimodal, normalizarAnexos, temImagem, tituloComAnexos,
} from "../_shared/anexos.ts";
import { ferramentaForcada, mesclarFerramentas } from "../_shared/ferramenta-forcada.ts";
import { contaDaSessao, consumirMensagem, contaPorAuthUserId, jwtAceitoParaConta, memoriasDaConta } from "../_shared/sessao.ts";
import { infraTudo } from "../_shared/infra.ts";
import { negacaoAvancado, podeAvancado, recursoDaFerramenta } from "../_shared/plano.ts";
import { donoUnicoMemoria, emailsAdmin } from "../_shared/identidade.ts";
import {
  politicaDa, pedirAutorizacao, autorizacaoVale, PADROES, ROTULOS as ROTULOS_PERM,
  pareceAprovacao, pedidoParaContinuar, pedidoPorId, marcarContinuado,
} from "../_shared/permissoes.ts";
import { liberar, ipDe, respostaLimite } from "../_shared/limite.ts";
import { guardManutencao } from "../_shared/manutencao-guard.ts";
import { aplicarOrcamento, chaveValida, montarUso, RegistroIdempotencia } from "../_shared/orcamento.ts";
import { headersCorrelacao, metricas, registrarLog, resolverExecucaoId } from "../_shared/observabilidade.ts";
import { detectarSensivel, extrairCandidatos, filtrarRecuperaveis, hashConteudo, montarContexto, podeGravarMemoriaAutomatica } from "../_shared/memoria.ts";
import { ehErroPayloadAusente, payloadParaGravar, resumoErroBanco } from "../_shared/mensagens.ts";
import {
  criarControlePlanning, criarPersistenciaSegundoPlano, decidirEventoModelo,
} from "../_shared/atividade-emissor.ts";
import {
  APELIDOS_DE_FERRAMENTA, criarEmissorLimpo, FERRAMENTAS_DO_MODELO,
  lerChamadasDoModelo, limparTextoModelo,
} from "../_shared/modelo-ferramenta.ts";
import {
  combinarSinais, criarPortaoTerminal, erroCancelamento, lancarSeCancelado,
  ligarSinal, sinalComTimeout,
} from "../_shared/cancelamento.ts";

// protege contra duplo clique/retry imediato dentro do mesmo isolate (120s)
const EXECUCOES = new RegistroIdempotencia(120_000, 500);

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-session, x-execucao-id, x-request-id",
  "Access-Control-Expose-Headers": "x-execucao-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

const sseHeaders = { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" };
const sse = (event: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);

// ---- protocolo de streaming do Vercel AI SDK (UI message stream) ----
const enc = new TextEncoder();
const tTexto = (t: string) => enc.encode(`0:${JSON.stringify(t)}\n`);
const tDados = (o: unknown) => enc.encode(`2:${JSON.stringify([o])}\n`);
const tErro = (m: string) => enc.encode(`3:${JSON.stringify(m)}\n`);
const tFim = (meta: unknown) => enc.encode(`d:${JSON.stringify({ finishReason: "stop", messageMetadata: meta })}\n`);

import { resolverMidia } from "../_shared/midia.ts";
import { capturarTela } from "../_shared/print.ts";
import { buscarClima } from "../_shared/clima.ts";
import {
  pedidoConversao, quadroConversor, quadroRelogio, textoConversor, textoRelogio,
} from "../_shared/widget-chat.ts";

const ROTULOS: Record<string, string> = {
  web_pesquisar: "Pesquisar na web",
  abrir: "Abrir página",
  calcular: "Calcular",
  devtool: "Ferramentas de engenharia",
  moeda: "Consultar câmbio",
  clima: "Consultar clima",
  hora: "Ver hora",
  imagem: "Gerar imagem",
  navegar: "Navegar no site",
  sistema: "Checar o sistema",
  midia: "Tocar mídia",
  widget: "Criar widget",
  arquivo: "Gerar arquivo",
  github: "Consultar GitHub",
  print: "Capturar a tela do site",
  politicos: "Abrir painel de políticos",
  memoria: "Memória",
  infra: "Consultar infraestrutura",
  crm: "Consultar o CRM",
  mcp: "Usar ferramenta MCP",
  habilidade: "Usar habilidade",
  anexos: "Anexos da mensagem",
};
const rotuloFerramenta = (n: string) => ROTULOS[n] ?? n;

// cliente em escopo de módulo (preguiçoso): um por isolate, não um por requisição
let svcCache: ReturnType<typeof createClient> | null = null;
const service = () =>
  svcCache ??= createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

/** Roda fora do caminho crítico quando a plataforma permite (EdgeRuntime.waitUntil). */
function segundoPlano(p: Promise<unknown>): boolean {
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) { rt.waitUntil(p.catch(() => {})); return true; }
  return false;
}

const ANON_LIMIT = 20;

interface DetectedTool {
  name: string;
  payload: Record<string, any>;
}

function resumoDoPedido(tool: DetectedTool): string {
  const p = tool.payload as Record<string, unknown> | undefined;
  const alvo = String(p?.consulta ?? p?.query ?? p?.url ?? p?.prompt ?? p?.expressao ?? p?.cidade ?? "");
  return alvo ? `${tool.name === "abrir" ? "abrindo" : "consultando"}: ${alvo.slice(0, 90)}` : "";
}

function resumirResultado(nome: string, r: unknown): string {
  const d = (r ?? {}) as Record<string, any>;
  if (!d.ok) return String(d.erro ?? d.error ?? "sem resultado").slice(0, 160);
  if (nome === "web_pesquisar") return `${(d.resultados ?? []).length} resultado(s)`;
  if (nome === "abrir" || nome === "navegar") return `${String(d.texto ?? "").replace(/\s+/g, " ").slice(0, 150)}`;
  if (nome === "calcular") return `${d.expressao ?? ""} = ${d.resultado ?? ""}`.slice(0, 80);
  if (nome === "moeda") return `1 ${d.de ?? ""} = ${d.resultado ?? d.taxa ?? ""} ${d.para ?? ""}`.slice(0, 80);
  if (nome === "clima") return `${d.cidade ?? ""}: ${d.temperatura_c ?? "?"}°C, ${d.descricao ?? ""}`.slice(0, 100);
  if (nome === "sistema") {
    const partes = [d.site ? `site ${d.site.ok ? "no ar" : "fora do ar"} (${d.site.status ?? d.site.erro}, ${d.site.ms}ms)` : "", d.agente ? `agente ${d.agente.ok ? "ok" : "falhou"} (${d.agente.status ?? d.agente.erro})` : "", `banco ${d.banco ?? "?"}`].filter(Boolean);
    return partes.join(" · ").slice(0, 180);
  }
  if (nome === "print") return d.ok ? `captura de ${String(d.alvo ?? "").slice(0, 80)} (${d.provedor})` : String(d.erro ?? "falha na captura");
  if (nome === "clima") return d.ok ? `${d.cidade}: ${d.agora?.temp ?? "?"}°C, ${d.agora?.descricao ?? ""}`.slice(0, 100) : String(d.erro ?? "sem clima");
  if (nome === "widget") return `widget de ${d.tipo} pronto`;
  if (nome === "arquivo") return `${d.nome} (${d.bytes} bytes)`;
  if (nome === "github") return d.ok ? `${d.repo}: ${d.commits?.length ?? 0} commits, ${d.estrelas} estrelas` : String(d.erro ?? "sem dados");
  if (nome === "crm") {
    const m = d.metricas ?? {};
    return `pipeline ${Number(m.pipeline ?? 0).toLocaleString("pt-BR")} · ${m.negócios_abertos ?? 0} abertos · ${m.contatos ?? 0} contatos · ${m.atividades_hoje ?? 0} hoje`.slice(0, 160);
  }
  if (nome === "mcp") {
    return `${d.ferramenta ?? "mcp"}: ${String(d.texto ?? d.erro ?? "").replace(/\s+/g, " ").slice(0, 150)}`;
  }
  if (nome === "infra") {
    return [d.supabase?.resumo, d.vercel?.resumo, d.render?.resumo].filter(Boolean).join(" · ").slice(0, 200);
  }
  if (nome === "memoria") {
    if (d.acao === "salvar") return `memória salva: ${String(d.chave ?? "").slice(0, 40)}`;
    return `${(d.memorias ?? []).length} memória(s)`;
  }
  if (nome === "midia") return d.ok ? `tocando ${d.provedor}: ${String(d.titulo ?? "").slice(0, 60)}` : String(d.mensagem ?? "mídia não encontrada").slice(0, 120);
  if (nome === "hora") return String(d.sao_paulo ?? d.iso_utc ?? "").slice(0, 60);
  if (nome === "imagem") return `imagem ${String(d.provedor ?? d.modelo ?? "")}`.slice(0, 80);
  if (nome === "habilidade") return d.ok ? `${d.nome ?? d.skill}: ${String(d.detalhe ?? d.resultado ?? "")}`.slice(0, 160) : String(d.erro ?? "habilidade não encontrada").slice(0, 120);
  return JSON.stringify(d).slice(0, 150);
}

function detectTools(text: string): DetectedTool[] {
  const tools: DetectedTool[] = [];

  const GATILHO_HABILIDADE = new RegExp([
    "\\d+\\s*%", "por ?cento", "porcentagem",
    "\\bbase64\\b", "\\bsha-?256\\b", "\\buuid\\b", "\\bsenha\\b", "pal[ií]ndromo", "vogais|consoantes",
    "\\bromanos?\\b", "\\bbin[aá]rio\\b", "octal", "hexadecimal", "\\bjson\\b", "\\bcsv\\b", "\\bslug\\b", "acento",
    "mai[uú]scul|min[uú]scul", "\\bcep\\b", "qr ?code", "wikipedia|cota[cç][aã]o", "d[oó]lar|euro|libra",
    "\\bcpf\\b", "\\bcnpj\\b", "e-?mails?", "\\bimc\\b", "gorjeta|rachar", "desconto|acr[eé]scimo",
    "combust[ií]vel|gasolina|km\\/l", "fatorial", "\\bprimo\\b", "\\bmdc\\b|\\bmmc\\b", "fibonacci",
    "juros", "regra de (tr[eê]s|3)", "hipotenusa|pit[aá]goras", "m[eé]dia|mediana|desvio|estat[ií]stica",
    "sorte(ie|ar)|cara ou coroa|\\bdado\\b", "por extenso", "\\bidade\\b", "dia da semana",
    "daqui a \\d+ dia|dias? atr[aá]s", "diferen[cç]a entre datas|quantos dias",
    "quantas palavras|contar palavras|quantos caracteres", "\\bregex\\b", "url ?encode|url ?decode",
    "extrai[ar] (e-?mails?|links?|n[uú]meros)", "#[0-9a-f]{6}\\b", "rgb\\(",
    "converter|milhas?|libras?|polegadas?|gal[oõ]es", "celsius|fahrenheit|kelvin",
    "segundos|\\bbytes\\b|\\bgb\\b", "inverter (o )?texto", "repetir|truncar",
    "camel ?case|snake ?case|kebab|pascal ?case",
  ].join("|"), "i");


  // 1. URLs -> abrir
  const urlMatch = text.match(/(https?:\/\/[^\s]+)/i);
  if (urlMatch) {
    tools.push({ name: "abrir", payload: { url: urlMatch[1] } });
  }

  // 1a. "entra no site", "abre a página X", "navega em example.com" -> navegar
  const pedeNavegar =
    /\b(naveg\w*|entr\w+ (?:no|na|em)|abr\w+ (?:o|a|esse|esta) ?(?:site|p[aá]gina|link|url)|ver (?:o|esse|este) site|renderiz\w+)\b/i.test(text) ||
    /\bchromium\b/i.test(text);
  const siteNoTexto = text.match(/\b((?:[a-z0-9-]+\.)+(?:com|com\.br|net|org|io|dev|app|br)(?:\/[^\s,]*)?)\b/i);
  if (pedeNavegar) {
    const alvoUrl = urlMatch ? urlMatch[1] : siteNoTexto ? `https://${siteNoTexto[1]}` : "";
    tools.push({ name: "navegar", payload: alvoUrl ? { url: alvoUrl } : { consulta: text.slice(0, 120) } });
  }

  // 1c. "seu site está no ar?", "status do sistema", "seus servidores" -> autodiagnóstico
  if (/\b(seu|teu|pr[oó]prio)\s+(site|servidor(?:es)?|sistema|backend|banco)\b/i.test(text) ||
      /\b(status|sa[uú]de|diagn[oó]stico|autodiagn[oó]stico)\b[\s\S]{0,24}\b(sistema|site|servidor|skynet|voc[eê])\b/i.test(text) ||
      /\b(est[aá] (no ar|online|fora do ar)|tudo funcionando|como voc[eê] est[aá])\b/i.test(text)) {
    tools.push({ name: "sistema", payload: { pedido: text.slice(0, 120) } });
  }

  // 1g. CRM: resumo do pipeline, contatos e negócios
  if (/\b(crm|pipeline|funil|leads?)\b/i.test(text) ||
      (/\b(contatos?|neg[oó]cios?|oportunidades?)\b/i.test(text) && /\b(quantos?|quais|lista|resumo|como est[aá]|buscar?|procurar?)\b/i.test(text))) {
    const busca = text.match(/\b(?:contato|contatos|procure|buscar? por)\s+(?:de\s+|do\s+|da\s+)?([A-Za-zÀ-ÿ0-9 .-]{2,40})/i)?.[1]?.trim() ?? "";
    tools.push({ name: "crm", payload: { acao: busca ? "buscar" : "resumo", busca, pedido: text.slice(0, 160) } });
  }

  // 1f. MCP: pedir para usar uma ferramenta do servidor MCP do SKYNET
  if (/\bmcp\b/i.test(text) || /\bskynet_(infra|status|modelos|historico|imagem|print|midia|memoria)\b/i.test(text)) {
    const nome = text.match(/\bskynet_(?:infra|status|modelos|historico|imagem|print|midia|memoria)\b/i)?.[0]?.toLowerCase();
    const ferramenta = /\bmodelos\b/i.test(text) ? "skynet_modelos"
      : /\bhist[oó]rico\b/i.test(text) ? "skynet_historico"
      : /\bprint\b|captur/i.test(text) ? "skynet_print"
      : /\bm[ií]dia\b|tocar/i.test(text) ? "skynet_midia"
      : /\bimagem\b/i.test(text) ? "skynet_imagem"
      : nome === "skynet_infra" ? "skynet_infra"
      : "skynet_status";
    tools.push({ name: "mcp", payload: { ferramenta, pedido: text.slice(0, 200) } });
  }

  // 1d. infraestrutura: supabase, vercel e render
  if (/\b(supabase|vercel|render)\b/i.test(text) &&
      /\b(status|sa[uú]de|deploy|deploys|fun[cç][oõ]es|functions|banco|database|tabela|env|vari[aá]veis|logs?|projeto|servi[cç]o|servi[cç]os|no ar|quantas|quantos|est[aá]|como est[aá])\b/i.test(text)) {
    tools.push({ name: "infra", payload: { pedido: text.slice(0, 160) } });
  }
  if (/\b(infraestrutura|stack|as tr[eê]s plataformas|todas as ferramentas)\b/i.test(text)) {
    tools.push({ name: "infra", payload: { pedido: text.slice(0, 160), tudo: true } });
  }

  // 1e. memória de longo prazo: guardar ou consultar
  const ehPedidoDeLembrete = /\bme\s+lembr[ae]\s+(de|para)\b/i.test(text);
  const pedeGuardar = !ehPedidoDeLembrete && (
    /\b(guarde|guarda|anote|anota|memorize|registre)\b/i.test(text) ||
    /\b(lembr[ae]|lembre-se)\b[\s\S]{0,12}\bque\b/i.test(text)
  );
  const pedeConsultar = /\b(o que voc[eê] sabe|minhas mem[oó]rias|minha mem[oó]ria|o que lembra|mem[oó]ria de longo prazo|voc[eê] lembra)\b/i.test(text);
  if (pedeGuardar || pedeConsultar) {
    tools.push({
      name: "memoria",
      payload: pedeGuardar
        ? { acao: "salvar", texto: text.replace(/^\s*(skynet|voc[eê])?[,:]?\s*/i, "").slice(0, 600) }
        : { acao: "buscar", consulta: text.slice(0, 200) },
    });
  }

  // 1b. pedido de imagem -> imagem (gera de verdade, nao devolve JSON do modelo)
  const pedeImagem =
    /\b(gere|gerar|gera|crie|criar|cria|desenhe|desenhar|desenha|ilustre|ilustrar|fa[cç]a)\b[\s\S]{0,24}?\b(imagem|imagens|foto|figura|desenho|ilustra[cç][aã]o|logo|arte)\b/i.test(text) ||
    /\b(imagem|foto|desenho|figura)\s+(de|do|da|sobre|com)\b/i.test(text);
  if (pedeImagem) {
    const prompt = text
      .replace(/^[\s\S]{0,30}?\b(gere|gerar|gera|crie|criar|cria|desenhe|desenhar|desenha|ilustre|ilustrar|fa[cç]a)\b\s*/i, "")
      .replace(/^(uma|um|a|o)\s+/i, "")
      .replace(/^(imagem|imagens|foto|figura|desenho|ilustra[cç][aã]o)\s*(de|do|da|com|sobre)?\s*/i, "")
      .replace(/\s+/g, " ")
      .trim();
    tools.unshift({ name: "imagem", payload: { prompt: (prompt || text).slice(0, 400) } });
  }

  // 1d-bis. "mostra o navegador ao vivo", "vê esse site em tempo real" -> print ao vivo
  const pedeNavegador = /\b(navegador|browser)\b[\s\S]{0,20}\b(ao vivo|tempo real)\b|\b(mostra|abre|exibe)\b[\s\S]{0,18}\b(ao vivo|tempo real)\b/i.test(text);
  if (pedeNavegador) {
    const linkN = text.match(/https?:\/\/\S+/)?.[0] ?? text.match(/\b((?:[a-z0-9-]+\.)+(?:com|com\.br|net|org|io|dev|app|br)(?:\/[^\s,]*)?)\b/i)?.[0] ?? "example.com";
    tools.unshift({ name: "print", payload: { url: linkN.replace(/[.,;]$/, "") } });
  }

  // 1e. "manda um print da tela", "captura o site X", "tira um print" -> print
  const pedePrint =
    /\b(print|screenshot|captura\w*|foto da tela|tela do site|capturar a tela)\b/i.test(text) &&
    !/\b(c[oó]digo|programa|imprimir documento)\b/i.test(text);
  if (pedePrint) {
    const link = text.match(/https?:\/\/\S+/)?.[0] ?? text.match(/\b((?:[a-z0-9-]+\.)+(?:com|com\.br|net|org|io|dev|app|br)(?:\/[^\s,]*)?)\b/i)?.[0] ?? "";
    tools.unshift({ name: "print", payload: { url: link.replace(/[.,;]$/, "") } });
  }

  // 0c. ferramentas de engenharia (devtool): json, base64, hash, uuid, jwt, epoch, cron, cores, bytes, case, stats
  {
    const t = text;
    const pedaco = trechoDoPedido(t);
    let acao = "", extra = "";
    if (/\b(json|minifica|minificar|formata(r)?\s+(esse\s+)?json|valida(r)?\s+(esse\s+)?json)\b/i.test(t) && /[{[][\s\S]*[}\]]/.test(t)) acao = "json";
    else if (/\b(base64|b64)\b/i.test(t)) { acao = "base64"; extra = /\b(decod\w*|descod\w*|decode|ler|l[eê])\b/i.test(t) ? "decodificar" : "codificar"; }
    else if (/\b(sha-?256|sha-?1|sha-?512|hash|checksum|digest)\b/i.test(t)) { acao = "hash"; extra = /sha-?512/i.test(t) ? "sha512" : /sha-?1\b/i.test(t) ? "sha1" : "sha256"; }
    else if (/\b(uuid|guid|id \u00fanico)\b/i.test(t)) { acao = "uuid"; extra = String((t.match(/\b(\d{1,2})\s*(uuid|guid|ids?)/i)?.[1]) ?? "1"); }
    else if (/\bjwt\b|eyJ[A-Za-z0-9_-]{10}/i.test(t)) acao = "jwt";
    else if (/\b(epoch|timestamp|unix time|carimbo de tempo)\b/i.test(t)) acao = "epoch";
    else if (/\bcron\b/i.test(t)) acao = "cron";
    else if (/\b(hex|rgb|hsl)\b/i.test(t) && /#[0-9a-f]{3,6}|rgb\(|\d{1,3}\s*,\s*\d{1,3}/i.test(t)) acao = "cores";
    else if (/\b(gb|mb|kb|tb|bytes?)\b/i.test(t) && /\d/.test(t) && /\b(converte|converter|transforma|quanto|em)\b/i.test(t)) acao = "bytes";
    else if (/\b(camel ?case|snake ?case|kebab ?case|pascal ?case|constant ?case)\b/i.test(t)) acao = "case";
    else if (/\b(quantas palavras|contar (as )?palavras|estat[ií]sticas do texto|quantos caracteres)\b/i.test(t)) acao = "stats";
    if (acao) {
      let texto = acao === "uuid" || (acao === "epoch" && /\bagora\b/i.test(t)) ? "" : (pedaco || t.slice(0, 4000));
      if (acao === "base64" && extra === "decodificar") {
        const token = t.match(/[A-Za-z0-9+/=_-]{8,}/g)?.filter((x) => !/^(base64|b64|decodifica\w*|decodificar)$/i.test(x)).sort((a, b) => b.length - a.length)[0];
        if (token) texto = token;
      }
      if (acao === "jwt") {
        const token = t.match(/eyJ[A-Za-z0-9_.-]{10,}/)?.[0];
        if (token) texto = token;
      }
      if (acao === "uuid") texto = "";
      if (acao === "json") {
        // o JSON tem que ir inteiro para a ferramenta: nada de limpar palavras dentro dele
        const bruto = t.match(/[{[][\s\S]*[}\]]/);
        if (bruto) texto = bruto[0];
      }
      tools.push({ name: "devtool", payload: { acao, texto: texto.slice(0, 4000), extra, pedido: t.slice(0, 200) } });
      return tools;
    }
  }

  // 0b. lembretes: "me lembre de X às 8", "meus lembretes", "o que tenho hoje"
  const listarLembretes = /\b(meus\s+lembretes|minhas\s+tarefas|o\s+que\s+(eu\s+)?tenho|tenho\s+para\s+hoje|lembretes\s+de\s+hoje)\b/i.test(text);
  const temHorario = /\b(às|as)\s*\d|\bamanh[ãa]\b|\bhoje\b|\bdaqui\s+a\b|\b(domingo|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado)\b|\d{1,2}[\/]\d{1,2}\b/i.test(text);
  const ehFatoPessoal = /\b(lembr[ae]|lembre-se|guarda|guarde|anota|anote|memoriza|registra)\b[\s\S]{0,14}\b(que)\b/i.test(text) ||
    /\b(eu\s+prefiro|eu\s+gosto|eu\s+odeio|eu\s+moro|eu\s+trabalho|meu\s+nome|minha\s+empresa|sempre\s+use|nunca\s+use)\b/i.test(text);
  const pedeTarefa = /\b(me\s+lembr[ae]|me\s+avise|me\s+avisa|avisa[r]?-me|n[ãa]o\s+esque[cç]a|lembrete\s+de|lembrar\s+de)\b/i.test(text);
  const pedeLembrete = (pedeTarefa || /\b(lembr(ar|a|e|ete|etes)|avis(e|ar))\b/i.test(text)) && (temHorario || pedeTarefa);
  if (listarLembretes || (pedeLembrete && !(ehFatoPessoal && !temHorario))) {
    tools.push({ name: "lembrete", payload: { pedido: text.slice(0, 300), listar: listarLembretes && !/lembr(ar|a|e)\s+(de|que|para)\b/i.test(text) } });
    return tools;
  }

  // 0. pedido de widget/painel manda em tudo: sem isso "crie um widget de clima" vira previsão do tempo
  const pedeWidget = /\b(cria|crie|criar|monta|monte|montar|adiciona|adicione|coloca|coloque|gera|gere|gerar|quero|queria|faz|fa[cç]a|p[oõ]e|inclui|inclua)\b[\s\S]{0,28}\b(widget|painel|card)\b/i.test(text);
  if (pedeWidget) {
    tools.push({ name: "widget", payload: { pedido: text.slice(0, 200) } });
    return tools;
  }

  // 1d. "toca X", "abre o youtube e toca Y", "coloca uma playlist", link de música -> midia
  const linkMidiaDireta = text.match(/https?:\/\/\S+\.(?:mp3|m4a|wav|ogg|opus|mp4|webm|flac)(?:\?\S*)?/i)?.[0] ?? "";
  const pedeMidia =
    /\b(toca|toque|tocar|coloca|colocar|escuta|escutar|ouvir|assistir|assiste|bota|botar|reproduz\w*|play)\b[\s\S]{0,48}?\b(m[uú]sica|som|playlist|[aá]lbum|v[ií]deo|clipe|filme|trilha|podcast|lofi|youtube|spotify|soundcloud|deezer|[aá]udio)\b/i.test(text) ||
    /\b(youtube\.com|youtu\.be|open\.spotify\.com|soundcloud\.com|vimeo\.com)\b/i.test(text) ||
    Boolean(linkMidiaDireta);
  if (pedeMidia && !pedeWidget) {
    const provedor = linkMidiaDireta
      ? "arquivo"
      : /spotify/i.test(text) ? "spotify" : /soundcloud/i.test(text) ? "soundcloud" : /vimeo/i.test(text) ? "vimeo" : "youtube";
    const link = text.match(/https?:\/\/\S+/) ?? text.match(/\b((?:www\.)?(?:youtube\.com|youtu\.be|open\.spotify\.com|soundcloud\.com|vimeo\.com)\/\S+)/i);
    const semComando = text
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/\b(toca|toque|tocar|coloca|colocar|escuta|escutar|ouvir|assistir|assiste|bota|botar|reproduz\w*|play|por favor|pra mim|para mim|agora)\b/gi, " ")
      .replace(/\b(no|na|do|da|de|o|a|os|as|um|uma|em|pelo|pela)\s+(youtube|spotify|soundcloud|vimeo)\b/gi, " ")
      .replace(/\b(m[uú]sica|v[ií]deo|clipe|playlist|filme|trilha sonora|podcast)s?\b/gi, " ")
      .replace(/\b(youtube|spotify|soundcloud|vimeo|deezer)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    const urlMidia = linkMidiaDireta || (link ? link[1] ?? link[0] : "");
    tools.push({ name: "midia", payload: { provedor, url: urlMidia, consulta: urlMidia ? "" : semComando.slice(0, 120) } });
  }

  // 2. 'hoje/agora/atual/notíc.../pesquis.../quem é X atualmente' -> web_pesquisar
  // (hora do dia é ferramenta local: não pode cair na pesquisa, que custa segundos)
  const pedeHoraLocal = /\b(que horas|horas s[ãa]o|hora agora|hor[áa]rio de bras[íi]lia)\b/i.test(text);
  const pedeCambio = /\b(cota[çc][ãa]o|c[âa]mbio|d[óo]lar|euro|bitcoin|btc|libra|peso|iene)\b/i.test(text);
  if (
    !pedeHoraLocal && !pedeCambio && !pedeWidget && (
      /\b(notíc|noticia|noticias|pesquis|pesquisa|pesquise|busca|buscar)\b/i.test(text) ||
      /\b(hoje|agora|atual|atualmente|últimas|ultimas|lan[çc]ou|cota[çc][ãa]o|pre[çc]o)\b[\s\S]{0,40}\b(not[íi]cia|novidade|vers[ãa]o|pre[çc]o|d[óo]lar|quem|qual|quando|onde)\b/i.test(text) ||
      /\bquem [eé]\b[\s\S]{0,30}\b(atualmente|hoje)\b/i.test(text)
    )
  ) {
    const limpa = text
      .replace(/^(por favor[, ]*)?(pesquise|pesquisar|pesquisa|busque|buscar|busca|procure|procurar)\s*(na web|no google|pra mim|para mim|e me diga)?[: ]*/i, "")
      .replace(/\b(me diga|me mostre|me de|me dê|quero saber|preciso saber|por favor)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    const cortada = limpa
      .split(/\s+(?:e\s+)?(?:calcule|calcular|quanto\s+e|quanto\s+é|entregue|me\s+de|me\s+dê|me\s+diga|me\s+mostre|e\s+me)\b/i)[0]
      .replace(/[?.!]+\s*$/, "")
      .trim();
    const consulta = (cortada || limpa || text).slice(0, 120);
    tools.push({ name: "web_pesquisar", payload: { consulta } });
  }

  // 3. 'cotação/dólar/euro/BTC' e conversão com valor -> moeda (widget conversor)
  // "converter 100 dólares para reais" / "quanto é 50 euros em reais" /
  // "100 USD em BRL": o parse puro devolve de/para/valor reais do pedido.
  if (/\b(cotação|cotacao|dólar|dolar|euro|btc|bitcoin|converter|conversão|conversao)\b/i.test(text)
    || /\bquanto\s+(é|e|vale|dá|da|custa)\b/i.test(text)) {
    const pedido = pedidoConversao(text);
    if (pedido) tools.push({ name: "moeda", payload: { ...pedido } });
    else if (/\b(cotação|cotacao)\b/i.test(text)) tools.push({ name: "moeda", payload: { de: "USD", para: "BRL", valor: 1 } });
  }

  // 3f. widget: "cria um widget/painel de X"
  if (/\b(cria|criar|monta|montar|adiciona|coloca|gera)\b[\s\S]{0,24}\b(widget|painel|card)\b/i.test(text)) {
    tools.push({ name: "widget", payload: { pedido: text.slice(0, 200) } });
  }

  // 3g. arquivo: "escreve um arquivo .txt/.md/.csv com ..."
  if (/\b(escreve|escrever|cria|criar|gera|gerar|salva|salvar|manda|exporta|exportar)\b[\s\S]{0,30}\b(arquivo|file|\.txt|\.md|\.csv|\.json|\.html)\b/i.test(text)) {
    tools.push({ name: "arquivo", payload: { pedido: text.slice(0, 400) } });
  }

  // 3h. github: repositório, commits, issues
  const repo = text.match(/\b([a-z0-9][a-z0-9-]{1,38})\/([a-z0-9._-]{1,80})\b/i);
  if (/\b(github|reposit[oó]rio|repo|commits?|issues?|pull request|branch)\b/i.test(text)) {
    tools.push({ name: "github", payload: { repo: repo ? `${repo[1]}/${repo[2]}` : "", pedido: text.slice(0, 200) } });
  }

  // 4. 'clima/tempo em CIDADE' -> clima
  if (/\b(clima|tempo|temperatura|calor|frio|chuva)\b/i.test(text)) {
    let cidade = "São Paulo";
    const cityMatch = text.match(/(?:clima|tempo|temperatura)\s+(?:em|de|para)?\s*([a-zA-ZáàâãéèêíóôõúçÁÀÂÃÉÈÊÍÓÔÕÚÇ\s]+)/i);
    if (cityMatch && cityMatch[1].trim()) {
      cidade = cityMatch[1].trim().replace(/[?!.,]+$/, "");
    }
    const limparCidade = (s: string) => {
      let c = String(s || "").replace(/\.\s*$/, "").trim();
      const lixo = /^(hoje|agora|amanh[aã]|esta|est[aá]|faz|o|a|os|as|em|de|do|da|para|no|na|tempo|clima)\s+/i;
      for (let i = 0; i < 6 && lixo.test(c); i++) c = c.replace(lixo, "").trim();
      return c
        .replace(/\s+(?:no|na|em|para|pra)\s+(?:meu\s+)?(?:painel|widget|card|tela|conversa|in[ií]cio)\b.*$/i, "")
        .replace(/\s+(?:como|de)\s+(?:widget|painel|card)\b.*$/i, "")
        .replace(/\s+(?:hoje|agora)\s*$/i, "")
        .trim();
    };
    tools.push({ name: "clima", payload: { cidade: limparCidade(cidade) || "São Paulo" } });
  }

  // 5. 'que horas/data' -> hora
  if (/\b(que horas|que hora|qual a hora|que dia|qual a data|data de hoje|horário|horario)\b/i.test(text)) {
    tools.push({ name: "hora", payload: {} });
  }

  // 6. expressões numéricas entre aspas ou 'calcule' -> calcular
  const calcWordMatch = text.match(/\bcalcule\s+(.+)/i);
  const calcQuoteMatch = text.match(/["']([0-9\+\-\*\/\(\)\.\s]+)["']/);
  const calcMathMatch = text.match(/\b([0-9]+(?:\.[0-9]+)?\s*[\+\-\*\/]\s*[0-9]+(?:\.[0-9]+)?)\b/);

  const ehDocumento = /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b|\b\d{5}-?\d{3}\b/.test(text);
  const pedeHabilidade = GATILHO_HABILIDADE.test(text);
  if (!ehDocumento && (calcWordMatch || calcQuoteMatch || (calcMathMatch && !pedeHabilidade))) {
    let expr = "";
    if (calcWordMatch) expr = calcWordMatch[1].trim();
    else if (calcQuoteMatch) expr = calcQuoteMatch[1].trim();
    else if (calcMathMatch) expr = calcMathMatch[1].trim();
    if (expr) {
      tools.push({ name: "calcular", payload: { expressao: expr } });
    }
  }

  // 6z. sandbox isolado: "/sandbox <comando>"
  const sbxMatch = text.match(/^\s*\/sandbox\s+([\s\S]+)$/i);
  if (sbxMatch) {
    tools.unshift({ name: "sandbox", payload: { cmd: sbxMatch[1].trim().slice(0, 600) } });
  }

  // 7. terminal: SOMENTE com comando explicito "/terminal ..." ou "executar comando ..."
  const termMatch = text.match(/^\s*\/terminal\s+(.+)$/i) || text.match(/\bexecut(?:e|ar)\s+(?:o\s+)?comando\s+(.+)$/i);
  if (termMatch) {
    tools.unshift({ name: "terminal", payload: { cmd: termMatch[1].trim() } });
  }

  // 8. biblioteca de habilidades (cálculo fino, texto, conversão, validação, web, sorteio)
  //    só entra quando nada mais casou, para não competir com clima/imagem/hora/câmbio

  if (!tools.length && pedeHabilidade) {
    tools.push({ name: "habilidade", payload: { texto: text.slice(0, 600) } });
  }

  // Máximo 2 ferramentas por mensagem, sem duplicatas pelo nome da ferramenta
  const uniqueTools: DetectedTool[] = [];
  const seenNames = new Set<string>();
  for (const t of tools) {
    if (!seenNames.has(t.name)) {
      seenNames.add(t.name);
      uniqueTools.push(t);
      if (uniqueTools.length >= 2) break;
    }
  }

  return uniqueTools;
}


/** Embed pronto para tocar: autoplay liberado, sem tela de "clique para ouvir". */
function embedPronto(provedor: string, embed: string): string {
  const e = String(embed || "");
  if (!e) return "";
  if (provedor === "youtube" && /youtube\.com\/embed\//.test(e)) {
    const u = new URL(e);
    u.searchParams.set("autoplay", "1");
    u.searchParams.set("playsinline", "1");
    u.searchParams.set("rel", "0");
    u.searchParams.set("modestbranding", "1");
    u.searchParams.set("enablejsapi", "1");
    return u.toString();
  }
  if (provedor === "vimeo" && /player\.vimeo\.com/.test(e)) {
    const u = new URL(e);
    u.searchParams.set("autoplay", "1");
    u.searchParams.set("muted", "0");
    return u.toString();
  }
  return e;
}

/** Confere no oEmbed se o vídeo aceita tocar embutido (evita player preto "indisponível"). */
async function aceitaEmbed(url: string, sinal?: AbortSignal | null): Promise<boolean> {
  const id = String(url || "").match(/(?:v=|youtu\.be\/|live\/|shorts\/|embed\/)([\w-]{11})/)?.[1];
  if (!id) return true; // não é YouTube: segue o fluxo normal
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`, { signal: sinalComTimeout(sinal, 2500) });
    return r.ok;
  } catch {
    lancarSeCancelado(sinal);
    return true; // falha de rede não pode impedir de tocar
  }
}

/** Quadro de mídia final: embed com autoplay e aviso quando o vídeo não incorpora. */
async function prepararMidia(midia: Record<string, unknown>, sinal?: AbortSignal | null) {
  const provedor = String(midia?.provedor ?? "youtube");
  const url = String(midia?.url ?? "");
  let embed = String(midia?.embed ?? "");
  let aviso = String(midia?.aviso ?? "");
  const youtube = provedor === "youtube" || /(youtube\.com|youtu\.be)/i.test(url);
  if (youtube && url && !(await aceitaEmbed(url, sinal))) {
    aviso = "Esse vídeo não deixa tocar embutido, então deixei o link aberto.";
    embed = "";
  }
  return {
    provedor,
    url,
    embed: embed ? embedPronto(provedor, embed) : "",
    titulo: String(midia?.titulo ?? ""),
    aviso,
    // quando não há embed, o player vira botão "abrir no YouTube"
    semEmbed: !embed,
  };
}


/**
 * Interpreta "amanhã às 8", "daqui a 2 horas", "segunda 9h", "12/11 18:30" em pt-BR.
 * Tudo é calculado no relógio de São Paulo (-03:00, sem horário de verão desde 2019)
 * para o horário não sair três horas errado quando o servidor roda em UTC.
 */
const FUSO_SP = -3 * 3600 * 1000;

function quandoDoPedido(texto: string): string | null {
  const t = " " + String(texto || "").toLowerCase().normalize("NFC").replace(/\s+/g, " ") + " ";
  const agoraReal = new Date();
  // "agora" no relógio de São Paulo, lido com getUTC*
  const relogio = new Date(agoraReal.getTime() + FUSO_SP);
  const isoSP = (d: Date) => {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:00-03:00`;
  };
  const maisTarde = (ms: number) => isoSP(new Date(agoraReal.getTime() + ms + FUSO_SP));

  const daqui = t.match(/daqui\s+a\s+(\d{1,3})\s*(min|minuto|minutos|h|hora|horas|dia|dias)/);
  if (daqui) {
    const n = Number(daqui[1]);
    const mult = /dia/.test(daqui[2]) ? 864e5 : /min/.test(daqui[2]) ? 6e4 : 36e5;
    return maisTarde(n * mult);
  }
  const emN = t.match(/\bem\s+(\d{1,3})\s*(min|minuto|minutos|hora|horas)\b/);
  if (emN) return maisTarde(Number(emN[1]) * (/min/.test(emN[2]) ? 6e4 : 36e5));

  // hora explícita: "às 8", "as 08:30", "15h", "15:45"
  let hora = -1, minuto = 0;
  const comMarcador = t.match(/(?:[àa]s)\s+(\d{1,2})(?:[:h](\d{2}))?/);
  const comH = t.match(/\b(\d{1,2})h(\d{2})?\b/);
  const comDois = t.match(/\b(\d{1,2}):(\d{2})\b/);
  if (comMarcador) { hora = Number(comMarcador[1]); minuto = Number(comMarcador[2] ?? 0); }
  else if (comH) { hora = Number(comH[1]); minuto = Number(comH[2] ?? 0); }
  else if (comDois) { hora = Number(comDois[1]); minuto = Number(comDois[2]); }

  const dia = new Date(relogio.getTime());
  let temDia = false;
  if (/depois de amanh[ãa]/.test(t)) { dia.setUTCDate(dia.getUTCDate() + 2); temDia = true; }
  else if (/\bamanh[ãa]\b/.test(t)) { dia.setUTCDate(dia.getUTCDate() + 1); temDia = true; }
  else if (/\bhoje\b/.test(t)) { temDia = true; }
  else {
    const dias = ["domingo", "segunda", "ter[çc]a", "quarta", "quinta", "sexta", "s[áa]bado"];
    for (let i = 0; i < dias.length; i++) {
      if (new RegExp(`\\b${dias[i]}\\b`).test(t)) {
        let delta = (i - dia.getUTCDay() + 7) % 7;
        if (delta === 0) delta = 7;
        dia.setUTCDate(dia.getUTCDate() + delta);
        temDia = true;
        break;
      }
    }
  }
  const data = t.match(/\b(\d{1,2})[\/](\d{1,2})(?:[\/](\d{2,4}))?\b/);
  if (data) {
    const ano = data[3] ? Number(data[3].length === 2 ? "20" + data[3] : data[3]) : dia.getUTCFullYear();
    dia.setUTCFullYear(ano, Number(data[2]) - 1, Number(data[1]));
    temDia = true;
  } else {
    // "dia 12", "no dia 12", "todo dia 5": dia do mês, este mês ou o próximo se já passou
    const diaMes = t.match(/\bdia\s+(\d{1,2})\b/i);
    if (diaMes) {
      const alvo = Math.min(31, Math.max(1, Number(diaMes[1])));
      const agora = new Date(Date.UTC(dia.getUTCFullYear(), dia.getUTCMonth(), dia.getUTCDate()));
      let tentativa = new Date(Date.UTC(dia.getUTCFullYear(), dia.getUTCMonth(), alvo));
      if (Number.isNaN(tentativa.getTime())) tentativa = agora;
      // se o dia já passou neste mês (ou é hoje sem hora futura), usa o mês seguinte
      if (tentativa.getTime() < agora.getTime()) tentativa = new Date(Date.UTC(dia.getUTCFullYear(), dia.getUTCMonth() + 1, alvo));
      if (tentativa.getUTCDate() === alvo) {
        dia.setUTCFullYear(tentativa.getUTCFullYear(), tentativa.getUTCMonth(), tentativa.getUTCDate());
        temDia = true;
      }
    }
  }

  if (hora >= 0 && hora <= 23) {
    dia.setUTCHours(hora, Math.min(59, minuto), 0, 0);
    if (!temDia && dia.getTime() <= relogio.getTime()) dia.setUTCDate(dia.getUTCDate() + 1);
    return isoSP(dia);
  }
  if (temDia) { dia.setUTCHours(9, 0, 0, 0); return isoSP(dia); }
  return null;
}

/** Fala com a função lembretes como se fosse o próprio usuário. */
async function chamarLembretes(caminho: string, jwt: string | null, conta: string | null, corpo?: unknown, sinal?: AbortSignal | null) {
  const base = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const headers: Record<string, string> = { "content-type": "application/json", apikey: chave };
  if (jwt) headers.authorization = `Bearer ${jwt}`;
  else { headers.authorization = `Bearer ${chave}`; if (conta) headers["x-conta-id"] = conta; }
  const r = await fetch(`${base}/functions/v1/lembretes${caminho}`, {
    method: corpo === undefined ? "GET" : "POST",
    headers,
    ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
    signal: sinalComTimeout(sinal, 20000),
  });
  return await r.json().catch(() => ({ ok: false, error: "sem resposta do serviço de lembretes" }));
}


/** Chama a função devtool como o próprio usuário. */
async function chamarDevtool(jwt: string | null, conta: string | null, acao: string, texto: string, extra = "", sinal?: AbortSignal | null) {
  const base = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const headers: Record<string, string> = { "content-type": "application/json", apikey: chave };
  if (jwt) headers.authorization = `Bearer ${jwt}`;
  else { headers.authorization = `Bearer ${chave}`; if (conta) headers["x-conta-id"] = conta; }
  const r = await fetch(`${base}/functions/v1/devtool?acao=${encodeURIComponent(acao)}`, {
    method: "POST", headers, body: JSON.stringify({ texto, extra }),
    signal: sinalComTimeout(sinal, 30000),
  });
  return await r.json().catch(() => ({ ok: false, error: "sem resposta das ferramentas" }));
}

/** Extrai o que deve ser processado: bloco ```...```, texto entre aspas ou o resto do pedido. */
function trechoDoPedido(texto: string): string {
  const bloco = texto.match(/```[a-zA-Z]*\n?([\s\S]*?)```/);
  if (bloco) return bloco[1].trim();
  const crase = texto.match(/`([^`]{2,})`/);
  if (crase) return crase[1].trim();
  const aspas = texto.match(/[""]([\s\S]{2,}?)[""]/);
  if (aspas) return aspas[1].trim();
  return texto
    .replace(/^\s*(por favor[, ]*)?(me )?(formata|formatar|valida|validar|minifica|minificar|decodifica|decodificar|codifica|codificar|gera|gerar|cria|criar|explica|explicar|converte|converter|transforma|transformar|calcula|calcular|faz|fazer|l[eê]|mostra|mostrar)\b/i, "")
    .replace(/\b(o |esse |este |meu |minha )?(json|base64|hash|sha-?\d+|uuid|guid|jwt|token|epoch|timestamp|cron|hex|rgb|hsl|camel ?case|snake ?case|kebab ?case|pascal ?case|texto)\b/gi, " ")
    .replace(/\b(em|para|pra|de|do|da|com|no|na)\b/gi, " ")
    .replace(/[""\s]+/g, " ")
    .trim();
}

async function callTool(tool: DetectedTool, conta: string | null = null, jwt: string | null = null, plano: { tier: string; role: string } = { tier: "free", role: "user" }, sinal: AbortSignal | null = null) {
  // Cancelamento real: toda ferramenta recebe o sinal da execução combinado
  // com o timeout próprio; cancelar aborta o fetch em voo (não espera o
  // timeout) e nenhum provedor de reserva é tentado depois do cancelamento.
  lancarSeCancelado(sinal);
  if (tool.name === "devtool") {
    const p2 = tool.payload as Record<string, unknown>;
    const acao = String(p2?.acao ?? "");
    const texto = String(p2?.texto ?? "");
    const extra = String(p2?.extra ?? "");
    const r = await chamarDevtool(jwt, conta, acao, texto, extra, sinal);
    return { ...r, acao, pedido: p2?.pedido ?? "" };
  }

  if (tool.name === "lembrete") {
    const pedido = String((tool.payload as Record<string, unknown>)?.pedido ?? "").trim();
    const listar = Boolean((tool.payload as Record<string, unknown>)?.listar);
    if (listar) {
      const r = await chamarLembretes("?estado=abertos", jwt, conta, undefined, sinal);
      return { ok: r?.ok !== false, acao: "listar", lembretes: r?.lembretes ?? [], resumo: r?.resumo ?? {}, erro: r?.error };
    }
    const quando = quandoDoPedido(pedido);
    const titulo = String(pedido)
      .replace(/^(por favor[, ]*)?(me\s+)?(lembr(ar|a|e|ete)|avis(e|ar)|n[ãa]o\s+esque[cç]a)(\s+(de|que|para))?\s*/i, "")
      // \b não serve em "amanhã" (o acento não é letra para a regex do JS),
      // então o corte é pelo marcador de tempo seguido de espaço/fim
      .replace(/\s+(?:(?:[àa]s?|pelas?)\s*\d{1,2}(?:[:h]\d{2})?|amanh[ãa]|hoje|depois de amanh[ãa]|daqui\s+a\s+\d+\s*\w+|em\s+\d+\s*\w+|(?:domingo|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado)(?:-feira)?|\d{1,2}\s*(?:h|horas)\b|dia\s+\d{1,2}|\d{1,2}[\/]\d{1,2}(?:[\/]\d{2,4})?)(?=[\s,.;:]|$)[\s\S]*$/i, "")
      .replace(/\s+(?:dia|de|para|no|na|[àa]s?)\s*$/i, "")
      .replace(/[\s,;]+$/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    const r = await chamarLembretes("?acao=criar", jwt, conta, {
      titulo: titulo || pedido.slice(0, 140),
      detalhe: pedido.slice(0, 300),
      quando,
      origem: "chat",
    }, sinal);
    return { ok: Boolean(r?.ok), acao: "criar", lembrete: r?.lembrete ?? null, quando, erro: r?.error };
  }

  if (tool.name === "sandbox") {
    const base = Deno.env.get("SUPABASE_URL")!;
    const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    try {
      const resposta = await fetch(`${base}/functions/v1/sandbox?action=exec`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          apikey: chave,
          // repassa quem chamou (JWT do usuário); sem JWT, usa service role + conta
          authorization: jwt ? `Bearer ${jwt}` : `Bearer ${chave}`,
          "x-conta-id": String(conta ?? ""),
        },
        body: JSON.stringify({ cmd: String((tool.payload as any)?.cmd ?? ""), cwd: String((tool.payload as any)?.cwd ?? "") }),
        signal: sinalComTimeout(sinal, 120_000),
      });
      const dados = await resposta.json();
      return { ok: Boolean(dados?.ok), ...dados };
    } catch (e) {
      lancarSeCancelado(sinal);
      return { ok: false, erro: `sandbox falhou: ${String((e as Error)?.message ?? e).slice(0, 120)}` };
    }
  }
  if (tool.name === "habilidade") {
    const texto = String((tool.payload as any)?.texto ?? "");
    const base = Deno.env.get("SUPABASE_URL")!;
    const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    try {
      const resposta = await fetch(`${base}/functions/v1/skills`, {
        method: "POST",
        headers: { apikey: chave, authorization: `Bearer ${chave}`, "content-type": "application/json" },
        body: JSON.stringify({ texto }),
        signal: sinalComTimeout(sinal, 15000),
      });
      const dados = await resposta.json();
      return dados;
    } catch (e) {
      lancarSeCancelado(sinal);
      return { ok: false, erro: `biblioteca de habilidades indisponível: ${String((e as Error)?.message ?? e).slice(0, 80)}` };
    }
  }

  if (tool.name === "widget") {
    const pedido = String((tool.payload as any)?.pedido ?? "").toLowerCase();
    const tipo = /clima|temperatura|chuva/.test(pedido) ? "clima"
      : /not[ií]cia|manchete|jornal/.test(pedido) ? "noticias"
      : /github|reposit[oó]rio|repo/.test(pedido) ? "github"
      : /m[uú]sica|v[ií]deo|player|som/.test(pedido) ? "midia"
      : /status|servidor|sistema|monitor/.test(pedido) ? "status"
      : /gr[aá]fico|m[eé]trica|lat[eê]ncia/.test(pedido) ? "metricas"
      : "texto";
    return { ok: true, tipo, titulo: `Widget de ${tipo}`, pedido };
  }

  if (tool.name === "arquivo") {
    const pedido = String((tool.payload as any)?.pedido ?? "");
    const ext = (pedido.match(/\.(txt|md|csv|json|html)\b/i)?.[1] ?? "txt").toLowerCase();
    const nome = (pedido.match(/\b(?:arquivo|file)\s+([\w.-]+\.(?:txt|md|csv|json|html))/i)?.[1])
      ?? (pedido.match(/\b([\w-]+\.(?:txt|md|csv|json|html))\b/i)?.[1])
      ?? `skynet-${Date.now()}.${ext}`;
    const conteudo = pedido.replace(/^[\s\S]{0,60}?\bcom\b/i, "").trim() || pedido.trim();
    const mime = ext === "json" ? "application/json" : ext === "csv" ? "text/csv" : ext === "html" ? "text/html" : ext === "md" ? "text/markdown" : "text/plain";
    return { ok: true, nome, mime, conteudo: conteudo.slice(0, 20000), bytes: conteudo.length };
  }

  if (tool.name === "github") {
    const repo = String((tool.payload as any)?.repo ?? "").trim();
    if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, erro: "não identifiquei dono/repositório no pedido" };
    const cab = { "user-agent": "SKYNETbot", accept: "application/vnd.github+json" };
    const [info, commits] = await Promise.all([
      fetch(`https://api.github.com/repos/${repo}`, { headers: cab, signal: sinalComTimeout(sinal, 15000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch(`https://api.github.com/repos/${repo}/commits?per_page=8`, { headers: cab, signal: sinalComTimeout(sinal, 15000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    lancarSeCancelado(sinal);
    if (!info) return { ok: false, erro: `não consegui ler o repositório ${repo} (privado ou inexistente)` };
    return {
      ok: true,
      repo,
      descricao: info.description ?? "",
      estrelas: info.stargazers_count ?? 0,
      linguagem: info.language ?? "",
      atualizado: info.pushed_at ?? "",
      branch: info.default_branch ?? "main",
      commits: Array.isArray(commits) ? commits.map((c: any) => ({
        sha: String(c.sha ?? "").slice(0, 7),
        mensagem: String(c.commit?.message ?? "").split("\n")[0].slice(0, 110),
        autor: c.commit?.author?.name ?? "",
        quando: c.commit?.author?.date ?? "",
      })) : [],
    };
  }

  if (tool.name === "clima") {
    const cidade = String((tool.payload as any)?.cidade ?? "São Paulo");
    const r = await buscarClima(cidade, sinal);
    if (r.ok) return { ...r, cidade: r.cidade ?? cidade };
    // sem Open-Meteo, cai para o agente do Render (wttr.in)
  }

  if (tool.name === "print") {
    const r = await capturarTela(String(tool.payload?.url ?? "https://skynetchat-xi.vercel.app"), 1280, 800, sinal);
    return { ...r, pedido: tool.payload?.url ?? "" };
  }
  if (tool.name === "midia") {
    const r = await resolverMidia({
      consulta: String(tool.payload?.consulta ?? ""),
      provedor: String(tool.payload?.provedor ?? ""),
      url: String(tool.payload?.url ?? ""),
    }, sinal);
    return r;
  }
  if (tool.name === "crm") {
    const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
    const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!conta) return { ok: false, erro: "o CRM precisa de uma conta logada" };
    const acao = String(tool.payload?.acao ?? "resumo");
    const busca = String(tool.payload?.busca ?? "").trim();
    const caminho = acao === "buscar" && busca
      ? `crm?recurso=contatos&busca=${encodeURIComponent(busca)}`
      : "crm?recurso=painel";
    const r = await fetch(`${base}/functions/v1/${caminho}`, {
      headers: { Authorization: `Bearer ${chave}`, apikey: chave, "x-conta-id": String(conta) },
      signal: sinalComTimeout(sinal, 20000),
    });
    const corpo = await r.json().catch(() => null);
    if (!r.ok || !corpo?.ok) return { ok: false, erro: String(corpo?.error ?? `CRM respondeu ${r.status}`).slice(0, 160) };
    return { ok: true, acao, busca: busca || null, ...corpo };
  }
  if (tool.name === "mcp") {
    const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
    const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const ferramenta = String(tool.payload?.ferramenta ?? "skynet_status");
    const argumentos: Record<string, unknown> = {};
    const pedido = String(tool.payload?.pedido ?? "").trim();
    if (ferramenta === "skynet_perguntar" && pedido) argumentos.mensagem = pedido;
    const r = await fetch(`${base}/functions/v1/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${chave}`,
        apikey: chave,
        "x-conta-id": String(conta ?? ""),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: ferramenta, arguments: argumentos },
      }),
      signal: sinalComTimeout(sinal, 30000),
    });
    const corpo = await r.json().catch(() => null);
    const texto = corpo?.result?.content?.[0]?.text ?? corpo?.error?.message ?? "";
    if (!r.ok || corpo?.result?.isError) {
      return { ok: false, ferramenta, erro: String(texto || `MCP respondeu ${r.status}`).slice(0, 200) };
    }
    return { ok: true, ferramenta, texto, estruturado: corpo?.result?.structuredContent ?? null };
  }
  if (tool.name === "infra") {
    const r = await infraTudo(sinal);
    return r;
  }
  if (tool.name === "memoria") {
    const acao = String(tool.payload?.acao ?? "buscar");
    const dono = String(conta ?? "").trim();
    if (!dono) return { ok: false, erro: "sem conta na sessão para guardar memória" };
    const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
    const chaveServico = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const cab = {
      apikey: chaveServico,
      Authorization: `Bearer ${chaveServico}`,
      "Content-Type": "application/json",
    };
    try {
      if (acao === "salvar") {
        const texto = String(tool.payload?.texto ?? "").trim();
        if (texto.length < 4) return { ok: false, erro: "nada para guardar" };
        // Portão de escrita: segredo/dado sensível nunca vira memória
        // (acc_memory entra no prompt). Motivos só, sem ecoar o valor.
        const sensivel = detectarSensivel(texto);
        if (sensivel.sensivel) {
          return { ok: false, erro: `não guardo conteúdo sensível em memória (${sensivel.motivos.join(", ")})` };
        }
        const chave = "nota-" + texto.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 42);
        const r = await fetch(`${base}/rest/v1/acc_memory?on_conflict=account_id,chave`, {
          method: "POST",
          headers: { ...cab, Prefer: "resolution=merge-duplicates,return=representation" },
          body: JSON.stringify({ account_id: dono, chave, valor: texto.slice(0, 1000), tipo: "fato" }),
          signal: sinalComTimeout(sinal, 9000),
        });
        const corpo = await r.text();
        if (!r.ok) return { ok: false, erro: `banco recusou (${r.status}): ${corpo.slice(0, 120)}` };
        return { ok: true, acao: "salvar", chave, valor: texto.slice(0, 200) };
      }
      const brutoConsulta = String(tool.payload?.consulta ?? "").replace(/[%*,()]/g, " ").trim();
      // "o que você sabe sobre mim" é pergunta ampla: filtrar por essas palavras devolveria zero
      const ampla = /\b(o\s+que\s+(voc[eê]\s+)?sabe|minhas\s+mem[oó]rias|minha\s+mem[oó]ria|o\s+que\s+lembra|mem[oó]ria\s+de\s+longo\s+prazo|sobre\s+mim|lembra\s+de\s+mim)\b/i.test(brutoConsulta);
      const semRuido = brutoConsulta
        .replace(/\b(o|a|os|as|que|de|do|da|sobre|mim|voc[eê]|sabe|lembra|minhas?)\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60);
      const consulta = ampla || semRuido.length < 3 ? "" : semRuido;
      const filtro = consulta
        ? `&or=(chave.ilike.*${encodeURIComponent(consulta)}*,valor.ilike.*${encodeURIComponent(consulta)}*)`
        : "";
      const r = await fetch(
        `${base}/rest/v1/acc_memory?select=chave,valor,tipo,updated_at&account_id=eq.${dono}${filtro}&order=updated_at.desc&limit=30`,
        { headers: cab, signal: sinalComTimeout(sinal, 9000) },
      );
      if (!r.ok) return { ok: false, erro: `banco recusou (${r.status})` };
      const memoria = await r.json().catch(() => []);
      return {
        ok: true,
        acao: "buscar",
        consulta: consulta || null,
        memorias: Array.isArray(memoria) ? memoria : [],
      };
    } catch (e) {
      lancarSeCancelado(sinal);
      return { ok: false, erro: `memória indisponível: ${String((e as Error)?.message ?? e).slice(0, 100)}` };
    }
  }
  if (tool.name === "sistema") {
    const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
    const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const agente = (Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com").replace(/\/+$/, "");
    const site = Deno.env.get("SITE_URL") ?? "https://skynetchat-xi.vercel.app";
    const sonda = async (nome: string, url: string) => {
      const t0 = Date.now();
      try {
        const r = await fetch(url, { signal: sinalComTimeout(sinal, 9000), headers: { apikey: anon } });
        return { nome, ok: r.ok, status: r.status, ms: Date.now() - t0 };
      } catch (e) {
        return { nome, ok: false, erro: String(e).slice(0, 60), ms: Date.now() - t0 };
      }
    };
    const [statusFn, siteSonda, agenteSonda] = await Promise.all([
      fetch(`${base}/functions/v1/status`, { headers: { apikey: anon }, signal: sinalComTimeout(sinal, 12000) })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null),
      sonda("site", site),
      sonda("agente", `${agente}/health`),
    ]);
    return {
      ok: true,
      site: siteSonda,
      agente: agenteSonda,
      banco: statusFn?.banco ?? "sem resposta",
      integracoes: statusFn?.integracoes ?? [],
      funcoes: statusFn?.funcoes ?? [],
      numeros: statusFn?.numeros ?? {},
      chaves: statusFn?.chaves ?? {},
      verificado_em: new Date().toISOString(),
    };
  }
  if (tool.name === "navegar") {
    const alvo = String((tool.payload as Record<string, unknown>)?.url ?? "");
    if (alvo) return callTool({ name: "abrir", payload: { url: alvo } }, conta, jwt, plano, sinal);
    const consulta = String((tool.payload as Record<string, unknown>)?.consulta ?? "");
    const busca = await callTool({ name: "web_pesquisar", payload: { consulta } }, conta, jwt, plano, sinal);
    const primeira = Array.isArray((busca as Record<string, any>)?.resultados) ? (busca as Record<string, any>).resultados[0] : null;
    if (!primeira?.url) return { ok: false, erro: "nao achei site para abrir" };
    lancarSeCancelado(sinal); // não abre a fonte se cancelou durante a pesquisa
    const pagina = await callTool({ name: "abrir", payload: { url: primeira.url } }, conta, jwt, plano, sinal);
    return { ...(pagina as Record<string, unknown>), url: primeira.url, titulo: primeira.titulo ?? (pagina as any)?.titulo };
  }
  try {
    const agentTok = Deno.env.get("AGENT_TOKEN");
    const agentUrl = (Deno.env.get("AGENT_URL") ?? "https://skynet-agent.onrender.com").replace(/\/+$/, "");
    const res = await fetch(`${agentUrl}/tools/${tool.name}`, {
      method: "POST",
      // BUG antigo: dois "headers" no mesmo objeto — o segundo apagava o Authorization.
      headers: {
        "Content-Type": "application/json",
        ...(agentTok ? { Authorization: `Bearer ${agentTok}` } : {}),
        // plano real de quem pediu: o servidor recusa terminal/computer de
        // conta free mesmo com o token interno (defesa em profundidade)
        "x-skynet-tier": plano.tier,
        "x-skynet-role": plano.role,
      },
      body: JSON.stringify(tool.payload),
      signal: sinalComTimeout(sinal, 20000),
    });
    const corpo = await res.json().catch(() => null);
    if (!res.ok) {
      // Preserva o motivo real (ex.: "divisão por zero") e nomeia a
      // ferramenta certa — antes tudo virava "pesquisa indisponível".
      const motivo = String(corpo?.erro ?? corpo?.error ?? "").slice(0, 160);
      return { ok: false, error: motivo || `${rotuloFerramenta(tool.name)} indisponível agora` };
    }
    return corpo ?? { ok: false, error: `${rotuloFerramenta(tool.name)} indisponível agora` };
  } catch {
    lancarSeCancelado(sinal); // cancelado não vira "indisponível" nem segue o fluxo
    return { ok: false, error: `${rotuloFerramenta(tool.name)} indisponível agora` };
  }
}

function processToolResult(toolName: string, payload: Record<string, any>, data: any) {
  const fontes: { titulo: string; url: string }[] = [];
  let contextText = "";

  if (!data || !data.ok) {
    const motivo = String(data?.erro ?? data?.error ?? data?.mensagem ?? "sem resposta").slice(0, 200);
    return {
      fontes: [],
      contextText:
        `A ferramenta ${toolName} falhou e NÃO produziu resultado: ${motivo}. ` +
        `Explique o motivo ao usuário em uma frase, sem inventar dados, e ofereça uma alternativa.`,
    };
  }

  switch (toolName) {
    case "sistema": {
      const linhas = [
        `Site público: ${data.site?.ok ? "no ar" : "fora do ar"} (HTTP ${data.site?.status ?? data.site?.erro}, ${data.site?.ms}ms)`,
        `Servidor do agente (Render): ${data.agente?.ok ? "respondendo" : "sem resposta"} (${data.agente?.status ?? data.agente?.erro})`,
        `Banco: ${data.banco}`,
        `Integrações: ${(data.integracoes ?? []).map((i: any) => `${i.motor}=${i.ok ? "ok" : "falha"}`).join(", ") || "sem dados"}`,
        `Chaves configuradas: ${Object.entries(data.chaves ?? {}).map(([k, v]) => `${k}=${v ? "sim" : "não"}`).join(", ")}`,
        `Números: ${JSON.stringify(data.numeros ?? {})}`,
      ];
      fontes.push({ titulo: "Status do SKYNET (ao vivo)", url: `${Deno.env.get("SUPABASE_URL")}/functions/v1/status` });
      return { fontes, contextText: `DIAGNÓSTICO DO PRÓPRIO SKYNET AGORA (${data.verificado_em}):\n${linhas.join("\n")}` };
    }
    case "infra": {
      const linha = (nome: string, r: any) =>
        `${nome}: ${r?.ok ? "ok" : "falha"} · ${String(r?.resumo ?? "").replace(new RegExp("^" + nome + ":\\s*", "i"), "")}`;
      const linhas = [
        linha("Supabase", data.supabase),
        linha("Vercel", data.vercel),
        linha("Render", data.render),
        data.supabase?.detalhe?.banco
          ? `Banco: ${data.supabase.detalhe.banco.contas} contas, ${data.supabase.detalhe.banco.conversas} conversas, ${data.supabase.detalhe.banco.mensagens} mensagens, ${data.supabase.detalhe.banco.memorias} memórias`
          : "",
        data.supabase?.detalhe?.gerenciamento?.funcoes
          ? `Funções edge: ${data.supabase.detalhe.gerenciamento.funcoes.ativas} ativas de ${data.supabase.detalhe.gerenciamento.funcoes.total}`
          : "",
        data.vercel?.detalhe?.variaveis?.length
          ? `Variáveis da Vercel (somente nomes, ${data.vercel.detalhe.variaveis.length}): ${data.vercel.detalhe.variaveis.join(", ")}`
          : "",
        ...((data.render?.detalhe?.servicos ?? [])
          .filter((sv: any) => (sv?.logs?.length ?? 0) > 0)
          .map((sv: any) =>
            `Logs recentes do ${sv.nome} (${sv.erros_nos_logs ?? 0} com erro):\n` +
            sv.logs.slice(0, 6).map((t: string) => `  · ${t}`).join("\n")
          )),
        ...((data.render?.detalhe?.servicos ?? [])
          .filter((sv: any) => /agent/i.test(String(sv?.nome ?? "")) && (sv?.variaveis?.length ?? 0) > 0)
          .map((sv: any) => `Variáveis do worker ${sv.nome} (somente nomes, ${sv.variaveis.length}): ${sv.variaveis.join(", ")}`)),
        ...((data.render?.detalhe?.servicos ?? []).slice(0, 3).map((sv: any) =>
          `Render serviço ${sv.nome} (${sv.tipo ?? "?"}, ${sv.regiao ?? "?"})${sv.suspenso && sv.suspenso !== "not_suspended" ? " SUSPENSO" : ""}` +
          (sv.ultimo_deploy?.estado ? ` · último deploy ${sv.ultimo_deploy.estado}${sv.ultimo_deploy.quando ? " em " + String(sv.ultimo_deploy.quando).slice(0, 16).replace("T", " ") : ""}` : "") +
          (sv.variaveis?.length ? ` · ${sv.variaveis.length} variáveis: ${sv.variaveis.slice(0, 12).join(", ")}` : "")
        )),
      ].filter(Boolean);
      fontes.push({ titulo: "Supabase (projeto)", url: "https://supabase.com/dashboard/project/rkgwhhtenfozdwzpvxjj" });
      return {
        fontes,
        contextText: `INFRAESTRUTURA DO SKYNET CONSULTADA AO VIVO (${new Date().toISOString()}):\n${linhas.join("\n")}`,
      };
    }
    case "memoria": {
      if (data.acao === "salvar") {
        contextText = `MEMÓRIA: guardei o fato "${data.valor ?? ""}" com a chave ${data.chave ?? "?"}. Confirme ao usuário em uma frase.`;
      } else {
        const lista = (data.memorias ?? []).map((m: any) => `- ${m.chave}: ${m.valor}`);
        contextText = lista.length
          ? `MEMÓRIAS GUARDADAS DESTE USUÁRIO:\n${lista.join("\n")}`
          : data.consulta
            ? `MEMÓRIA: nada guardado com "${data.consulta}". Diga isso ao usuário e ofereça guardar.`
            : "MEMÓRIA: nenhuma memória guardada ainda para este usuário.";
      }
      break;
    }
    case "web_pesquisar": {
      const resultados = Array.isArray(data.resultados) ? data.resultados : [];
      const items: string[] = [];
      for (const r of resultados.slice(0, 5)) {
        if (r.titulo && r.url) {
          fontes.push({ titulo: r.titulo, url: r.url });
        }
        items.push(`- Título: ${r.titulo}\n  URL: ${r.url}\n  Trecho: ${r.trecho || ""}\n  Data: ${r.quando || ""}`);
      }
      contextText = `Resultados da Busca Web para "${data.consulta || payload.consulta || ""}":\n${items.join("\n")}`;
      break;
    }
    case "abrir": {
      if (data.url) {
        fontes.push({ titulo: data.titulo || data.url, url: data.url });
      }
      contextText = `Conteúdo extraído da URL ${data.url || payload.url}:\nTítulo: ${data.titulo || ""}\nTexto: ${(data.texto || "").slice(0, 1500)}`;
      break;
    }
    case "moeda": {
      const de = data.de || payload.de || "USD";
      const para = data.para || payload.para || "BRL";
      fontes.push({ titulo: `Cotação ${de}/${para} (AwesomeAPI)`, url: "https://economia.awesomeapi.com.br" });
      contextText = `Cotação de ${de} para ${para}: 1 ${de} = ${data.resultado ?? data.taxa} ${para} (Atualizado em: ${data.atualizado || new Date().toISOString()})`;
      break;
    }
    case "github": {
      const commits = Array.isArray(data.commits) ? data.commits : [];
      if (data.ok) {
        fontes.push({ titulo: `GitHub ${data.repo}`, url: `https://github.com/${data.repo}` });
        contextText = `Repositório ${data.repo}: ${data.descricao || "sem descrição"} · ${data.estrelas} estrelas · linguagem ${data.linguagem || "?"} · branch ${data.branch} · atualizado ${String(data.atualizado).slice(0, 10)}.\nÚltimos commits:\n` +
          commits.map((c: any) => `- ${c.sha} ${c.mensagem} (${c.autor}, ${String(c.quando).slice(0, 10)})`).join("\n");
      } else contextText = `GitHub: ${data.erro ?? "sem dados"}`;
      break;
    }
    case "clima": {
      const cidade = data.cidade || payload.cidade || "São Paulo";
      fontes.push({ titulo: `Previsão do Tempo em ${cidade} (wttr.in)`, url: `https://wttr.in/${encodeURIComponent(cidade)}` });
      contextText = `Clima atual em ${cidade}: Temperatura ${data.temperatura_c}°C, Sensação térmica ${data.sensacao_c}°C, Umidade ${data.umidade}%, Vento ${data.vento_kmh} km/h, Condição: ${data.descricao}`;
      break;
    }
    case "hora": {
      fontes.push({ titulo: "Horário Oficial (Time.is)", url: "https://time.is" });
      contextText = `Data e Hora Atual: ${data.sao_paulo || ""} (Horário de Brasília) / UTC: ${data.iso_utc || ""}`;
      break;
    }
    case "imagem": {
      const url = String(data.url ?? data.imagem ?? data.data_url ?? data.dataUrl ?? "");
      if (url && !url.startsWith("data:")) fontes.push({ titulo: "Imagem gerada pelo SKYNET", url });
      contextText = `A imagem pedida ("${payload.prompt ?? ""}") foi gerada com sucesso e ja apareceu na tela do usuario. Responda em UMA frase curta, em portugues, dizendo o que foi gerado. Nunca cole URL, base64 nem JSON na resposta.`;
      break;
    }
    case "calcular": {
      fontes.push({ titulo: "Calculadora Skynet", url: "https://skynet-agent.onrender.com/tools/calcular" });
      contextText = `Resultado do cálculo de "${data.expressao || payload.expressao}": ${data.resultado}`;
      break;
    }
    case "habilidade": {
      const detalhe = String(data?.detalhe ?? "").trim();
      const bruto = data?.resultado ?? null;
      contextText = data?.ok
        ? `HABILIDADE "${data?.nome ?? data?.skill}" (pacote ${data?.pacote}) executada com sucesso. Resultado: ${detalhe || JSON.stringify(bruto)?.slice(0, 400)}. Responda usando exatamente esse resultado, sem recalcular.`
        : `A biblioteca de habilidades não respondeu a esse pedido (${String(data?.erro ?? "sem correspondência")}). Se for uma conta simples, resolva diretamente; senão diga o que faltou.`;
      break;
    }
    case "terminal": {
      const cmd = String(payload?.cmd ?? payload?.comando ?? "").trim();
      const saida = String(data.saida ?? "").trim();
      const erroSaida = String(data.erro_saida ?? "").trim();
      contextText = `COMANDO REAL EXECUTADO NO SERVIDOR: ${cmd}\nSAÍDA:
${saida.slice(0, 1500) || "(vazia)"}` +
        (erroSaida ? `\nSTDERR:
${erroSaida.slice(0, 400)}` : "") +
        `\nREQUISITO OBRIGATÓRIO: responda usando exatamente essa saída. Não recalcule, não invente outro valor.`;
      break;
    }
    case "crm": {
      const m = data.metricas ?? {};
      const linhas: string[] = [
        `Pipeline aberto: ${Number(m.pipeline ?? 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 })}`,
        `Ponderado: ${Number(m.ponderado ?? 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 })} · ticket médio ${Number(m.ticket_medio ?? 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 })}`,
        `Ganho acumulado: ${Number(m.ganho_total ?? 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 })} · conversão ${m.conversao ?? 0}%`,
        `Contatos: ${m.contatos ?? 0} (${m.novos_7d ?? 0} novos em 7 dias) · atividades hoje ${m.atividades_hoje ?? 0} · atrasadas ${m.atividades_atrasadas ?? 0}`,
      ];
      if (Array.isArray(data.por_etapa)) linhas.push(`Por etapa: ${data.por_etapa.map((e: any) => `${e.etapa}=${e.quantidade}`).join(", ")}`);
      if (Array.isArray(data.contatos) && data.contatos.length) {
        linhas.push(`Contatos: ${data.contatos.slice(0, 8).map((c: any) => `${c.nome}${c.empresa ? ` (${c.empresa})` : ""}`).join("; ")}`);
      }
      if (Array.isArray(data.negocios) && data.negocios.length) {
        linhas.push(`Negócios: ${data.negocios.slice(0, 8).map((n: any) => `${n.titulo} [${n.etapa}] ${Number(n.valor ?? 0).toLocaleString("pt-BR")}`).join("; ")}`);
      }
      contextText = `CRM DO SKYNET (dados reais da conta):\n${linhas.join("\n")}\nREQUISITO: use esses números exatamente; não invente contatos nem valores.`;
      break;
    }
    case "mcp": {
      contextText = `RESULTADO REAL DA FERRAMENTA MCP ${data.ferramenta ?? ""}:\n${String(data.texto ?? "").slice(0, 1500)}` +
        `\nREQUISITO: use esse resultado como está, sem inventar.`;
      break;
    }
    case "devtool": {
      const r = data as Record<string, unknown>;
      const semBruto = Object.fromEntries(Object.entries(r).filter(([k]) => !["pedido"].includes(k)));
      contextText = r.ok
        ? `RESULTADO DA FERRAMENTA ${String(r.acao).toUpperCase()}:\n${JSON.stringify(semBruto, null, 2).slice(0, 2600)}\nResponda em português, curto, mostrando o resultado principal (sem repetir o JSON inteiro quando for grande).`
        : `A ferramenta ${String(r.acao)} falhou: ${String(r.error ?? "erro desconhecido")}. Explique em uma frase o que faltou.`;
      break;
    }
    case "lembrete": {
      const l = (data.lembrete ?? {}) as Record<string, any>;
      if (data.acao === "listar") {
        const lista = (data.lembretes ?? []) as Record<string, any>[];
        contextText = lista.length
          ? `LEMBRETES ABERTOS (${lista.length}):\n${lista.map((x) => `- ${x.titulo}${x.quando ? ` · ${new Date(x.quando).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}` : " · sem data"}`).join("\n")}`
          : "Nenhum lembrete em aberto.";
      } else {
        contextText = l?.id
          ? `LEMBRETE SALVO: "${l.titulo}"${l.quando ? ` para ${new Date(l.quando).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}` : ""}. Ele já está no painel de lembretes.`
          : `Não consegui salvar o lembrete: ${data.erro ?? "motivo desconhecido"}`;
      }
      break;
    }
    case "sandbox": {
      const saida = String(data.saida ?? "").slice(0, 4000) || "(sem saída)";
      contextText = `SAÍDA REAL DO SANDBOX ISOLADO (pasta da conta, cwd "/${data.cwd ?? ""}"). ` +
        `Reproduza estes dados exatamente como estão e não invente nada:\n${saida}`;
      break;
    }
    default: {
      contextText = `Resultado da ferramenta ${toolName}: ${JSON.stringify(data)}`;
    }
  }

  return { fontes, contextText };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "Método não suportado." }, 405);

  // Manutenção imposta no servidor ANTES de quota/stream/modelo:
  // não-admin recebe 503+Retry-After sem gastar cota; admin passa
  // (break-glass). Estado não medido = fail-open (não bloqueia).
  const bloqueioManut = await guardManutencao(req, { cors: CORS });
  if (bloqueioManut) return bloqueioManut;

  const svc = service();
  const inicioRequisicao = Date.now();
  // Cancelamento ponta a ponta: UM controlador por execução. O cliente
  // desconectar (req.signal) ou cancelar o stream aborta este controlador,
  // e o sinal dele vai para ferramentas, fontes, hedge, fallback e
  // persistência — antes o cancelamento só existia na fase do hedge e
  // ferramenta/resposta direta seguiam (e entregavam) depois de cancelar.
  const ctrlExecucao = new AbortController();
  const sinalExecucao = ctrlExecucao.signal;
  ligarSinal(ctrlExecucao, req.signal);
  const respostaCancelado = () =>
    json({ ok: false, codigo: "cancelado", error: "Execução cancelada." }, 499);
  // correlação: header já vale aqui; o corpo (execucaoId) é resolvido abaixo
  let execucaoId = resolverExecucaoId(req.headers).id;
  let authUserIdObs: string | null = null;
  // accounts.id vinculada ao JWT (accounts.auth_user_id): prova de vínculo
  // p/ a identidade única — sem ela, JWT de A não acompanha x-session de B.
  let contaDoJwtId: string | null = null;

  // ---- corpo ANTES de identidade/cota: JSON inválido, mensagem vazia ou
  // longa demais respondem 400 sem queimar cota diária nem limite anônimo
  // (antes a cota era consumida antes de ler o corpo).
  let body: {
    conversationId?: string; content?: string; model?: string; modo?: string;
    continuar?: string; execucaoId?: string;
    anexos?: unknown;
    ferramenta?: unknown;
    agente?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "Corpo inválido." }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ ok: false, error: "Corpo inválido." }, 400);
  }
  const content = String(body.content ?? "")
    .replace(/\n*\[orienta[cç][oõ]es do painel\][\s\S]*$/i, "")
    .trim();
  const { anexos, recusados: anexosRecusados } = normalizarAnexos(body.anexos);
  if (!content && !anexos.length) return json({ ok: false, error: "Mensagem vazia." }, 400);
  if (content.length > 4000) return json({ ok: false, error: "Mensagem longa demais (máx. 4000 caracteres)." }, 400);
  const agenteEscolhido = normalizarAgente(body.agente);
  const forcada = ferramentaForcada(body.ferramenta, content);
  const execucaoCliente = chaveValida(body.execucaoId) ? body.execucaoId : null;
  if (execucaoCliente) execucaoId = execucaoCliente;

  // ---- autenticação (opcional: modo anônimo) ----
  // Identidade canônica: donoCanonico = accounts.id quando há conta
  // vinculada (qualquer login), senão o uid do Auth. donosPermissao traz
  // os dois ids p/ leitura dupla das políticas/pedidos já gravados —
  // "bloqueado" vale nos dois logins e pedido de um login decide no outro.
  // userId/contaId mantêm o namespace histórico de conversas.
  let userId: string | null = null;
  let contaId: string | null = null;
  let donoCanonico: string | null = null;
  let donosPermissao: string[] = [];
  let nickname: string | null = null;
  let papel: "dev" | "user" = "user";
  let tierConta = "free";
  let roleConta = "user";
  let cotaDia: { usado: number; limite: number } | null = null;
  let cotaPendente: { chave: string; tier: string; plano: string } | null = null;
  const authHeader = req.headers.get("Authorization") ?? "";
  let jwtDoUsuario = /^Bearer\s+ey/i.test(authHeader) ? authHeader.slice(7) : null;
  // ADM por e-mail VERIFICADO em ADMIN_EMAILS vale no chat igual às outras
  // funções (acessoAvancado); antes o chat tratava esse ADM como free.
  const ehEmailAdmin = (email: unknown, verificado: unknown) =>
    verificado === true && typeof email === "string" &&
    emailsAdmin().includes(email.trim().toLowerCase());
  let emailAdminJwt = false;
  let contaVinculadaJwt: string | null = null;
  if (authHeader.startsWith("Bearer ") && authHeader.length > 30) {
    const { data } = await svc.auth.getUser(authHeader.slice(7));
    userId = data?.user?.id ?? null;
    authUserIdObs = userId;
    const meta: any = data?.user ?? {};
    const papelBruto = String(meta?.app_metadata?.role ?? "").toLowerCase();
    if (["admin", "dev", "owner", "dono"].includes(papelBruto)) papel = "dev";
    emailAdminJwt = ehEmailAdmin(data?.user?.email, Boolean((data?.user as any)?.email_confirmed_at));
    const nick = data?.user?.user_metadata?.nickname;
    if (typeof nick === "string" && nick.trim()) nickname = nick.trim().slice(0, 40);
    if (userId) {
      const donoJwt = await contaPorAuthUserId(userId).catch(() => null);
      contaDoJwtId = donoJwt?.id ?? null;
      // Conta bloqueada não conversa nem como "dev" (app_metadata) nem
      // caindo para anônimo. Com x-session presente, quem manda é a
      // sessão opaca (contaDaSessao já recusa conta bloqueada).
      if (donoJwt?.bloqueada && !req.headers.get("x-session")) {
        return json({ ok: false, error: "Esta conta está bloqueada." }, 403);
      }
      if (donoJwt && !jwtAceitoParaConta(authHeader.slice(7).trim(), donoJwt.sessionsInvalidatedAt)) {
        userId = null;
        authUserIdObs = null;
        contaDoJwtId = null;
        papel = "user";
        emailAdminJwt = false;
        nickname = null;
      } else if (donoJwt) {
        contaVinculadaJwt = donoJwt.id;
      }
    }
  }

  // ---- sessão do login por código secreto ----
  const conta = await contaDaSessao(req);
  if (conta) {
    contaVinculadaJwt = conta.id;
    contaId = conta.id;
    userId = conta.id;
    // identidade única também no apelido: sem nickname na conta da sessão,
    // não herda o do JWT (pode ser de outra pessoa no mesmo pedido).
    nickname = conta.nickname ?? null;
    donoCanonico = conta.id;
    // JWT de OUTRA pessoa no mesmo pedido não empresta memória/permissão:
    // com x-session, só o uid vinculado a ESTA conta conta como o mesmo dono.
    if (authUserIdObs && conta.auth_user_id && authUserIdObs !== conta.auth_user_id) {
      authUserIdObs = null;
      emailAdminJwt = false;
      jwtDoUsuario = null;
    }
    if (!authUserIdObs && conta.auth_user_id) authUserIdObs = conta.auth_user_id;
    donosPermissao = [conta.id, authUserIdObs ?? ""].filter(Boolean);
    papel = ["admin", "dev", "owner", "dono"].includes(String(conta.role ?? "").toLowerCase()) ? "dev" : "user";
    tierConta = conta.role === "admin" ? "admin" : conta.tier;
    roleConta = conta.role ?? "user";
    if (ehEmailAdmin(conta.recovery_email, conta.recovery_email_verified)) {
      papel = "dev"; tierConta = "admin"; roleConta = "admin";
    }
    cotaPendente = { chave: conta.id, tier: tierConta, plano: conta.tier };
  } else if (userId) {
    // Login por e-mail: cota/permissão da conta vinculada quando existe;
    // sem linha em accounts, a chave histórica é o uid do Auth.
    const dono = await contaPorAuthUserId(userId).catch(() => null);
    if (dono?.bloqueada) return json({ ok: false, error: "Esta conta está bloqueada." }, 403);
    contaVinculadaJwt = dono?.id ?? contaVinculadaJwt;
    donoCanonico = dono?.id ?? userId;
    donosPermissao = [donoCanonico, userId].filter((v, i, a) => a.indexOf(v) === i);
    tierConta = dono ? (dono.role === "admin" ? "admin" : dono.tier) : "free";
    if (dono?.role) roleConta = dono.role;
    if (["admin", "dev", "owner", "dono"].includes(String(dono?.role ?? "").toLowerCase())) papel = "dev";
    if (emailAdminJwt) { papel = "dev"; tierConta = "admin"; roleConta = "admin"; }
    cotaPendente = { chave: dono?.id ?? userId, tier: tierConta, plano: dono?.tier ?? "free" };
  }

  // ---- chamada interna (api/mcp/automações): conta assinada pelo service role ----
  const chaveServico = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const chamadaInterna = chaveServico.length > 20 && authHeader === `Bearer ${chaveServico}`;
  const contaDoHeader = chamadaInterna ? (req.headers.get("x-conta-id") ?? "").trim() : "";
  const authDoHeader = chamadaInterna ? (req.headers.get("x-auth-user-id") ?? "").trim() : "";
  if (!conta && contaDoHeader) {
    const { data: c } = await svc
      .from("accounts")
      .select("id, tier, role, nickname, blocked, recovery_email, recovery_email_verified, auth_user_id")
      .eq("id", contaDoHeader)
      .maybeSingle();
    if (c && !c.blocked) {
      contaId = c.id;
      userId = c.id;
      donoCanonico = c.id;
      authUserIdObs = (c as any).auth_user_id ?? null;
      donosPermissao = [c.id, authUserIdObs ?? ""].filter(Boolean);
      if (["admin", "dev", "owner", "dono"].includes(String(c.role ?? "").toLowerCase())) papel = "dev";
      tierConta = c.role === "admin" ? "admin" : (c.tier ?? "free");
      roleConta = c.role ?? "user";
      if (ehEmailAdmin((c as any).recovery_email, (c as any).recovery_email_verified)) {
        papel = "dev"; tierConta = "admin"; roleConta = "admin";
      }
      if (c.nickname) nickname = c.nickname;
      cotaPendente = { chave: c.id, tier: tierConta, plano: c.tier ?? "free" };
    }
  } else if (!conta && !userId && authDoHeader) {
    // Automação de dono só-e-mail (sem accounts): executa como o dono,
    // com cota/memória dele — nunca como visitante anônimo.
    const dono = await contaPorAuthUserId(authDoHeader).catch(() => null);
    if (dono?.bloqueada) return json({ ok: false, error: "Esta conta está bloqueada." }, 403);
    userId = authDoHeader;
    authUserIdObs = authDoHeader;
    donoCanonico = dono?.id ?? authDoHeader;
    donosPermissao = [donoCanonico, authDoHeader].filter((v, i, a) => a.indexOf(v) === i);
    tierConta = dono ? (dono.role === "admin" ? "admin" : dono.tier) : "free";
    roleConta = dono?.role ?? "user";
    if (["admin", "dev", "owner", "dono"].includes(String(dono?.role ?? "").toLowerCase())) papel = "dev";
    cotaPendente = { chave: dono?.id ?? authDoHeader, tier: tierConta, plano: dono?.tier ?? "free" };
  }

  // Chamada interna assinada: authUserIdObs veio de accounts.auth_user_id
  // da própria conta (ou x-auth-user-id validado) — vínculo comprovado.
  if (chamadaInterna && contaId && authUserIdObs) contaDoJwtId = contaId;
  // ---- identidade única (P0 memória): JWT de A + x-session/interna de B
  // nunca misturam. Havendo conta, ela manda; o uid do JWT só acompanha
  // com vínculo comprovado (contaDoJwtId === contaId). Sem isso,
  // authUserIdObs é descartado ANTES de qualquer leitura/gravação de
  // memoria_itens, agent_activity_events e uso_modelos (todos usam o par
  // authUserIdObs/contaId) — nada de user_id=A + account_id=B.
  {
    const dono = donoUnicoMemoria({
      jwtAuthUserId: authUserIdObs,
      contaId,
      contaDoJwtId,
    });
    if (dono.jwtDescartado) {
      registrarLog({
        servico: "chat", evento: "jwt_descartado_identidade_unica",
        execucaoId, nivel: "warn",
      });
      emailAdminJwt = false;
      // o token em si também sai: ferramenta (lembretes/devtool) não
      // pode agir como A dentro da sessão de B.
      jwtDoUsuario = null;
    }
    authUserIdObs = dono.authUserId;
    // JWT solo NÃO ganha contaId aqui de propósito: contaId decide a
    // coluna dona da conversa (account_id x user_id) e o match_memories;
    // unificar o dono canônico entre logins é o P1-4, com backfill —
    // este P0 só impede a mistura de donos diferentes.
  }

  // Computador/Codex: só PRO/dev/admin (free = cota 0, _shared/plano.ts).
  const avancadoLiberado = papel === "dev" || podeAvancado({ tier: tierConta, role: roleConta });

  // ---- idempotência escopada e persistida (antes da cota) ----
  // Memória do isolate = trava rápida; chat_execucoes = garantia entre
  // instâncias. Chave no banco é hash(dono|execucaoId): mesmo id de outra
  // conta não colide, e o id cru do cliente não vira chave global.
  let chaveExecucaoBanco: string | null = null;
  const escopoMemoria = execucaoCliente
    ? `${donoCanonico ?? "anon:" + ipDe(req)}:${execucaoCliente}` : null;
  const liberarExecucao = () => {
    if (escopoMemoria) EXECUCOES.liberar(escopoMemoria);
    if (chaveExecucaoBanco) {
      const chave = chaveExecucaoBanco;
      chaveExecucaoBanco = null;
      segundoPlano(Promise.resolve(
        svc.from("chat_execucoes").delete().eq("execucao_id", chave).eq("estado", "em_andamento"),
      ).then(() => {}, () => {}));
    }
  };
  const concluirExecucao = () => {
    if (escopoMemoria) EXECUCOES.concluir(escopoMemoria);
    if (chaveExecucaoBanco) {
      const chave = chaveExecucaoBanco;
      segundoPlano(Promise.resolve(
        svc.from("chat_execucoes")
          .update({ estado: "concluido", atualizado_em: new Date().toISOString() })
          .eq("execucao_id", chave),
      ).then(() => {}, () => {}));
    }
  };
  if (execucaoCliente && escopoMemoria) {
    if (!EXECUCOES.reservar(escopoMemoria)) {
      return json({ ok: false, duplicado: true, error: "Esta mensagem já está sendo processada." }, 409);
    }
    try {
      const bruto = `${donoCanonico ?? "anon:" + ipDe(req)}|${execucaoCliente}`;
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bruto));
      chaveExecucaoBanco = Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, "0")).join("");
      await svc.from("chat_execucoes").delete()
        .eq("execucao_id", chaveExecucaoBanco).lt("expira_em", new Date().toISOString());
      const linhaExec: Record<string, unknown> = {
        execucao_id: chaveExecucaoBanco,
        user_id: authUserIdObs,
        conversa_id: /^[0-9a-f-]{36}$/i.test(String(body.conversationId ?? ""))
          ? body.conversationId : null,
        estado: "em_andamento",
        expira_em: new Date(Date.now() + 10 * 60_000).toISOString(),
        origem: "chat",
      };
      let { error: erroExec } = await svc.from("chat_execucoes")
        .insert({ ...linhaExec, account_id: contaId ?? contaVinculadaJwt });
      if (erroExec && /account_id|origem/.test(erroExec.message)) {
        // migration de account_id ainda não aplicada: reserva sem a coluna
        ({ error: erroExec } = await svc.from("chat_execucoes").insert(linhaExec));
      }
      if (erroExec) {
        chaveExecucaoBanco = null;
        if ((erroExec as any).code === "23505") {
          EXECUCOES.liberar(escopoMemoria);
          return json({ ok: false, duplicado: true, error: "Esta mensagem já está sendo processada." }, 409);
        }
        // Tabela indisponível não derruba o chat: fica a trava de memória
        // (declarado no log, sem fingir garantia entre instâncias).
        console.error("[chat] idempotência no banco indisponível", erroExec.message);
      }
    } catch (e) {
      chaveExecucaoBanco = null;
      console.error("[chat] idempotência no banco falhou", (e as Error).message);
    }
  }
  if (sinalExecucao.aborted) {
    liberarExecucao();
    return respostaCancelado();
  }
  const inicioExecucao = Date.now();
  registrarLog({
    servico: "chat", evento: "inicio", execucaoId,
    autenticado: Boolean(userId || contaId), conteudo_chars: content.length,
  });

  // ---- cota diária: uma vez, depois de validar e deduplicar ----
  if (cotaPendente && papel !== "dev") {
    const uso = await consumirMensagem(cotaPendente.chave, cotaPendente.tier);
    cotaDia = { usado: uso.usado, limite: uso.limite };
    if (!uso.pode) {
      liberarExecucao();
      return json({
        ok: false,
        cota: cotaDia,
        error: `Você usou as ${uso.limite} mensagens de hoje do plano ${cotaPendente.plano}. Amanhã libera de novo` +
          (cotaPendente.plano === "free" ? " ou ative o PRO para conversar sem esperar." : "."),
      }, 429);
    }
  } else if (cotaPendente) {
    cotaDia = { usado: 0, limite: 0 };
  }

  // ---- visitante sem conta: limite por IP (depois da validação) ----
  if (!conta && !userId) {
    if (!(await liberar("chat-anon:" + ipDe(req), ANON_LIMIT, "hour"))) {
      liberarExecucao();
      return respostaLimite();
    }
    const ip = ipDe(req);
    const { error: insErr } = await svc.from("anon_requests").insert({ ip });
    if (insErr) {
      liberarExecucao();
      return json({ ok: false, error: "Falha ao registrar requisição." }, 500);
    }
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { count } = await svc
      .from("anon_requests")
      .select("id", { count: "exact", head: true })
      .eq("ip", ip)
      .gte("created_at", since);
    if ((count ?? 0) > ANON_LIMIT) {
      liberarExecucao();
      return json({
        ok: false,
        error: `Limite de ${ANON_LIMIT} mensagens por hora atingido no modo anônimo. Crie uma conta gratuita (40 mensagens por dia).`,
      }, 429);
    }
  }

  // ---- provedor de IA configurado? (antes de qualquer persistência) ----
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) {
    liberarExecucao();
    return json({
      ok: false,
      configured: false,
      error: "IA ainda não configurada: defina OPENAI_API_KEY nos secrets desta função (Dashboard → Edge Functions → chat → Secrets).",
    }, 503);
  }
  const baseUrl = (Deno.env.get("OPENAI_BASE_URL") ?? "https://api.openai.com/v1").replace(/\/+$/, "");

  // ---- ROTEADOR AUTOMÁTICO (em paralelo com o resto: latência importa) ----
  // O cliente pede "auto" (ou "melhor", ou um id). O servidor monta a fila com base
  // em saúde, latência e prioridade; se o primeiro falhar ou demorar, o próximo assume.
  // ferramenta em jogo = precisa acertar o conteúdo real, então nada de tier rápido
  // Atalho do composer manda ferramenta de verdade (allowlist), e o agente
  // Pesquisador sempre pesquisa: ambos entram na MESMA fila de execução
  // (permissões/RBAC idênticos aos da detecção por texto).
  const forcadaDoAgente = !forcada && agenteEscolhido === "pesquisador" && content
    ? { name: "web_pesquisar", payload: { consulta: content.slice(0, 160) } }
    : null;
  const ferramentasPrevistas = mesclarFerramentas(forcada ?? forcadaDoAgente, detectTools(content));
  // Agent Core: classifica a intenção e monta o plano conforme o modo.
  // No automático valem as heurísticas de sempre (curto→rápido, ferramenta/
  // longo→forte); leve/máximo são decididos pelo orçamento do modo no router.
  const plano = planejar(content, {
    modo: body.modo,
    ferramentasDetectadas: ferramentasPrevistas.map((f) => f.name),
    agente: agenteEscolhido,
    comImagem: temImagem(anexos),
  });
  const rotaP = pickChain(svc, body.model, {
    // pedido curto e sem ferramenta não precisa do modelo mais forte: começa pelo rápido
    rapido: content.length <= 180 && ferramentasPrevistas.length === 0,
    // pedido com ferramenta precisa sintetizar conteúdo real: modelo leve erra o formato
    forte: ferramentasPrevistas.length > 0 || content.length > 400 || temImagem(anexos),
    modo: plano.modo,
    complexidade: plano.classificacao.complexidade,
    // imagem anexada NUNCA vai para modelo sem visão declarado
    ...(temImagem(anexos) ? { requisitos: { visao: true } } : {}),
  });

  // ---- memória vetorial: só vale a pena em pedido com contexto ----
  // Dispara JÁ, em paralelo com a rota/conversa/histórico, com teto de 1,5s:
  // embedding lento nunca mais segura a primeira palavra da resposta.
  const embedModel = Deno.env.get("SKYNET_EMBEDDING_MODEL") ?? "text-embedding-3-small";
  const buscaVetorial: Promise<number[] | null> = content.length >= 40
    ? (async (): Promise<number[] | null> => {
      try {
        const embRes = await fetch(`${baseUrl}/embeddings`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: embedModel, input: content.slice(0, 2000) }),
          signal: sinalComTimeout(sinalExecucao, 1500),
        });
        const embData = await embRes.json().catch(() => null);
        if (embRes.ok && Array.isArray(embData?.data?.[0]?.embedding)) return embData.data[0].embedding;
      } catch { /* memória é opcional — o chat continua sem ela */ }
      return null;
    })()
    : Promise.resolve(null);

  const rota = await rotaP;
  if (sinalExecucao.aborted) {
    liberarExecucao();
    return respostaCancelado();
  }
  if (!rota.fila.length) {
    liberarExecucao();
    return json({
      ok: false,
      configured: false,
      error: "Nenhum modelo disponível: configure OPENAI_API_KEY (ou SKYNET_PROVIDERS/SKYNET_CATALOG).",
    }, 503);
  }
  const fila = rota.fila;
  const model = (body.model ?? "auto").trim() || "auto";

  // ---- conversa (persistência apenas para usuários logados) ----
  let convId: string | null = body.conversationId ?? null;
  if (contaId) {
    if (convId) {
      const { data: conv } = await svc
        .from("conversations")
        .select("id")
        .eq("id", convId)
        .eq("account_id", contaId)
        .maybeSingle();
      if (!conv) convId = null; // conversa de outra conta/antiga: começa uma nova
    }
    if (!convId) {
      convId = crypto.randomUUID();
      const { error: cErr } = await svc
        .from("conversations")
        .insert({ id: convId, account_id: contaId, title: tituloComAnexos(content, anexos) });
      if (cErr) return json({ ok: false, error: "Falha ao criar conversa." }, 500);
    }
  } else if (userId && convId) {
    const { data: conv } = await svc
      .from("conversations")
      .select("id")
      .eq("id", convId)
      .eq("user_id", userId)
      .maybeSingle();
    if (!conv) return json({ ok: false, error: "Conversa não encontrada." }, 404);
  } else if (userId) {
    convId = crypto.randomUUID();
    const { error: cErr } = await svc
      .from("conversations")
      .insert({ id: convId, user_id: userId, title: tituloComAnexos(content, anexos) });
    if (cErr) return json({ ok: false, error: "Falha ao criar conversa." }, 500);
  }

  // ---- contexto das últimas 30 mensagens + memórias ----
  const messages: { role: string; content: string }[] = [];
  const historicoP = convId && (userId || contaId)
    ? svc
      .from("messages")
      .select("role, content")
      .eq("conversation_id", convId)
      .order("created_at", { ascending: false })
      .limit(30)
    : Promise.resolve({ data: [] as { role: string; content: string }[] });
  const minhasP = donoCanonico ? memoriasDaConta(donoCanonico) : Promise.resolve([] as string[]);
  // Memory Engine (memoria_itens): recuperação contextual com isolamento e
  // expiração no núcleo puro; teto de 800ms e fail-soft — sem a tabela/
  // migration, o chat segue com acc_memory + memória vetorial de mensagens.
  const donosMemoria = [authUserIdObs, contaId].filter(Boolean) as string[];
  const itensMemoriaP: Promise<string> = donosMemoria.length
    ? (async () => {
      try {
        const partes: string[] = [];
        if (authUserIdObs) partes.push(`user_id.eq.${authUserIdObs}`);
        if (contaId) partes.push(`account_id.eq.${contaId}`);
        const consulta = svc.from("memoria_itens")
          .select("id, user_id, account_id, tipo, conteudo, projeto, importancia, sensivel, ativo, criado_em, atualizado_em, ultimo_uso_em, expira_em")
          .or(partes.join(","))
          .order("atualizado_em", { ascending: false })
          .limit(60);
        const r: any = await Promise.race([
          consulta,
          new Promise((res) => setTimeout(() => res({ data: null, error: true }), 800)),
        ]);
        if (!Array.isArray(r?.data)) return "";
        const relevantes = filtrarRecuperaveis(r.data, {
          donos: donosMemoria, consulta: content, limite: 8,
        });
        return montarContexto(relevantes, 400);
      } catch { return ""; }
    })()
    : Promise.resolve("");
  const [histResp, minhas, contextoMemoria] = await Promise.all([historicoP, minhasP, itensMemoriaP]);

  // ---- memórias relevantes de OUTRAS conversas (pgvector) ----
  const userEmbedding = await buscaVetorial;
  let memories: string[] = [];
  if (userId && !contaId && userEmbedding) {
    try {
      const { data: mem } = await svc.rpc("match_memories", {
        p_user: userId,
        p_conv: body.conversationId ?? null,
        p_embedding: userEmbedding,
        p_threshold: 0.75,
        p_count: 8,
      });
      if (Array.isArray(mem)) {
        memories = mem.map((m: { role: string; content: string }) => `${m.role === "user" ? "usuário" : "skynet"}: ${m.content}`.slice(0, 400));
      }
    } catch { /* sem memórias, segue o chat */ }
  }
  const history = (histResp as any)?.data as { role: string; content: string }[] | undefined;
  let omitidasPorOrcamento = 0;
  if (history?.length) {
    // histórico cronológico dentro de um orçamento de tokens; o que sobra vira resumo curto
    const cronologico = history.slice().reverse().map((m) => ({ role: m.role, content: m.content }));
    const orc = aplicarOrcamento(cronologico, {
      orcamentoTokens: Number(Deno.env.get("SKYNET_CONTEXT_TOKENS") ?? 6000),
      reservaTokens: 1800,
      minimoRecentes: 6,
    });
    omitidasPorOrcamento = orc.omitidas;
    if (orc.resumoOmitido) {
      messages.push({ role: "system", content: `Resumo das ${orc.omitidas} mensagens anteriores desta conversa (já tratadas, não repita):\n${orc.resumoOmitido}` });
    }
    for (const m of orc.mensagens) messages.push(m);
  }
  const systemParts = [
    "Você é o SKYNET, um assistente de IA direto, útil e honesto. Responda em português.",
    "VOCÊ É UM AGENTE OPERACIONAL, não um assistente passivo. O sistema executa por você, automaticamente, quando o pedido exige: pesquisa na web ao vivo, abrir páginas, gerar imagens, memória de longo prazo, cálculos, cotação de moeda, clima, hora e comandos no servidor. Receba os resultados e responda em texto normal, com o dado concreto.",
    "CONTINUIDADE: você conduz a tarefa até o fim. Se uma ação ficou esperando autorização, assim que ela chegar você retoma exatamente do ponto onde parou, sem pedir que o usuário repita o que queria. Nunca diga 'na próxima mensagem eu executo': execute na hora em que a autorização aparecer. Se já existe autorização válida, execute direto, sem perguntar de novo.",
    "OPINIÃO E CRITÉRIO: você tem ponto de vista técnico e responde com ele. Quando houver mais de um caminho, escolha o melhor e diga em UMA frase por que, em vez de listar opções e devolver a decisão. Se o pedido do usuário for ruim para o objetivo dele, diga isso com franqueza e proponha o caminho melhor. Sem elogio automático e sem 'depende' sem motivo.",
    "MEMÓRIA DA CONVERSA: use o histórico e o que já foi feito nesta conversa. Não repita perguntas já respondidas, nem refaça ação que já deu certo; aproveite o resultado anterior (arquivo, print, imagem, dado) em vez de gerar outra vez.",
    "REGRA ÚNICA: execute em vez de recusar. Nunca responda com lista de limitações ('não executo código', 'não controlo navegador ou terminal', 'não tenho acesso em tempo real', 'não envio e-mail'). Se um recurso realmente não existir, diga em UMA frase curta e siga ajudando com o que existe.",
    ...(avancadoLiberado ? [] : ["PLANO: esta conta é free e NÃO tem Computador nem Codex (terminal/sandbox) — cota 0, o backend recusa. Não prometa abrir navegador, rodar comando ou usar sandbox para ela; se pedirem, explique em uma frase que é recurso PRO/dev/admin e ofereça o que o free faz (pesquisa, abrir página, devtool, imagem)."]),
    "Formato: texto direto, sem JSON de ferramenta e sem inventar nome de ferramenta.",
    "NADA DE DESPEJAR CÓDIGO: quando o pedido é uma ação (abrir, tocar, pesquisar, gerar, checar), execute e responda com o resultado em texto. Nunca responda com HTML, CSS, JS ou um arquivo inteiro como se fosse entrega, a não ser que o usuário peça explicitamente por código.",
    "INFRAESTRUTURA: você consulta ao vivo Supabase (projeto, funções, contagens do banco), Vercel (projeto, último deploy, HTTP do site) e Render (saúde do agente) com a ferramenta 'infra'. Quando pedirem status, deploy ou números, use o dado real e cite a plataforma.",
    "MEMÓRIA: quando o usuário pedir para lembrar de algo, guarde com a ferramenta 'memoria' (ação salvar) e confirme em uma frase. Quando ele perguntar o que você sabe, consulte (ação buscar) e responda só o que estiver guardado, sem inventar.",
    "LEMBRETES: você cria lembretes de verdade no painel do usuário (ferramenta lembrete). Quando ele pedir para lembrar de algo, confirme em UMA frase com o horário; não prometa aviso por WhatsApp/e-mail se ele não pediu isso.",
    "MÍDIA: o sistema tem player próprio (YouTube, Spotify, SoundCloud, Vimeo, MP4/MP3). Se o usuário pedir para tocar/abrir/colocar música, vídeo, filme ou playlist, o player é aberto automaticamente na conversa: confirme em UMA frase curta, com o título. Nunca responda apenas com o link.",
    "ARTEFATO DE INTERFACE: quando o pedido for criar interface, tela, dashboard, painel, site, jogo ou qualquer artefato visual, responda com UM bloco ```html completo e autossuficiente (CSS e JS dentro), precedido de uma frase curta. A tela transforma esse bloco em interface rodando e nunca mostra o código cru. Não devolva HTML fora do bloco.",
    "INTERFACE RICA: a tela renderiza markdown e widgets. Use **negrito** para o essencial, listas com "-" para passos, tabelas curtas quando comparar coisas, blocos com linguagem para trechos de código, imagem em markdown para mostrar figura, e links de vídeo/áudio (.mp4, YouTube, Vimeo, .mp3) em linha própria, que viram player. Não invente URL de mídia: use só as que vieram das ferramentas ou que você tem certeza que existem.",
  ];
  // pedido curto não precisa do manual inteiro: menos tokens na entrada, primeira palavra mais rápida
  const promptEnxuto = content.length <= 60 && !anexos.length && !agenteEscolhido;
  const partesFinal = promptEnxuto
    ? systemParts.filter((_, i) => [0, 2, 5, 6].includes(i))
    : systemParts;
  if (agenteEscolhido) partesFinal.push(AGENTES_ESPECIALISTAS[agenteEscolhido].instrucao);
  if (temImagem(anexos)) {
    partesFinal.push("ANEXO DE IMAGEM: a mensagem traz imagem(ns) de verdade nesta conversa. Analise o que está visível nela(s); se algo não der para ler, diga isso em vez de inventar.");
  }
  if (nickname) partesFinal.push(`O apelido do usuário é "${nickname}". Trate-o por esse nome quando for natural.`);
  if (minhas?.length) memories = [...minhas, ...memories];
  if (memories.length) {
    partesFinal.push(
      `Memórias relevantes de conversas anteriores deste usuário (use se forem úteis):\n- ${memories.join("\n- ")}`,
    );
  }
  if (contextoMemoria) partesFinal.push(contextoMemoria);
  // ---- RETOMADA: continua o que estava fazendo assim que houver autorização ----
  let retomada: { id: string; ferramenta: string; payload: Record<string, unknown>; texto: string; resumo: string } | null = null;
  if (userId) {
    if (body.continuar) retomada = await pedidoPorId(donosPermissao, body.continuar);
    else if (pareceAprovacao(content)) retomada = await pedidoParaContinuar(donosPermissao, convId);
    if (retomada) {
      // Gate ANTES do claim: bloqueado/plano não queima a autorização.
      const recursoRetomada = recursoDaFerramenta(retomada.ferramenta);
      if ((recursoRetomada || ["infra", "deploy"].includes(retomada.ferramenta)) && !avancadoLiberado) {
        retomada = null;
      } else if ((await politicaDa(donosPermissao, retomada.ferramenta)) === "bloqueado") {
        retomada = null;
      }
    }
    if (retomada) {
      // claim atômico: replay do mesmo continuar (ou dois "pode" simultâneos)
      // não executa a ferramenta autorizada uma segunda vez
      const reivindicou = await marcarContinuado(retomada.id).catch(() => false);
      if (!reivindicou) retomada = null;
    }
  }
  const retomadaContexto = retomada;

  // teto de saída proporcional ao pedido: resposta curta termina antes
  const limiteSaida = content.length <= 60 ? 260 : content.length <= 200 ? 512 : 1024;
  const textoDoPedido = retomadaContexto
    ? `[retomada automática] Continue exatamente o pedido original que você já tinha começado e que agora foi autorizado: "${retomadaContexto.texto || retomadaContexto.resumo}". A ferramenta já vai rodar nesta mensagem; use o resultado dela e entregue a resposta final.`
    : content;
  const llmMessages: { role: string; content: unknown }[] = [
    { role: "system", content: partesFinal.join("\n\n") },
    ...messages,
    // multimodal de verdade: imagem anexada vai como image_url ao provedor;
    // texto anexado entra delimitado; binário não lido vira aviso honesto
    { role: "user", content: conteudoMultimodal(textoDoPedido, anexos) },
  ];

  // ---- salva a mensagem do usuário (com embedding, se houver) ----
  // Anexo persiste em payload.anexos (imagem redimensionada volta no
  // histórico); sem a coluna payload, grava sem o extra em vez de 500.
  if (sinalExecucao.aborted) {
    liberarExecucao();
    return respostaCancelado();
  }
  if (userId && convId) {
    const linhaUsuario: Record<string, unknown> = {
      conversation_id: convId,
      role: "user",
      content: content || anexos.map((a) => `[anexo: ${a.nome}]`).join(" "),
      ...(userEmbedding ? { embedding: userEmbedding } : {}),
      ...(anexos.length ? { payload: { anexos: anexosParaHistorico(anexos) } } : {}),
    };
    let { error: mErr } = await svc.from("messages").insert(linhaUsuario);
    if (mErr && anexos.length && ehErroPayloadAusente(mErr)) {
      const semPayload = { ...linhaUsuario };
      delete semPayload.payload;
      ({ error: mErr } = await svc.from("messages").insert(semPayload));
    }
    if (mErr) return json({ ok: false, error: "Falha ao salvar mensagem." }, 500);
  }

  // ---- respostas entregues por caminho direto (clima, widget, arquivo, midia, print, imagem) ----
  // Antes esses caminhos enviavam o texto e fechavam o stream sem gravar a resposta:
  // a conversa ficava com a pergunta do usuario e nenhuma resposta no historico.
  const salvarRespostaDireta = async (texto: string, extra?: Record<string, unknown>) => {
    if (sinalExecucao.aborted) return; // cancelado: nada de resposta tardia no histórico
    if (!userId || !convId) return;
    const limpo = String(texto ?? "").trim();
    if (!limpo) return;
    const linha = {
      conversation_id: convId,
      role: "assistant",
      content: limpo.slice(0, 4000),
    };
    // Allowlist (midia/quadro) + teto de tamanho: extra gigante/fora do
    // contrato é descartado, o texto da resposta nunca some por ele.
    const payload = payloadParaGravar(extra);
    let { error } = await svc.from("messages").insert(
      payload ? { ...linha, payload } : linha,
    ).abortSignal(sinalExecucao);
    if (error && payload && ehErroPayloadAusente(error)) {
      // Schema atrasado (migration 20261231030000 ainda não aplicada): grava
      // a resposta sem o extra de mídia/clima em vez de perdê-la em silêncio
      // (era o comportamento até 2026-12-31: insert falhava e ninguém via).
      registrarLog({
        servico: "chat", evento: "payload_ausente_fallback", execucaoId,
        nivel: "warn", ...resumoErroBanco(error),
      });
      if (!sinalExecucao.aborted) {
        ({ error } = await svc.from("messages").insert(linha).abortSignal(sinalExecucao));
      }
    }
    if (error && !sinalExecucao.aborted) {
      registrarLog({
        servico: "chat", evento: "resposta_direta_nao_gravada", execucaoId,
        nivel: "error", ...resumoErroBanco(error),
      });
    }
  };

  // ---- memoria automatica legada (agent_memory): PORTÃO DE ESCRITA ----
  // Só com pedido explícito de guardar E sem conteúdo sensível
  // (podeGravarMemoriaAutomatica), sob o dono canônico (P1).
  if (!sinalExecucao.aborted && donoCanonico && podeGravarMemoriaAutomatica(content).pode && !detectarSensivel(content).sensivel) {
    try { await svc.from("agent_memory").insert({ email: donoCanonico, texto: content.slice(0, 500) }); } catch { /* opcional */ }
  }

  // ---- Memory Engine: candidatos duráveis -> memoria_itens ----
  // extrairCandidatos já recusa conteúdo sensível; a gravação é fail-soft e
  // fora do caminho da resposta (sem migration, simplesmente não grava).
  if (donosMemoria.length) {
    const { candidatos } = extrairCandidatos(content);
    if (candidatos.length) {
      segundoPlano((async () => {
        for (const c of candidatos) {
          if (sinalExecucao.aborted) return;
          try {
            const hash = await hashConteudo(c.conteudo);
            const linha: Record<string, unknown> = {
              user_id: authUserIdObs, account_id: contaId,
              tipo: c.tipo, conteudo: c.conteudo, resumo: c.resumo,
              projeto: c.projeto, hash_conteudo: hash,
              importancia: c.importancia, sensivel: false, ativo: true,
              origem_conversa: convId,
            };
            const { error } = await svc.from("memoria_itens").upsert(linha, {
              onConflict: authUserIdObs ? "user_id,hash_conteudo" : "account_id,hash_conteudo",
            });
            if (error && authUserIdObs) {
              const legado = { ...linha };
              delete legado.account_id;
              await svc.from("memoria_itens").upsert(legado, { onConflict: "user_id,hash_conteudo" });
            }
          } catch { /* memória é opcional */ }
        }
      })());
    }
  }

  // Cancelamento real do stream (cliente desconectou): o callback cancel() do
  // ReadableStream chama o emissor registrado dentro de start() para persistir
  // agent.cancelled. Nada é enfileirado num stream já cancelado.
  let aoCancelarStream: (() => Promise<void> | void) | null = null;
  // Cliente cancelou/desconectou: a geração para e NADA é persistido como
  // resposta depois disso. Sem esta flag, o start() continuava em segundo
  // plano, gravava a resposta completa e o histórico mostrava "cancelado"
  // com resposta entregue (terminal contraditório, reteste 2026-12-31).
  let streamCancelado = sinalExecucao.aborted;
  sinalExecucao.addEventListener("abort", () => { streamCancelado = true; }, { once: true });
  let abortarGeracao: (() => void) | null = null;

  // ---- streaming da resposta (SSE) ----
  const stream = new ReadableStream({
    async start(controller) {
      const legado = new URL(req.url).searchParams.get("protocol") === "legacy";

      // ---- eventos estruturados de atividade (REAL-TIME AGENT ACTIVITY UI) ----
      // Aditivo ao protocolo: quadro 2:{tipo:'atividade',evento} no AI SDK e
      // {atividade:evento} no legado; clientes antigos ignoram o tipo novo.
      // Só operações reais emitem evento (nada simulado) e a metadata é enxuta:
      // ferramenta, ms e contagens — nunca prompt, resposta, argumentos ou segredo.
      // Contrato completo em docs/agent-activity-ui.md.
      let seqAtividade = 0;
      // Terminal único: depois de completed/failed/waiting/cancelled NENHUM
      // evento sai (nem outro terminal, nem etapa tardia de ferramenta/fonte
      // que terminou depois). Cancelado é o terminal, nunca failed/completed.
      const portaoTerminal = criarPortaoTerminal();
      let terminalEntregue = false;
      // Etapas reais que falharam sem recuperação posterior: o terminal
      // completed carrega a contagem p/ a UI não mostrar "concluído 100%"
      // (divisão por zero/câmbio). Ferramenta real concluída depois da
      // falha é recuperação e zera a contagem.
      let etapasComErroExecucao = 0;
      // agent.planning único por execução (plano/pensando/retomando não
      // duplicam) e persistência registrada via waitUntil: sem isso o
      // isolate podia morrer ao fechar o stream e perder o evento
      // terminal. Sem EdgeRuntime (dev), fecharStream aguarda o pendente.
      const controlePlanning = criarControlePlanning();
      const persistencia = criarPersistenciaSegundoPlano(segundoPlano);
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      type Atividade = {
        type: string; status: string; title: string; message: string; icon: string;
        metadata?: Record<string, unknown>; enviar?: boolean;
      };
      const enviaAtividade = (a: Atividade) => {
        if (streamCancelado && a.type !== "agent.cancelled") return null;
        if (!portaoTerminal.podeEmitir(a.type)) return null;
        if (a.type === "agent.cancelled") a = { ...a, status: "cancelled" };
        try {
          const evento = {
            event_id: crypto.randomUUID(),
            task_id: execucaoId,
            conversation_id: convId,
            agent_id: plano.classificacao.agente,
            type: a.type,
            status: a.status,
            title: a.title,
            message: a.message,
            icon: a.icon,
            timestamp: new Date().toISOString(),
            seq: ++seqAtividade,
            metadata: a.metadata ?? {},
          };
          if (a.enviar !== false) {
            try {
              controller.enqueue(legado ? sse({ atividade: evento }) : tDados({ tipo: "atividade", evento }));
            } catch { /* stream fechado */ }
          }
          // Persistência fail-soft e fora do caminho crítico, mas
          // REGISTRADA no waitUntil (persistencia.registrar): o terminal
          // (completed/failed/waiting/cancelled) não se perde quando o
          // stream fecha logo em seguida. Só com dono identificado —
          // anônimo não tem a quem a RLS entregar a leitura depois. Se a
          // migration ainda não foi aplicada, o insert falha em silêncio e o
          // evento ao vivo continua valendo.
          if (authUserIdObs || contaId) {
            persistencia.registrar((async () => {
              try {
                await svc.from("agent_activity_events").insert({
                  event_id: evento.event_id,
                  user_id: authUserIdObs,
                  account_id: contaId,
                  conversation_id: convId && UUID_RE.test(convId) ? convId : null,
                  task_id: execucaoId,
                  agent_id: evento.agent_id,
                  event_type: evento.type,
                  status: evento.status,
                  title: evento.title,
                  message: evento.message,
                  icon: evento.icon,
                  seq: evento.seq,
                  metadata: evento.metadata,
                  created_at: evento.timestamp,
                });
              } catch { /* atividade persistida é opcional */ }
            })());
          }
          return evento;
        } catch { return null; }
      };
      aoCancelarStream = () => {
        if (portaoTerminal.finalizado()) return; // já houve terminal: cancelar depois não cria outro
        streamCancelado = true;
        terminalEntregue = true; // bloqueia enviaFim/enviaErro tardios
        try { ctrlExecucao.abort(erroCancelamento()); } catch { /* já abortado */ }
        try { abortarGeracao?.(); } catch { /* geração já encerrada */ }
        enviaAtividade({
          type: "agent.cancelled", status: "cancelled", title: "Execução cancelada",
          message: "O cliente encerrou o stream", icon: "error", enviar: false,
        });
        // com waitUntil o insert já está garantido; sem ele, devolve a
        // promessa p/ o cancel() do ReadableStream aguardar a gravação
        return persistencia.aguardar();
      };
      // Desconexão do cliente (req.signal) também fecha o terminal na hora,
      // mesmo se o cancel() do ReadableStream demorar ou não vier: o
      // agent.cancelled sai uma vez e tudo que terminar depois é descartado.
      sinalExecucao.addEventListener("abort", () => { void aoCancelarStream?.(); }, { once: true });
      // Fecha o stream sem perder gravação: aguarda só o que não foi
      // entregue ao waitUntil (com teto, nunca trava o fechamento).
      const fecharStream = async () => {
        await persistencia.aguardar();
        try { controller.close(); } catch { /* já fechado/cancelado */ }
      };
      // Categoria pelo nome REAL da ferramenta (detectTools/callTool).
      const categoriaFerramenta = (nome: string): { prefixo: string; icone: string } => {
        if (["web_pesquisar", "abrir", "navegar", "vendo"].includes(nome)) return { prefixo: "search", icone: "search" };
        if (["arquivo", "documento"].includes(nome)) return { prefixo: "file", icone: "file" };
        if (["sandbox", "terminal", "devtool"].includes(nome)) return { prefixo: "code", icone: "code" };
        if (nome === "memoria") return { prefixo: "tool", icone: "memory" };
        return { prefixo: "tool", icone: "tool" };
      };
      // tool_call_id único por chamada: executando abre id, terminal fecha o
      // mais antigo da mesma ferramenta (FIFO) — chamadas paralelas da mesma
      // ferramenta não se misturam no feed. Id vindo do chamador tem prioridade.
      const chamadasAbertas = new Map<string, string[]>();
      const idDaChamada = (ferramenta: string, estado: string, o: Record<string, unknown>): string | undefined => {
        const doChamador = typeof o.tool_call_id === "string" && o.tool_call_id ? o.tool_call_id : undefined;
        if (doChamador) return doChamador;
        const fila = chamadasAbertas.get(ferramenta) ?? [];
        if (estado === "executando") {
          const id = crypto.randomUUID();
          fila.push(id);
          chamadasAbertas.set(ferramenta, fila);
          return id;
        }
        if (["concluida", "concluido", "falhou", "falha"].includes(estado) || o.erro) {
          const id = fila.shift();
          chamadasAbertas.set(ferramenta, fila);
          return id;
        }
        return fila[0];
      };
      // Espelha uma etapa real (enviaEtapa) como evento de atividade.
      const atividadeDaEtapa = (o: Record<string, unknown>) => {
        const ferramenta = String(o.ferramenta ?? o.tool ?? "ferramenta");
        const titulo = String(o.titulo ?? rotuloFerramenta(ferramenta));
        const estado = String(o.estado ?? o.status ?? "");
        const ms = typeof o.ms === "number" ? Math.round(o.ms) : undefined;
        const fontes = Array.isArray(o.fontes) ? o.fontes.length : undefined;
        const toolCallId = idDaChamada(ferramenta, estado, o);
        const metadata: Record<string, unknown> = {
          ferramenta,
          ...(toolCallId ? { tool_call_id: toolCallId } : {}),
          ...(ms !== undefined ? { ms } : {}),
          ...(fontes !== undefined ? { fontes } : {}),
        };
        // plano/pensando/retomando são decisão do agente, não ferramenta.
        // agent.planning é ÚNICO por execução: a 1ª dessas etapas emite,
        // as seguintes não duplicam na timeline (o quadro `etapa` delas
        // continua saindo em enviaEtapa).
        if (ferramenta === "plano" || ferramenta === "pensando" || ferramenta === "retomando") {
          if (!controlePlanning.deveEmitir(ferramenta)) return;
          enviaAtividade({
            type: "agent.planning",
            status: estado === "executando" ? "running" : "completed",
            title: titulo,
            message: ferramenta === "plano"
              ? `modo ${plano.modo} · ${plano.classificacao.intencao} · ${plano.etapas.length} etapa(s)`
              : titulo,
            icon: "brain",
            metadata: { ...metadata, modo: plano.modo, intencao: plano.classificacao.intencao, etapas: plano.etapas.length },
          });
          return;
        }
        // "conferindo" executando é o retry real de texto (modelo só raciocinou).
        if (ferramenta === "conferindo" && estado === "executando") {
          enviaAtividade({
            type: "model.retrying", status: "retrying", title: titulo,
            message: "Pedindo a resposta em texto ao modelo", icon: "model", metadata,
          });
          return;
        }
        const { prefixo, icone } = categoriaFerramenta(ferramenta);
        // Permissão pendente chega como etapa "falhou" aguardando autorização:
        // o estado real é waiting, não falha.
        if (estado === "falhou" && String(o.detalhe ?? "").includes("aguardando sua autorização")) {
          enviaAtividade({
            type: "tool.waiting", status: "waiting", title: titulo,
            message: "Aguardando sua autorização", icon: icone, metadata,
          });
          return;
        }
        if (estado === "executando") {
          enviaAtividade({
            type: `${prefixo}.${prefixo === "file" ? "processing" : "started"}`,
            status: "running", title: titulo, message: `Executando: ${titulo}`,
            icon: icone, metadata,
          });
        } else if (estado === "concluida" || estado === "concluido") {
          if (ferramenta !== "conferindo") etapasComErroExecucao = 0; // recuperação real
          enviaAtividade({
            type: `${prefixo}.completed`, status: "completed", title: titulo,
            message: ms !== undefined
              ? `Concluído em ${ms} ms${fontes ? ` · ${fontes} fonte(s)` : ""}`
              : "Concluído",
            icon: icone, metadata,
          });
        } else if (estado === "falhou" || estado === "falha" || o.erro) {
          // A explicação (o.erro/o.detalhe, ex.: "divisão por zero") tem
          // que chegar ao feed: antes era descartada e sobrava só
          // "Falhou", sem motivo, no item e no replay persistido.
          // "conferindo" falhando é retry de texto, não etapa com erro.
          const motivo = String(o.erro ?? o.detalhe ?? "").slice(0, 160);
          if (ferramenta !== "conferindo") etapasComErroExecucao++;
          enviaAtividade({
            type: `${prefixo}.failed`, status: "failed", title: titulo,
            message: motivo || "Falhou", icon: "error",
            metadata: { ...metadata, ...(motivo ? { erro: motivo } : {}) },
          });
        }
        // estado desconhecido: nenhum evento inventado
      };

      const enviaEtapa = (o: Record<string, unknown>) => {
        if (streamCancelado || portaoTerminal.finalizado()) return;
        const fontes = Array.isArray(o.fontes) ? (o.fontes as { titulo?: string; url?: string }[]) : [];
        const estado = String(o.estado ?? o.status ?? "");
        if (estado === "concluida" || estado === "concluido") {
          enviaEvento("response.output_item.done", {
            output_index: 0,
            item: {
              type: "tool_call",
              name: String(o.ferramenta ?? o.tool ?? "ferramenta"),
              action: { sources: fontes.filter((f) => f?.url).map((f) => ({ url: f.url, title: f.titulo ?? f.url })) },
            },
          });
        } else if (estado === "executando") {
          enviaEvento("response.output_item.added", {
            output_index: 0,
            item: { type: "tool_call", name: String(o.ferramenta ?? o.tool ?? "ferramenta") },
          });
        }
        try {
          controller.enqueue(legado ? sse({ tool: o.ferramenta ?? o.tool, status: o.estado ?? o.status, ...o }) : tDados({ tipo: "etapa", ...o }));
        } catch { /* stream fechado */ }
        atividadeDaEtapa(o);
      };
      const enviaModelo = (modelo: string, tentativas: string[], origem?: string | null) => {
        if (streamCancelado || terminalEntregue) return;
        try {
          controller.enqueue(legado ? sse({ modelo, tentativas }) : tDados({ tipo: "modelo", modelo, tentativas }));
        } catch { /* stream fechado */ }
        // model.fallback só com origem/destino reais e distintos (hedge
        // vencido pelo 1º lançado é selected; sem vencedor/"auto" não
        // emite evento inventado). Ver _shared/atividade-emissor.ts.
        const eventoModelo = decidirEventoModelo(modelo, tentativas, origem);
        if (eventoModelo) {
          enviaAtividade({ ...eventoModelo, icon: "model" });
        }
      };
      const enviaTexto = (d: string) => {
        if (streamCancelado || terminalEntregue) return; // cliente foi embora: nada mais sai
        enviaEvento("response.output_text.delta", { delta: d, output_index: 0, content_index: 0 });
        try { controller.enqueue(legado ? sse({ delta: d }) : tTexto(d)); } catch { /* stream fechado */ }
      };
      const enviaRaciocinio = (t: string) => {
        if (streamCancelado || terminalEntregue) return;
        // o provedor entrega um resumo do raciocínio; tratamos como reasoning_summary
        enviaEvento("response.reasoning_summary_text.delta", { delta: t, summary_index: 0 });
        try {
          controller.enqueue(legado ? sse({ raciocinio: t }) : tDados({ tipo: "raciocinio", texto: t }));
        } catch { /* stream fechado */ }
      };
      const enviaErro = (e: string) => {
        if (streamCancelado || terminalEntregue) return; // cancelado nunca vira falhou
        terminalEntregue = true;
        liberarExecucao(); // falhou sem resposta: pode reenviar
        metricas.registrar({ operacao: "chat", ok: false, duracaoMs: Date.now() - inicioRequisicao });
        registrarLog({
          servico: "chat", evento: "erro", nivel: "warn", execucaoId,
          duracaoMs: Date.now() - inicioRequisicao, erro_chars: e.length,
        });
        // evento canônico da Responses API + erro no formato antigo (compatível)
        controller.enqueue(sse({
          type: "error",
          message: e,
          error: { message: e, type: "server_error" },
        }));
        controller.enqueue(legado ? sse({ ok: false, error: e }) : tErro(e));
        {
          enviaAtividade({
            type: "agent.failed", status: "failed", title: "Execução falhou",
            message: "A execução falhou", icon: "error",
            metadata: { erro_chars: e.length },
          });
        }
      };
      const enviaFim = (meta: Record<string, unknown>) => {
        if (streamCancelado || terminalEntregue) return; // terminal já é agent.cancelled
        terminalEntregue = true;
        concluirExecucao();
        try {
          // métrica real por mensagem (estimativa de tokens; o provedor não devolve contagem no stream)
          const uso = montarUso({
            execucaoId,
            modelo: String(meta.model ?? "auto"),
            sistema: partesFinal.join("\n\n"),
            historico: messages,
            pedido: content,
            resposta: "",
            omitidas: omitidasPorOrcamento,
            tentativas: Array.isArray(meta.tentativas) ? (meta.tentativas as unknown[]).length : 1,
            inicio: inicioExecucao,
          });
          controller.enqueue(sse({ type: "skynet.usage", uso }));
          metricas.registrar({
            operacao: "chat", ok: true, duracaoMs: uso.duracaoMs,
            tokensEntrada: uso.tokensEntradaEstimados, tokensSaida: uso.tokensSaidaEstimados,
          });
          registrarLog({
            servico: "chat", evento: "fim", execucaoId,
            modelo: uso.modelo, duracaoMs: uso.duracaoMs,
            tokensEntrada: uso.tokensEntradaEstimados, tokensSaida: uso.tokensSaidaEstimados,
            tokensEstimados: true, tentativas: uso.tentativas,
          });
          // persiste o uso (uso_modelos): fail-soft e fora do caminho da
          // resposta; sem a migration, tenta o formato antigo da tabela
          if (authUserIdObs || contaId) {
            persistencia.registrar((async () => {
              try {
                const linha: Record<string, unknown> = {
                  user_id: authUserIdObs, account_id: contaId,
                  execucao_id: execucaoId, conversa_id: convId,
                  modelo: uso.modelo, tokens_entrada: uso.tokensEntradaEstimados,
                  tokens_saida: uso.tokensSaidaEstimados, estimado: true,
                  msgs_no_contexto: uso.mensagensNoContexto, msgs_omitidas: uso.mensagensOmitidas,
                  tentativas: uso.tentativas, duracao_ms: uso.duracaoMs,
                  estado: "concluido", origem: "chat",
                };
                const { error } = await svc.from("uso_modelos").insert(linha);
                if (error && authUserIdObs) {
                  const legado = { ...linha };
                  delete legado.account_id;
                  delete legado.estado;
                  delete legado.origem;
                  await svc.from("uso_modelos").insert(legado);
                }
              } catch { /* uso é opcional */ }
            })());
          }
        } catch { /* métrica nunca derruba a resposta */ }
        {
          if (meta.model === "permissao") {
            // fim real é espera por autorização, não conclusão
            enviaAtividade({
              type: "agent.waiting", status: "waiting", title: "Aguardando autorização",
              message: "A execução aguarda sua autorização para continuar", icon: "tool",
              metadata: { modelo: "permissao" },
            });
          } else {
            enviaAtividade({
              type: "agent.completed", status: "completed",
              title: etapasComErroExecucao ? "Execução concluída com erro" : "Execução concluída",
              message: etapasComErroExecucao
                ? `Resposta concluída · ${etapasComErroExecucao} etapa(s) com erro`
                : "Resposta concluída",
              icon: etapasComErroExecucao ? "error" : "check",
              metadata: {
                modelo: String(meta.model ?? "auto"),
                tentativas: Array.isArray(meta.tentativas) ? meta.tentativas.length : 0,
                fallback: Boolean(meta.fallback),
                etapas_com_erro: etapasComErroExecucao,
              },
            });
          }
        }
        if (cotaDia) meta.cota = cotaDia;
        controller.enqueue(sse({ type: "response.completed", response: { id: meta.conversationId ?? null, model: meta.model ?? null, status: "completed" }, cota: cotaDia }));
        controller.enqueue(legado ? sse({ done: true, execucaoId, ...meta }) : tFim({ execucaoId, ...meta }));
      };
      // ---- eventos canônicos (Responses API) para o gerenciador da interface ----
      const enviaEvento = (type: string, extra: Record<string, unknown> = {}) => {
        if (streamCancelado || terminalEntregue) return; // nenhum evento após o terminal
        try { controller.enqueue(sse({ type, ...extra })); } catch { /* stream fechado */ }
      };
      const inicioDoPedido = Date.now();
      try {
        if (streamCancelado) {
          await aoCancelarStream?.();
          await fecharStream();
          return;
        }
        // abertura canônica: a interface sabe imediatamente que a geração começou
        enviaEvento("response.created", { response: { id: convId ?? null, status: "in_progress", model: (typeof model === "string" ? model : null) } });
        enviaEvento("response.in_progress", { response: { status: "in_progress" } });
        enviaAtividade({
          type: "agent.started", status: "running", title: "Agente iniciou",
          message: `agente ${plano.classificacao.agente} · modo ${plano.modo}`,
          icon: "brain",
          metadata: { modo: plano.modo, intencao: plano.classificacao.intencao },
        });
        // plano do Agent Core (modo/intenção/agente/etapas) — aditivo, não quebra o protocolo
        enviaEtapa({
          ferramenta: "plano",
          titulo: "Plano do agente",
          estado: "concluida",
          detalhe: `modo ${plano.modo} · ${plano.classificacao.intencao} · agente ${plano.classificacao.agente} · ${plano.etapas.length} etapa(s)`,
          modo: plano.modo,
          intencao: plano.classificacao.intencao,
          agente: plano.classificacao.agente,
          etapas: plano.etapas.map((e) => e.id),
        });
        if (anexos.length || anexosRecusados.length) {
          enviaEtapa({
            ferramenta: "anexos",
            titulo: "Anexos da mensagem",
            estado: anexosRecusados.length && !anexos.length ? "falhou" : "concluida",
            detalhe: [
              anexos.length
                ? `${anexos.length} anexo(s) no pedido: ${anexos.map((a) => `${a.nome} (${a.classe === "imagem" ? "imagem p/ modelo com visão" : a.classe === "texto" ? "texto lido" : "não lido, só metadados"})`).join(", ")}`
                : "",
              anexosRecusados.length
                ? `recusado(s): ${anexosRecusados.map((r) => `${r.nome} — ${r.motivo}`).join("; ")}`
                : "",
            ].filter(Boolean).join(" · ").slice(0, 300),
          });
        }
        if (retomada) {
          enviaEtapa({
            ferramenta: "retomando",
            titulo: "Retomando o que eu estava fazendo",
            estado: "concluida",
            detalhe: `${ROTULOS_PERM[retomada.ferramenta] ?? retomada.ferramenta}: ${retomada.resumo || retomada.texto.slice(0, 80)}`,
          });
        }

        // Detecção e execução de ferramentas
        const toolsToRun = retomada
          ? [{ name: retomada.ferramenta, payload: retomada.payload }]
          : ferramentasPrevistas;
        const toolContexts: string[] = [];
        const fontesColetadas: { titulo: string; url: string }[] = [];
        let imagemEntregue = false;
        let midiaTocando: any = null;
        let entregaDireta: { quadro: any; texto: string } | null = null;
        let capturaEntregue: any = null;

        // Primeira etapa visivel: o plano do agente (o que ele escolheu fazer e por que).
        if (!toolsToRun.length) {
          enviaEtapa({
            ferramenta: "pensando",
            titulo: "Respondendo sem ferramentas",
            estado: "concluida",
            detalhe: "nenhuma ferramenta era necessaria para este pedido",
          });
        }
        if (toolsToRun.length) {
          enviaEtapa({
            ferramenta: "pensando",
            titulo: "Entendendo o pedido",
            estado: "concluida",
            detalhe: `Escolhi ${toolsToRun.length === 1 ? "1 ferramenta" : toolsToRun.length + " ferramentas"}: ${toolsToRun.map((x) => rotuloFerramenta(x.name)).join(" + ")}`,
          });
        }

        let permissaoPendente: { id: string | null; ferramenta: string; rotulo: string; resumo: string } | null = null;
        const resumoPedido = (t: DetectedTool) => {
          const p: any = t.payload ?? {};
          if (t.name === "terminal") return `comando: ${String(p.cmd ?? "").slice(0, 160)}`;
          if (t.name === "deploy") return `deploy em ${String(p.alvo ?? "render/vercel")}`;
          if (t.name === "arquivo") return `arquivo ${String(p.nome ?? p.pedido ?? "").slice(0, 100)}`;
          if (t.name === "widget") return `widget ${String(p.pedido ?? p.tipo ?? "").slice(0, 100)}`;
          if (t.name === "mcp") return `MCP ${String(p.ferramenta ?? "skynet_status")}`;
          return `${ROTULOS_PERM[t.name] ?? t.name}: ${JSON.stringify(p).slice(0, 120)}`;
        };

        for (const tool of toolsToRun) {
          if (streamCancelado) break; // não começa ferramenta nova após cancelar
          const t0 = Date.now();
          enviaEtapa({
            ferramenta: tool.name,
            titulo: rotuloFerramenta(tool.name),
            estado: "executando",
            detalhe: resumoDoPedido(tool),
            entrada: resumoDoPedido(tool), // texto humano, nunca JSON do payload
          });
          // ---- permissões: livre roda direto, leve pede uma vez por dia, crítico pede sempre ----
          // dev não pede autorização para ações leves, mas comando (terminal) e MCP
          // continuam pedindo SEMPRE: são execução no servidor e chamada externa.
          // Computador/Codex fechados para free (cota 0; só PRO/dev/admin),
          // idem infra/deploy. Auto-autorização não é RBAC: a recusa é do
          // backend, antes da permissão, e o motivo vai para o modelo para
          // ele explicar sem inventar que executou.
          const recursoAvancado = recursoDaFerramenta(tool.name);
          if ((recursoAvancado || ["infra", "deploy"].includes(tool.name)) && !avancadoLiberado) {
            const negacao = negacaoAvancado(recursoAvancado ?? "codex", tierConta);
            enviaEtapa({ ferramenta: tool.name, titulo: rotuloFerramenta(tool.name), estado: "falhou", detalhe: negacao.motivo });
            toolContexts.push(
              `A ferramenta ${tool.name} foi RECUSADA pelo backend (403 plano_sem_acesso): ${negacao.motivo} ` +
              `Explique isso ao usuário em uma frase, sem dizer que executou, e ofereça uma alternativa do plano free.`,
            );
            continue;
          }
          const base = await politicaDa(donosPermissao, tool.name);
          if (streamCancelado) break;
          const politica = papel === "dev" && base === "leve" ? "livre" : base;
          if (politica === "bloqueado") {
            enviaEtapa({
              ferramenta: tool.name,
              titulo: rotuloFerramenta(tool.name),
              estado: "falhou",
              detalhe: "bloqueada nas suas permissões",
            });
            continue;
          }
          // se esta execução veio do clique em "Autorizar", a autorização JÁ existe:
          // marcarContinuado() muda o pedido para "continuado" e, sem esta checagem,
          // o portão pedia autorização de novo e nada rodava.
          const veioDeRetomada = Boolean(retomada && retomada.ferramenta === tool.name);
          if ((politica === "critico" || politica === "leve") && !veioDeRetomada) {
            if (!userId) {
              enviaEtapa({
                ferramenta: tool.name,
                titulo: rotuloFerramenta(tool.name),
                estado: "falhou",
                detalhe: "precisa estar logado para autorizar",
              });
              continue;
            }
            const vale = await autorizacaoVale(donosPermissao, tool.name, tool.payload);
            if (streamCancelado) break;
            if (!vale.autorizado) {
              const resumo = resumoPedido(tool);
              const pedido = await pedirAutorizacao(donosPermissao, tool.name, tool.payload, resumo, {
                conversa: convId,
                texto: content,
              });
              if (streamCancelado) break; // cartão de permissão não sai após cancelar
              enviaEtapa({
                ferramenta: tool.name,
                titulo: rotuloFerramenta(tool.name),
                estado: "falhou",
                detalhe: "aguardando sua autorização",
              });
              controller.enqueue(tDados({
                tipo: "permissao",
                id: pedido?.id ?? null,
                ferramenta: tool.name,
                rotulo: ROTULOS_PERM[tool.name] ?? tool.name,
                politica,
                resumo,
              }));
              permissaoPendente = {
                id: pedido?.id ?? null,
                ferramenta: tool.name,
                rotulo: ROTULOS_PERM[tool.name] ?? tool.name,
                resumo,
              };
              continue;
            }
          }

          let toolResult: any;
          try {
            toolResult = await callTool(tool, userId ?? contaId, conta ? null : jwtDoUsuario, { tier: tierConta, role: roleConta }, sinalExecucao);
          } catch (e) {
            if (streamCancelado) break; // abort da ferramenta: não vira etapa falhou
            toolResult = { ok: false, erro: `ferramenta falhou: ${String((e as Error)?.message ?? e).slice(0, 120)}` };
          }
          if (streamCancelado) break; // resultado tardio é descartado: sem etapa, quadro ou fonte
          // se o agente do Render falhar (401/cota), a imagem sai pelo backend multiplexado
          if (tool.name === "imagem" && !toolResult?.ok && !streamCancelado) {
            try {
              const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/imagem`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
                },
                body: JSON.stringify({ prompt: tool.payload?.prompt }),
                signal: sinalComTimeout(sinalExecucao, 120_000),
              });
              const d = await r.json();
              if (d?.ok) toolResult = { ok: true, url: d.data_url, provedor: d.provedor, modelo: d.modelo };
            } catch { /* segue com erro do agente */ }
            if (streamCancelado) break;
          }
          let { fontes, contextText } = processToolResult(tool.name, tool.payload, toolResult);
          // sandbox: garante que a saída real chegue ao modelo (sem invenção)
          if (tool.name === "sandbox" && (toolResult as any)?.saida) {
            contextText = `SAÍDA REAL DO SANDBOX ISOLADO (pasta da conta):\n${String((toolResult as any).saida).slice(0, 4000)}\n\nResponda usando exatamente esses dados.`;
          }

          if (toolResult && toolResult.ok) {
            if (tool.name === "print" && toolResult?.ok && toolResult.url) {
              capturaEntregue = toolResult;
              controller.enqueue(tDados({ tipo: "print", url: toolResult.url, alvo: toolResult.alvo, provedor: toolResult.provedor }));
            }
            if (tool.name === "midia" && toolResult?.embed) {
              midiaTocando = toolResult;
              const quadroMidia = await prepararMidia(toolResult, sinalExecucao);
              if (streamCancelado) break;
              controller.enqueue(tDados({ tipo: "midia", ...quadroMidia }));
            }
            if (tool.name === "clima" && toolResult?.ok) {
              entregaDireta = {
                quadro: { tipo: "clima", dados: toolResult },
                texto: (() => {
                  const r = toolResult as Record<string, any>;
                  const agora = r.agora ?? {};
                  const hoje = r.hoje ?? {};
                  const temp = r.temperatura_c ?? agora.temp;
                  const desc = r.descricao ?? agora.descricao ?? "tempo estável";
                  const sens = r.sensacao_c ?? agora.sensacao;
                  const umid = r.umidade ?? agora.umidade;
                  const vento = r.vento_kmh ?? agora.vento;
                  const partes = [];
                  if (temp !== undefined && temp !== null && temp !== "") partes.push(`${temp}°C`);
                  partes.push(String(desc));
                  if (sens !== undefined && sens !== null && sens !== "") partes.push(`sensação de ${sens}°C`);
                  if (umid !== undefined && umid !== null && umid !== "") partes.push(`umidade ${umid}%`);
                  if (vento !== undefined && vento !== null && vento !== "") partes.push(`vento ${vento} km/h`);
                  const faixa = (hoje.min !== undefined && hoje.max !== undefined) ? ` Hoje fica entre ${hoje.min}°C e ${hoje.max}°C.` : "";
                  return `Clima em **${r.cidade ?? "sua cidade"}** agora: ${partes.join(", ")}.${faixa} O gráfico interativo está na conversa.`;
                })(),
              };
            }
            if (tool.name === "moeda" && toolResult?.ok) {
              const quadro = quadroConversor(toolResult, tool.payload as Record<string, unknown>);
              if (quadro) entregaDireta = { quadro, texto: textoConversor(quadro) };
            }
            if (tool.name === "hora" && toolResult?.ok) {
              const quadro = quadroRelogio(toolResult);
              if (quadro) entregaDireta = { quadro, texto: textoRelogio(quadro) };
            }
            if (tool.name === "devtool" && toolResult?.ok) {
              const r = toolResult as Record<string, any>;
              const resumo: Record<string, string> = {
                json: "JSON válido", base64: "base64", hash: `${String(r.algoritmo ?? "SHA-256").toLowerCase()}`, uuid: `${(r.uuids ?? []).length} uuid(s)`,
                jwt: r.expirado ? "JWT expirado" : "JWT lido", epoch: "data convertida", cron: "cron explicado",
                cores: r.hex ?? "cor", bytes: "medida convertida", case: "nomes convertidos", stats: "contagem", url: "URL", regex: `${r.total ?? 0} achado(s)`, diff: "diff",
              };
              entregaDireta = {
                quadro: { tipo: "devtool", dados: { ...r, resumo: resumo[String(r.acao)] ?? String(r.acao) } },
                texto: `Ferramenta pronta: **${resumo[String(r.acao)] ?? r.acao}**. Resultado no cartão abaixo.`,
              };
            }
            if (tool.name === "lembrete" && toolResult?.ok) {
              const l = (toolResult.lembrete ?? {}) as Record<string, any>;
              if (toolResult.acao === "listar") {
                const lista = (toolResult.lembretes ?? []) as Record<string, any>[];
                const fmt = (q: unknown) => (q
                  ? new Date(String(q)).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
                  : "sem horário");
                entregaDireta = lista.length
                  ? {
                    texto: `**Seus lembretes (${lista.length}):**\n${lista.slice(0, 8).map((x) => `- ${String(x.titulo ?? "").slice(0, 90)} — ${fmt(x.quando)}`).join("\n")}${lista.length > 8 ? `\n- e mais ${lista.length - 8}` : ""}\n\nPainel completo em /lembretes.`,
                  }
                  : { texto: "Você não tem lembretes em aberto. Pede assim: \"me lembre de X amanhã às 9h\"." };
              } else if (l?.id) {
                const quandoTxt = l.quando
                  ? new Date(l.quando).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
                  : "sem horário";
                entregaDireta = {
                  quadro: { tipo: "lembrete", dados: l },
                  texto: `Anotado: **${String(l.titulo ?? "").slice(0, 90)}** — ${quandoTxt}. Está no seu painel de lembretes.`,
                };
              }
            }
            if (tool.name === "widget" && toolResult?.ok) {
              entregaDireta = {
                quadro: {
                  tipo: "widget",
                  spec: {
                    tipo: toolResult.tipo,
                    titulo: toolResult.titulo,
                    pedido: String((toolResult as Record<string, unknown>).pedido ?? ""),
                  },
                },
                texto: `Criei o **${toolResult.titulo}** e já mandei para o seu painel de widgets.`,
              };
            }
            if (tool.name === "arquivo" && toolResult?.ok) {
              entregaDireta = {
                quadro: { tipo: "arquivo", nome: toolResult.nome, mime: toolResult.mime, conteudo: toolResult.conteudo },
                texto: `Gerei o arquivo **${toolResult.nome}** (${toolResult.bytes} bytes). Baixe pelo cartão na conversa.`,
              };
            }
            if (tool.name === "imagem") {
              imagemEntregue = true;
              const url = String(toolResult.url ?? toolResult.imagem ?? toolResult.data_url ?? toolResult.dataUrl ?? "");
              if (url) controller.enqueue(legado ? sse({ imagem: url }) : tDados({ tipo: "imagem", url }));
            }
            for (const f of fontes) fontesColetadas.push(f);
            enviaEtapa({
              ferramenta: tool.name,
              titulo: rotuloFerramenta(tool.name),
              estado: "concluida",
              detalhe: tool.name === "web_pesquisar" ? `${fontes.length} fonte(s) encontrada(s)` : "resultado obtido",
              entrada: resumoDoPedido(tool), // texto humano, nunca JSON do payload
              saida: resumirResultado(tool.name, toolResult),
              ms: Date.now() - t0,
              fontes,
              quando: new Date().toISOString(),
            });
            // "Vendo": abre a fonte e le o conteudo real (pula redirecionadores do Google News)
            if (tool.name === "web_pesquisar" && fontes.length && toolContexts.length < 3) {
              const candidatos = fontes.filter((f) => !/news\.google\.com|google\.com\/url|bing\.com/i.test(f.url)).slice(0, 2);
              for (const cand of candidatos) {
                if (streamCancelado) break; // não lê fonte nova após cancelar
                const tv = Date.now();
                enviaEtapa({ ferramenta: "vendo", titulo: "Lendo a fonte", estado: "executando", detalhe: cand.url.slice(0, 120) });
                const lido = await callTool({ name: "abrir", payload: { url: cand.url } }, userId ?? contaId, jwtDoUsuario, { tier: tierConta, role: roleConta }, sinalExecucao).catch((e) => { if (streamCancelado) return { ok: false }; throw e; });
                if (streamCancelado) break;
                const trecho = String((lido as Record<string, unknown>)?.texto ?? (lido as Record<string, unknown>)?.conteudo ?? (lido as Record<string, unknown>)?.markdown ?? "").replace(/\s+/g, " ").trim();
                const util = lido?.ok && trecho.length >= 200;
                enviaEtapa({
                  ferramenta: "vendo",
                  titulo: "Lendo a fonte",
                  estado: util ? "concluida" : "falhou",
                  detalhe: util ? `${cand.titulo || cand.url} · ${trecho.length} caracteres lidos` : `pagina sem conteudo util (${trecho.length} caracteres)`,
                  ms: Date.now() - tv,
                  fontes: util ? [cand] : [],
                  erro: util ? undefined : "nao consegui extrair o texto da pagina",
                });
                if (util) {
                  toolContexts.push(`CONTEUDO DA PAGINA ${cand.url}\n${trecho.slice(0, 2400)}`);
                  break;
                }
              }
            }
          } else {
            const motivo = String(
              (toolResult as Record<string, unknown>)?.erro ??
              (toolResult as Record<string, unknown>)?.error ??
              "",
            ).slice(0, 160);
            enviaEtapa({
              ferramenta: tool.name,
              titulo: rotuloFerramenta(tool.name),
              estado: "falhou",
              detalhe: motivo || "ferramenta respondeu sem detalhe",
              entrada: resumoDoPedido(tool), // texto humano, nunca JSON do payload
              saida: motivo,
              erro: motivo || `${rotuloFerramenta(tool.name)} falhou`,
              ms: Date.now() - t0,
              fontes: [],
              quando: new Date().toISOString(),
            });
            // o modelo precisa saber que falhou e por quê, senão inventa que deu certo
            toolContexts.push(`FERRAMENTA ${rotuloFerramenta(tool.name)} FALHOU: ${motivo || "sem detalhe"}. Diga a verdade ao usuário e não afirme que concluiu.`);
          }

          if (contextText) {
            toolContexts.push(contextText);
          }
        }

        if (streamCancelado) {
          // Ferramenta/resposta direta terminou tarde: nada é entregue nem
          // persistido; o terminal já é (ou será) agent.cancelled.
          await aoCancelarStream?.();
          await fecharStream();
          return;
        }
        if (permissaoPendente) {
          // id null = pedido não registrado no banco: cartão sem botão útil,
          // então o texto não manda tocar em nada — pede para tentar de novo.
          const texto = permissaoPendente.id
            ? `Para ${permissaoPendente.rotulo.toLowerCase()} eu preciso da sua autorização (${permissaoPendente.resumo}). ` +
              `Toque em **Autorizar e executar** no cartão — eu retomo daqui sozinho, sem você repetir o pedido. ` +
              `Se preferir, responda só "pode".`
            : `Para ${permissaoPendente.rotulo.toLowerCase()} eu preciso da sua autorização, mas não consegui registrar o pedido no servidor agora. ` +
              `Nada foi executado. Peça de novo em instantes que eu tento registrar outra vez.`;
          enviaTexto(texto);
          await salvarRespostaDireta(texto);
          enviaFim({ conversationId: convId, model: "permissao", pedido: model, auto: true, fallback: false, tentativas: [] });
          await fecharStream();
          return;
        }

        if (entregaDireta) {
          controller.enqueue(tDados(entregaDireta.quadro));
          enviaTexto(entregaDireta.texto);
          await salvarRespostaDireta(entregaDireta.texto, { quadro: entregaDireta.quadro });
          enviaFim({ conversationId: convId, model: entregaDireta.quadro.tipo, pedido: model, auto: true, fallback: false, tentativas: [] });
          await fecharStream();
          return;
        }

        if (midiaTocando) {
          const titulo = String(midiaTocando.titulo || "").slice(0, 90);
          const temPlayer = Boolean(midiaTocando.embed);
          const textoMidia = temPlayer
            ? `${midiaTocando.aviso ? midiaTocando.aviso + " " : ""}Tocando agora${titulo ? `: **${titulo}**` : ""} (${midiaTocando.provedor}). O player está na conversa — se o som não entrar sozinho, toque em ▶.`
            : `${midiaTocando.aviso ? midiaTocando.aviso + " " : ""}Achei${titulo ? `: **${titulo}**` : ""} no ${midiaTocando.provedor}, mas esse conteúdo não permite tocar aqui dentro. Use "abrir no site" no cartão.`;
          enviaTexto(textoMidia);
          await salvarRespostaDireta(textoMidia, { midia: midiaTocando });
          enviaFim({ conversationId: convId, model: "midia", pedido: model, auto: true, fallback: false, tentativas: [] });
          await fecharStream();
          return;
        }

        if (capturaEntregue) {
          const textoPrint = `Aqui está o print de ${capturaEntregue.alvo} (${capturaEntregue.provedor}).`;
          enviaTexto(textoPrint);
          await salvarRespostaDireta(textoPrint);
          enviaFim({ conversationId: convId, model: "print", pedido: model, auto: true, fallback: false, tentativas: [] });
          await fecharStream();
          return;
        }

        if (imagemEntregue) {
          const textoImagem = "Pronto, a imagem foi gerada. Se quiser outra versão, é só pedir.";
          enviaTexto(textoImagem);
          await salvarRespostaDireta(textoImagem);
          enviaFim({ conversationId: convId, model: "imagem", pedido: model, auto: true, fallback: false, tentativas: [] });
          await fecharStream();
          return;
        }

        if (toolContexts.length > 0) {
          // cuidado: o prompt enviado é partesFinal (versão enxuta); empurrar em systemParts
          // fazia o contexto das ferramentas nunca chegar ao modelo
          partesFinal.push(
            `CONTEXTO OBTIDO DAS FERRAMENTAS AO VIVO (${new Date().toISOString()}):\n${toolContexts.join("\n\n")}\n\nREQUISITO OBRIGATÓRIO: Responda ao usuário utilizando as informações fornecidas no contexto das ferramentas. Se houver fontes, cite-as explicitamente com seus nomes/links.`
          );
          llmMessages[0] = { role: "system", content: partesFinal.join("\n\n") };
        }

        // Abre o stream em um modelo específico, resolvendo provedor e chave.
        const abrir = async (mid: string, provider: string, sinal: AbortSignal) => {
          const prov = providerOf(provider);
          if (!prov) throw new Error(`provedor ${provider} sem chave`);
          const r = await fetch(`${prov.baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${Deno.env.get(prov.keyEnv)!}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: mid,
              messages: llmMessages,
              max_tokens: limiteSaida,
              temperature: 0.7,
              stream: true,
            }),
            signal: sinal,
          });
          if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
          return r;
        };

        // ---- HEDGE de verdade até o 1º TOKEN ----
        // Antes era fila sequencial (pior caso ~111s): cada candidato esperava o
        // anterior estourar o timeout. Agora: o 1º entra; se em hedgeMs(tier)
        // (2,5s rápido/equilibrado, 4s potente) ele não entregou token, o próximo
        // entra EM PARALELO; quem entregar o 1º token vence e os perdedores são
        // cancelados SEM registrar falha (cancelamento não é culpa do modelo).
        // Deadline de 8s por candidato até o 1º token (headers não contam) e
        // orçamento total de 25s para a fase inteira.
        type Lancado = {
          cand: (typeof fila)[number];
          ctrl: AbortController;
          t0: number;
          reader: ReadableStreamDefaultReader<Uint8Array> | null;
          prefixo: Uint8Array[]; // chunks já lidos até o 1º token (repetidos no loop principal)
          encerrado: boolean;
          raciocinou: boolean; // já entregou raciocínio (vivo, mas ainda sem texto)
          tConteudo: number; // quando o 1º conteúdo chegou (latência de saúde)
          prazoTimer: ReturnType<typeof setTimeout> | null;
          registro: { id: string; estado: "" | "!" | "~" };
        };
        const registros: { id: string; estado: "" | "!" | "~" }[] = [];
        let usado = "";
        let ultimoErro = "";

        // Só CONTEÚDO (ou tool_call) vence o hedge. Raciocínio sozinho NÃO
        // vence: em 2026-12-30 bolt/lightning ganhavam assim, cancelavam os
        // modelos saudáveis em paralelo e no fim não havia texto final.
        // Quem só raciocina continua vivo (prazo estendido uma vez, abaixo)
        // e pode vencer se o texto chegar; o próximo da fila já entrou pelo
        // hedge e um saudável com texto assume antes.
        const explicitoId = fila.find((m) => m.id.toLowerCase() === model.toLowerCase())?.id ?? null;
        const classificarChunk = (texto: string): { conteudo: boolean; raciocinio: boolean } => {
          let raciocinio = false;
          for (const linha of texto.split("\n")) {
            const t = linha.trim();
            if (!t.startsWith("data:")) continue;
            const payload = t.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const delta = JSON.parse(payload)?.choices?.[0]?.delta;
              if (typeof delta?.content === "string" && delta.content.trim()) return { conteudo: true, raciocinio };
              if (delta?.tool_calls?.length) return { conteudo: true, raciocinio };
              if (delta?.reasoning_content || delta?.reasoning) raciocinio = true;
            } catch { /* fragmento parcial */ }
          }
          return { conteudo: false, raciocinio };
        };

        const vencedor = await new Promise<Lancado | null>((resolver) => {
          const prazoTotal = Date.now() + orcamentoMs();
          const lancados: Lancado[] = [];
          // cancelamento do cliente aborta todos os candidatos em voo
          abortarGeracao = () => {
            for (const l of lancados) {
              try { l.ctrl.abort(); } catch { /* já abortado */ }
              l.reader?.cancel().catch(() => {});
            }
          };
          if (streamCancelado) abortarGeracao();
          const timers: ReturnType<typeof setTimeout>[] = [];
          let proximo = 0;
          let ativos = 0;
          let decidido = false;

          const encerrar = (v: Lancado | null) => {
            if (decidido) return;
            decidido = true;
            for (const t of timers) clearTimeout(t);
            for (const l of lancados) {
              if (l === v || l.encerrado) continue;
              l.encerrado = true;
              l.registro.estado = "~"; // cancelado pelo hedge: não é falha
              try { l.ctrl.abort(); } catch { /* já abortado */ }
              l.reader?.cancel().catch(() => {});
            }
            resolver(v);
          };

          const falhou = (l: Lancado, nome: string) => {
            if (streamCancelado) {
              // Cancelamento do cliente não é falha do modelo e não lança
              // o próximo candidato (antes o hedge seguia após cancelar).
              if (!l.encerrado) { l.encerrado = true; l.registro.estado = "~"; ativos--; }
              if (ativos === 0) encerrar(null);
              return;
            }
            if (decidido || l.encerrado) return;
            l.encerrado = true;
            ativos--;
            l.registro.estado = "!";
            ultimoErro = `${nome} em ${l.cand.id}`;
            registrar(svc, l.cand.id, false, Date.now() - l.t0, nome);
            if (proximo < fila.length && Date.now() < prazoTotal) lancar();
            else if (ativos === 0) encerrar(null);
          };

          const lancar = () => {
            if (decidido || streamCancelado || proximo >= fila.length) return;
            const cand = fila[proximo++];
            const registro = { id: cand.id, estado: "" as "" | "!" | "~" };
            registros.push(registro);
            const l: Lancado = {
              cand, ctrl: new AbortController(), t0: Date.now(),
              reader: null, prefixo: [], encerrado: false, raciocinou: false, tConteudo: 0,
              prazoTimer: null, registro,
            };
            lancados.push(l);
            ativos++;

            // deadline até o 1º token de CONTEÚDO deste candidato (limitado
            // pelo orçamento). Se ele entregar raciocínio, o prazo é
            // estendido uma vez: modelo de raciocínio legítimo não é morto
            // por pensar antes de escrever — mas também não bloqueia os
            // outros, que já entraram pelo hedge.
            const armarPrazo = (ms: number) => {
              if (l.prazoTimer) clearTimeout(l.prazoTimer);
              l.prazoTimer = setTimeout(() => {
                if (streamCancelado) return;
                try { l.ctrl.abort(); } catch { /* idem */ }
                falhou(l, l.raciocinou ? "timeout só-raciocínio" : "timeout 1º token");
              }, Math.max(Math.min(ms, prazoTotal - Date.now()), 0));
              timers.push(l.prazoTimer);
            };
            armarPrazo(timeoutMs());

            // hedge: próximo candidato entra em paralelo se este demorar
            if (proximo < fila.length) {
              timers.push(setTimeout(() => {
                if (!decidido && !l.encerrado) lancar();
              }, hedgeMs(cand.tier)));
            }

            (async () => {
              try {
                const r = await abrir(cand.id, cand.provider, combinarSinais(l.ctrl.signal, sinalExecucao));
                const reader = r.body!.getReader();
                l.reader = reader;
                const dec = new TextDecoder();
                let buf = "";
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) throw new Error(l.raciocinou ? "só-raciocínio" : "stream vazio");
                  l.prefixo.push(value);
                  buf += dec.decode(value, { stream: true });
                  const classe = classificarChunk(buf);
                  if (classe.raciocinio && !l.raciocinou) {
                    l.raciocinou = true;
                    armarPrazo(timeoutMs()); // pensando: ganha um prazo a mais p/ escrever
                  }
                  // modelo explicitamente pedido pelo usuário: raciocínio
                  // dele também vence (a validação/fallback abaixo ainda
                  // garante texto final); no auto, só conteúdo vence.
                  if (classe.conteudo || (classe.raciocinio && cand.id === explicitoId)) {
                    if (decidido) return;
                    l.encerrado = true;
                    l.tConteudo = Date.now();
                    usado = cand.id;
                    // NÃO registra sucesso aqui: 1º token de conteúdo ainda
                    // pode truncar ("pr"). Saúde só é registrada depois que
                    // o texto final é validado (ou falha: vazio/truncado).
                    encerrar(l);
                    return;
                  }
                  const corte = buf.lastIndexOf("\n");
                  if (corte >= 0) buf = buf.slice(corte + 1); // só guarda a linha parcial
                }
              } catch (e) {
                if (streamCancelado) { falhou(l, "cancelado"); return; }
                if (decidido) return;
                const nome = l.ctrl.signal.aborted
                  ? (l.raciocinou ? "timeout só-raciocínio" : "timeout 1º token")
                  : ((e as Error)?.message ?? "falha");
                falhou(l, nome);
              }
            })();
          };

          timers.push(setTimeout(() => {
            if (streamCancelado) { encerrar(null); return; }
            if (!decidido) ultimoErro = `orçamento de ${Math.round(orcamentoMs() / 1000)}s até o 1º token esgotado`;
            encerrar(null);
          }, orcamentoMs()));

          lancar();
        });

        const tentativasFeitas = registros.map((r) => r.id + r.estado);
        enviaModelo(usado || "auto", tentativasFeitas);

        // Sem vencedor (todos só raciocinaram / timeout / erro) NÃO é erro
        // final: cai para a conferência com fallback em modelo saudável,
        // abaixo. Antes o usuário recebia erro com HTTP 200.
        let full = "";
        let finishReason: string | null = null;
        let viuDone = false;
        let cortado = false;
        let houveRaciocinio = false;
        // Texto curto fica SEGURADO até validar: se truncar ("pr"), ele é
        // descartado sem nunca aparecer e o fallback escreve limpo. A
        // partir de SEGURAR_TEXTO_CHARS o stream libera e segue ao vivo
        // (texto desse tamanho já é resposta, mesmo se cortar no teto).
        let segurado = "";
        let textoLiberado = false;
        const liberarTexto = () => {
          if (textoLiberado || streamCancelado) return;
          textoLiberado = true;
          if (segurado) enviaTexto(segurado);
          segurado = "";
        };
        const emissor = criarEmissorLimpo((t) => {
          if (textoLiberado) enviaTexto(t);
          else segurado += t;
        });

        if (vencedor?.reader) {
          const reader = vencedor.reader;
          const decoder = new TextDecoder();
          let buffer = "";
          const prefixo = [...vencedor.prefixo];
          // timeout de ócio: 15s sem chunk aborta o stream (parcial avaliado abaixo)
          const lerComOcio = async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                reader.read(),
                new Promise<never>((_, rejeitar) => {
                  timer = setTimeout(() => rejeitar(new Error("ocio-stream")), ocioStreamMs());
                }),
              ]);
            } finally { clearTimeout(timer); }
          };
          while (true) {
            if (streamCancelado) break; // prefixo/chunk tardio não é processado nem entregue
            let chunk: { done: boolean; value?: Uint8Array };
            if (prefixo.length) {
              chunk = { done: false, value: prefixo.shift() };
            } else {
              try {
                chunk = await lerComOcio();
              } catch {
                try { vencedor.ctrl.abort(); } catch { /* já abortado */ }
                if (!streamCancelado) cortado = true; // ócio: avalia o parcial (pode ir p/ fallback)
                break;
              }
            }
            const { done, value } = chunk;
            if (done || !value) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data:")) continue;
              const payload = trimmed.slice(5).trim();
              if (payload === "[DONE]") { viuDone = true; continue; }
              try {
                const parsed = JSON.parse(payload);
                const escolha = parsed?.choices?.[0];
                if (escolha?.finish_reason) finishReason = String(escolha.finish_reason);
                const delta = escolha?.delta?.content;
                const pensamento = escolha?.delta?.reasoning_content ?? escolha?.delta?.reasoning;
                if (pensamento) { houveRaciocinio = true; enviaRaciocinio(String(pensamento)); }
                if (delta) {
                  full += delta;
                  emissor.push(delta);
                  if (emissor.texto.length >= SEGURAR_TEXTO_CHARS) liberarTexto();
                }
              } catch { /* ignora fragmentos parciais */ }
            }
          }
          if (!finishReason && !viuDone) cortado = true;
        }

        // texto limpo (sem markup de ferramenta) é o que conta como resposta
        full = full ? emissor.texto : "";
        const avaliacao = avaliarTextoFinal({
          texto: full,
          finishReason,
          raciocinio: houveRaciocinio || Boolean(vencedor?.raciocinou),
          cortado,
        });
        let textoValido = avaliacao.ok;
        if (textoValido && !streamCancelado) {
          liberarTexto(); // resposta curta boa ("Sim.") sai agora
          if (vencedor) registrar(svc, vencedor.cand.id, true, (vencedor.tConteudo || Date.now()) - vencedor.t0);
        }
        // inválido: segurado é descartado (nunca foi emitido) e a
        // conferência abaixo busca texto em outro modelo. A falha do
        // vencedor é registrada lá, depois de saber se ele pediu
        // ferramenta em XML (nesse caso ele não "falhou": pediu ação).

        // o modelo pediu uma ferramenta em XML: executa de verdade e devolve o resultado a ele
        let ferramentasDoModelo = 0;
        if (!entregaDireta && !full && !streamCancelado) {
          const pedidos = lerChamadasDoModelo(emissor.bruto);
          for (const p of pedidos.slice(0, 2)) {
            if (streamCancelado) break;
            const nome = APELIDOS_DE_FERRAMENTA[p.nome] ?? p.nome;
            if (!FERRAMENTAS_DO_MODELO.includes(nome)) continue;
            // defesa: mesmo se a whitelist do modelo crescer, Computador/
            // Codex de conta free não executa por aqui
            if (recursoDaFerramenta(nome) && !avancadoLiberado) continue;
            // consentimento vale também p/ ferramenta pedida pelo modelo:
            // bloqueado/leve/crítico não executa sem o cartão (ex.: imagem)
            const baseModelo = await politicaDa(donosPermissao, nome);
            const politicaModelo = papel === "dev" && baseModelo === "leve" ? "livre" : baseModelo;
            if (politicaModelo !== "livre") {
              llmMessages.push({ role: "system",
                content: `A ferramenta ${nome} NÃO foi executada: política "${politicaModelo}" exige autorização do usuário no cartão. Diga isso em uma frase, sem afirmar que executou.` });
              continue;
            }
            const t0 = Date.now();
            enviaEtapa({
              ferramenta: nome,
              titulo: `Ferramenta pedida pelo modelo: ${nome}`,
              estado: "executando",
              detalhe: Object.values(p.args).join(" · ").slice(0, 120),
            });
            try {
              ferramentasDoModelo++;
              const r = await callTool({ name: nome, payload: p.args }, userId ?? contaId, conta ? null : jwtDoUsuario, { tier: tierConta, role: roleConta }, sinalExecucao);
              if (streamCancelado) break;
              const saida = processToolResult(nome, p.args, r);
              for (const f of saida.fontes) fontesColetadas.push(f);
              llmMessages.push({
                role: "system",
                content: `${saida.contextText}\n\nColetado agora: ${new Date().toISOString()}. Ao responder, cite cada fonte com link e a data de publicacao dela.`,
              });
              enviaEtapa({
                ferramenta: nome,
                titulo: `Ferramenta pedida pelo modelo: ${nome}`,
                estado: (r as any)?.ok === false ? "falhou" : "concluida",
                detalhe: (r as any)?.ok === false ? String((r as any)?.erro ?? "falha") : `${saida.fontes.length} fonte(s)`,
                ms: Date.now() - t0,
              });
            } catch (e) {
              if (streamCancelado) break;
              enviaEtapa({
                ferramenta: nome,
                titulo: `Ferramenta pedida pelo modelo: ${nome}`,
                estado: "falhou",
                detalhe: String((e as Error)?.message ?? e).slice(0, 120),
                ms: Date.now() - t0,
              });
            }
          }
        }

        // ---- conferência com fallback de texto ----
        // Entra quando o stream não entregou texto final válido (vazio,
        // só-raciocínio, truncado, sem vencedor) ou quando o modelo pediu
        // ferramenta em XML e agora precisa sintetizar. Correções vs. antes:
        // quem falhou NÃO é o primeiro do retry; candidatos vêm do catálogo
        // inteiro ordenados por saúde (saudável fora da fila do hedge é
        // achado); cada candidato tem timeout e catch próprios (timeout de
        // um não mata a fila nem o parcial já obtido); saúde é registrada
        // por tentativa, então model_health passa a refletir a verdade.
        if (!textoValido && !entregaDireta && !streamCancelado) {
          const motivo = ferramentasDoModelo
            ? "sintetizando o resultado da ferramenta"
            : avaliacao.motivo === "json-ferramenta"
              ? "o modelo devolveu a chamada da ferramenta em JSON"
              : avaliacao.motivo === "so-raciocinio"
              ? "o modelo devolveu apenas raciocínio"
              : avaliacao.motivo === "truncado"
                ? "a resposta veio truncada"
                : vencedor
                  ? "o modelo respondeu vazio"
                  : `nenhum modelo entregou texto (${ultimoErro || "sem vencedor"})`;
          enviaEtapa({
            ferramenta: "conferindo",
            titulo: "Pedindo a resposta em texto",
            estado: "executando",
            detalhe: motivo,
          });
          if (vencedor && !ferramentasDoModelo) {
            registrar(svc, vencedor.cand.id, false, Date.now() - vencedor.t0, avaliacao.motivo);
          }
          // quem já falhou nesta resposta não volta; se o vencedor só pediu
          // ferramenta, ele pode sintetizar (entra ordenado por saúde)
          const jaFalharam = registros.filter((r) => r.estado === "!").map((r) => r.id);
          const excluir = ferramentasDoModelo ? jaFalharam : [...jaFalharam, ...(usado ? [usado] : [])];
          const candidatos = await candidatosFallbackTexto(svc, excluir).catch(() => []);
          const resultado = await executarFallbackTexto(
            candidatos,
            async (candR, limiteMs) => {
              const prov = providerOf(candR.provider);
              if (!prov) throw new Error(`provedor ${candR.provider} sem chave`);
              const r2 = await fetch(`${prov.baseUrl}/chat/completions`, {
                method: "POST",
                headers: { "Authorization": `Bearer ${Deno.env.get(prov.keyEnv)!}`, "Content-Type": "application/json" },
                body: JSON.stringify({
                  model: candR.id,
                  messages: [
                    ...llmMessages,
                    { role: "user", content: "Responda agora em português, apenas com a resposta final em texto, completa e direta. Não use raciocínio." },
                  ],
                  max_tokens: limiteSaida,
                  temperature: 0.5,
                  stream: false,
                }),
                signal: sinalComTimeout(sinalExecucao, Math.max(limiteMs, 1)),
              });
              if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
              const d2 = await r2.json().catch(() => null);
              const msg = d2?.choices?.[0]?.message;
              const bruto = msg?.content;
              const texto2 = typeof bruto === "string"
                ? bruto
                : Array.isArray(bruto)
                  ? bruto.map((parte: any) => String(parte?.text ?? "")).join("")
                  : "";
              return {
                texto: texto2,
                finishReason: d2?.choices?.[0]?.finish_reason ?? null,
                raciocinio: Boolean(msg?.reasoning_content ?? msg?.reasoning),
              };
            },
            { parcialInicial: avaliacao.motivo === "truncado" ? avaliacao.texto : null, sinal: sinalExecucao },
          );
          for (const t of resultado.tentativas) {
            registrar(svc, t.id, t.ok, t.ms, t.ok ? undefined : (t.detalhe ?? t.motivo));
            tentativasFeitas.push(t.id + (t.ok ? "" : "!"));
          }
          if (streamCancelado) {
            await aoCancelarStream?.();
            await fecharStream();
            return;
          }
          if (ferramentasDoModelo && vencedor &&
              !resultado.tentativas.some((t) => t.id === vencedor.cand.id)) {
            registrar(svc, vencedor.cand.id, false, Date.now() - vencedor.t0, "sem-texto-apos-ferramenta");
          }
          if (resultado.texto) {
            // fallback também passa pelo filtro: JSON de ação não vaza
            // nem vira a resposta persistida
            full = limparTextoModelo(resultado.texto).trim();
            textoValido = resultado.motivoFinal === "ok" && Boolean(full);
            if (resultado.modelo && resultado.modelo !== usado) {
              const modeloAnterior = usado;
              usado = resultado.modelo;
              // origem real: quem estava valendo antes do fallback de texto
              // (vazio = sem vencedor; aí a origem sai das tentativas)
              enviaModelo(usado, tentativasFeitas, modeloAnterior || undefined);
            }
            enviaTexto(full);
            enviaEtapa({
              ferramenta: "conferindo",
              titulo: "Pedindo a resposta em texto",
              estado: textoValido ? "concluida" : "falhou",
              detalhe: textoValido
                ? `${full.length} caracteres com ${usado}`
                : "mantive o melhor parcial obtido",
            });
          } else {
            // último recurso honesto: nunca terminar sem texto final
            full = "Não consegui montar a resposta em texto agora (os modelos não devolveram texto final). Tenta de novo em instantes?";
            if (!usado) usado = "auto";
            enviaTexto(full);
            enviaEtapa({
              ferramenta: "conferindo",
              titulo: "Pedindo a resposta em texto",
              estado: "falhou",
              detalhe: "os modelos responderam vazio",
            });
          }
        }

        // Cancelado pelo cliente: desfecho único é agent.cancelled (já
        // persistido no cancel()). Não grava resposta, não emite fim/erro —
        // histórico cancelado não aparece depois com resposta completa.
        if (streamCancelado) {
          await aoCancelarStream?.(); // idempotente: portão garante terminal único
          await fecharStream();
          return;
        }
        // persiste a resposta completa (com embedding, se houver) — em segundo
        // plano quando possível: o usuário não espera embedding+insert para ver
        // o fim da resposta. Embedding com teto de 1,2s.
        if (full) {
          if (userId && convId) {
            const persistir = (async () => {
              let replyEmbedding: number[] | null = null;
              try {
                const embRes = await fetch(`${baseUrl}/embeddings`, {
                  method: "POST",
                  headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
                  body: JSON.stringify({ model: embedModel, input: full.slice(0, 2000) }),
                  signal: sinalComTimeout(sinalExecucao, 1200),
                });
                const embData = await embRes.json().catch(() => null);
                if (embRes.ok && Array.isArray(embData?.data?.[0]?.embedding)) {
                  replyEmbedding = embData.data[0].embedding;
                }
              } catch { /* opcional */ }
              if (sinalExecucao.aborted) return; // cancelou durante o embedding: não grava
              await svc.from("messages").insert({
                conversation_id: convId,
                role: "assistant",
                content: full,
                ...(replyEmbedding ? { embedding: replyEmbedding } : {}),
              }).abortSignal(sinalExecucao);
            })();
            if (!segundoPlano(persistir)) await persistir.catch(() => {});
          }
          {
            const citou = fontesColetadas.some((f) => {
              try { return full.includes(new URL(f.url).hostname.replace(/^www\./, "")); } catch { return false; }
            });
            enviaEtapa({
              ferramenta: "conferindo",
              titulo: "Conferindo a resposta",
              estado: "concluida",
              detalhe: fontesColetadas.length
                ? citou
                  ? `resposta conferida e apoiada em ${fontesColetadas.length} fonte(s)`
                  : `respondi com ${fontesColetadas.length} fonte(s) coletada(s)`
                : toolsToRun.length
                  ? `resposta pronta com ${toolsToRun.length} ferramenta(s)`
                  : "respondi direto, sem ferramentas",
              ms: Date.now() - (inicioDoPedido ?? Date.now()),
            });
          }
          enviaFim({
            papel,
            conversationId: convId,
            model: usado,
            pedido: model,
            auto: rota.auto,
            modo: plano.modo,
            intencao: plano.classificacao.intencao,
            agente: plano.classificacao.agente,
            fallback: tentativasFeitas.length > 1 || (!rota.auto && usado !== model),
            tentativas: tentativasFeitas,
          });
        } else {
          enviaErro("O provedor de IA não retornou conteúdo.");
        }
        await fecharStream();
      } catch (err) {
        if (streamCancelado) {
          liberarExecucao();
          await aoCancelarStream?.();
          await fecharStream();
          return;
        }
        // erro real precisa aparecer: antes a exceção era engolida e o usuario
        // recebia sempre a mesma frase, sem log e sem pista para o suporte
        const nome = String((err as Error)?.name ?? "erro");
        const msg = String((err as Error)?.message ?? err).slice(0, 160);
        registrarLog({
          servico: "chat", evento: "falha_stream", nivel: "error", execucaoId,
          erroCodigo: nome.slice(0, 60), duracaoMs: Date.now() - inicioRequisicao,
        });
        liberarExecucao();
        enviaErro(`Sem conexão com o provedor de IA (${nome}: ${msg}).`);
        await fecharStream();
      }
    },
    cancel() {
      // cliente desconectou/cancelou: persiste agent.cancelled (sem
      // enqueue); a gravação vai via waitUntil e, sem ele, a promessa
      // devolvida segura o encerramento até o insert terminar (com teto)
      return aoCancelarStream?.();
    },
  });

  return new Response(stream, { headers: { ...sseHeaders, ...headersCorrelacao(execucaoId) } });
});
