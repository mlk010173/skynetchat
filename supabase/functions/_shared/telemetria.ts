// Telemetria real do backend (helpers puros, sem I/O): agregações de
// api_log / uso_modelos / model_health e derivação de incidentes e
// diagnóstico a partir do que foi medido. Nada aqui inventa número:
// sem amostra, o campo é null; sem tabela, "Não medido" estruturado.
// Importável no Node (testes) e no Deno (Edge Function status).

export type LinhaApiLog = {
  rota?: unknown;
  status?: unknown;
  ms?: unknown;
  created_at?: unknown;
};

export type LinhaUsoModelo = {
  modelo?: unknown;
  duracao_ms?: unknown;
  criado_em?: unknown;
  tentativas?: unknown;
};

export type LinhaSaudeModelo = {
  model_id?: unknown;
  ok?: unknown;
  fail?: unknown;
  avg_ms?: unknown;
  cooldown_until?: unknown;
  updated_at?: unknown;
};

export type ServicoMedido = {
  id: string;
  nome: string;
  ok: boolean | null; // null = não medido (ex.: sem configuração)
  ms: number | null;
  status: number | null;
  erro: string | null;
  medido_em: string;
};

const numero = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

const arred = (n: number, casas = 1) => {
  const f = 10 ** casas;
  return Math.round(n * f) / f;
};

/** Percentil por posto mais próximo (nearest-rank). null sem amostras. */
export function percentil(valores: number[], p: number): number | null {
  const limpos = valores.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!limpos.length) return null;
  const posto = Math.min(limpos.length, Math.max(1, Math.ceil((p / 100) * limpos.length)));
  return limpos[posto - 1];
}

export type ResumoLatencia = {
  amostras: number;
  media_ms: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
  max_ms: number | null;
};

export function resumoLatencia(valores: Array<number | null | undefined>): ResumoLatencia {
  const limpos = valores.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (!limpos.length) {
    return { amostras: 0, media_ms: null, p50_ms: null, p95_ms: null, p99_ms: null, max_ms: null };
  }
  const soma = limpos.reduce((a, b) => a + b, 0);
  return {
    amostras: limpos.length,
    media_ms: arred(soma / limpos.length),
    p50_ms: percentil(limpos, 50),
    p95_ms: percentil(limpos, 95),
    p99_ms: percentil(limpos, 99),
    max_ms: Math.max(...limpos),
  };
}

/** Estrutura honesta para fonte que não pôde ser medida. */
export function naoMedido(motivo: string) {
  return { medido: false as const, rotulo: "Não medido", motivo };
}

/** Rota sem query/fragmento e com teto — query pode carregar dado sensível. */
const ROTAS_CONHECIDAS = new Set([
  "/api", "/mcp", "/chat", "/status", "/models", "/conversations", "/auth", "/auth-code",
  "/agent", "/agent-exec", "/computer", "/sandbox", "/devtool", "/imagem", "/midia", "/video",
  "/integracoes", "/conectores", "/email", "/memorias", "/permissoes", "/lembretes", "/crm",
]);
export function sanitizarRota(rota: unknown): string {
  const bruta = typeof rota === "string" ? rota.trim() : "";
  if (!bruta) return "(sem rota)";
  const limpa = bruta.split(/[?#]/)[0].slice(0, 120);
  if (ROTAS_CONHECIDAS.has(limpa)) return limpa;
  const mcp = limpa.match(/^\/mcp:([a-z0-9_.-]{1,60})$/i);
  if (mcp) return `/mcp:${mcp[1].toLowerCase()}`;
  return "(outra)";
}

const pct = (parte: number, total: number): number | null =>
  total > 0 ? arred((parte / total) * 100, 2) : null;

type BaldeHora = { hora: string; chamadas: number; erros: number; latencias: number[] };

/** 24 baldes horários terminando na hora atual (UTC), mesmo vazios. */
function historicoHorario(
  itens: Array<{ em: unknown; erro: boolean; ms: number | null }>,
  agoraMs: number,
) {
  const horaAtual = Math.floor(agoraMs / 3600_000) * 3600_000;
  const baldes: BaldeHora[] = Array.from({ length: 24 }, (_, i) => ({
    hora: new Date(horaAtual - (23 - i) * 3600_000).toISOString(),
    chamadas: 0,
    erros: 0,
    latencias: [],
  }));
  const porHora = new Map(baldes.map((b) => [b.hora, b]));
  for (const item of itens) {
    const t = typeof item.em === "string" ? Date.parse(item.em) : NaN;
    if (!Number.isFinite(t)) continue;
    const chave = new Date(Math.floor(t / 3600_000) * 3600_000).toISOString();
    const balde = porHora.get(chave);
    if (!balde) continue;
    balde.chamadas++;
    if (item.erro) balde.erros++;
    if (item.ms !== null) balde.latencias.push(item.ms);
  }
  return baldes.map((b) => ({
    hora: b.hora,
    chamadas: b.chamadas,
    erros: b.erros,
    sucesso_pct: pct(b.chamadas - b.erros, b.chamadas),
    media_ms: resumoLatencia(b.latencias).media_ms,
    p95_ms: percentil(b.latencias, 95),
  }));
}

/**
 * Telemetria 24h da api_log (rota, status, ms, created_at).
 * Sucesso = status < 400. Linhas sem status válido contam no total,
 * mas fora de sucesso/erro (status_desconhecido).
 */
export function telemetriaApiLog(linhas: LinhaApiLog[], agoraMs = Date.now()) {
  const total = linhas.length;
  let sucessos = 0;
  let erros = 0;
  let desconhecidos = 0;
  const errosPorStatus = new Map<number, number>();
  const porRota = new Map<string, { chamadas: number; erros: number; latencias: number[] }>();
  const latencias: Array<number | null> = [];

  for (const l of linhas) {
    const status = numero(l.status);
    const ms = numero(l.ms);
    latencias.push(ms !== null && ms >= 0 ? ms : null);
    const ehErro = status !== null && status >= 400;
    if (status === null) desconhecidos++;
    else if (ehErro) {
      erros++;
      errosPorStatus.set(status, (errosPorStatus.get(status) ?? 0) + 1);
    } else sucessos++;

    const rota = sanitizarRota(l.rota);
    const agg = porRota.get(rota) ?? { chamadas: 0, erros: 0, latencias: [] };
    agg.chamadas++;
    if (ehErro) agg.erros++;
    if (ms !== null && ms >= 0) agg.latencias.push(ms);
    porRota.set(rota, agg);
  }

  return {
    medido: true as const,
    janela_horas: 24,
    chamadas: total,
    sucessos,
    erros,
    status_desconhecido: desconhecidos,
    sucesso_pct: pct(sucessos, sucessos + erros),
    taxa_erro: sucessos + erros > 0 ? arred(erros / (sucessos + erros), 3) : null,
    erros_http: [...errosPorStatus.entries()]
      .map(([status, quantidade]) => ({ status, quantidade, pct_dos_erros: pct(quantidade, erros) }))
      .sort((a, b) => b.quantidade - a.quantidade || a.status - b.status),
    latencia: resumoLatencia(latencias),
    por_rota: [...porRota.entries()]
      .map(([rota, a]) => ({
        rota,
        chamadas: a.chamadas,
        erros: a.erros,
        sucesso_pct: pct(a.chamadas - a.erros, a.chamadas),
        latencia: resumoLatencia(a.latencias),
      }))
      .sort((a, b) => b.chamadas - a.chamadas)
      .slice(0, 20),
    historico_horario: historicoHorario(
      linhas.map((l) => {
        const s = numero(l.status);
        const ms = numero(l.ms);
        return { em: l.created_at, erro: s !== null && s >= 400, ms: ms !== null && ms >= 0 ? ms : null };
      }),
      agoraMs,
    ),
  };
}

export type TelemetriaApi = ReturnType<typeof telemetriaApiLog>;

/**
 * Telemetria 24h de uso_modelos (modelo, duracao_ms, criado_em,
 * tentativas) cruzada com model_health para cooldown real.
 */
export function telemetriaUsoModelos(
  linhas: LinhaUsoModelo[],
  saude: LinhaSaudeModelo[],
  agoraMs = Date.now(),
) {
  const porModelo = new Map<string, { execucoes: number; latencias: number[]; tentativas: number[] }>();
  const latencias: Array<number | null> = [];
  const tentativasTodas: number[] = [];

  for (const l of linhas) {
    const modelo = typeof l.modelo === "string" && l.modelo.trim() ? l.modelo.trim().slice(0, 160) : "(sem modelo)";
    const dur = numero(l.duracao_ms);
    const tent = numero(l.tentativas);
    latencias.push(dur !== null && dur >= 0 ? dur : null);
    if (tent !== null && tent >= 0) tentativasTodas.push(tent);
    const agg = porModelo.get(modelo) ?? { execucoes: 0, latencias: [], tentativas: [] };
    agg.execucoes++;
    if (dur !== null && dur >= 0) agg.latencias.push(dur);
    if (tent !== null && tent >= 0) agg.tentativas.push(tent);
    porModelo.set(modelo, agg);
  }

  // cooldown real: model_health.cooldown_until no futuro (1 linha/modelo)
  const saudePorModelo = new Map<string, LinhaSaudeModelo>();
  for (const s of saude) {
    const id = typeof s.model_id === "string" ? s.model_id : "";
    if (id && !saudePorModelo.has(id)) saudePorModelo.set(id, s);
  }
  const emCooldown = [...saudePorModelo.entries()]
    .map(([modelo, s]) => {
      const ate = typeof s.cooldown_until === "string" ? Date.parse(s.cooldown_until) : NaN;
      return { modelo, ateMs: ate, ate: typeof s.cooldown_until === "string" ? s.cooldown_until : null };
    })
    .filter((c) => Number.isFinite(c.ateMs) && c.ateMs > agoraMs)
    .map((c) => ({
      modelo: c.modelo,
      cooldown_ate: c.ate,
      restante_s: Math.ceil((c.ateMs - agoraMs) / 1000),
    }))
    .sort((a, b) => a.restante_s - b.restante_s);
  const cooldownIds = new Set(emCooldown.map((c) => c.modelo));

  const comRetry = tentativasTodas.filter((t) => t > 1).length;
  return {
    medido: true as const,
    janela_horas: 24,
    execucoes: linhas.length,
    latencia: resumoLatencia(latencias),
    tentativas: {
      amostras: tentativasTodas.length,
      media: tentativasTodas.length
        ? arred(tentativasTodas.reduce((a, b) => a + b, 0) / tentativasTodas.length, 2)
        : null,
      max: tentativasTodas.length ? Math.max(...tentativasTodas) : null,
      com_retry: comRetry,
      com_retry_pct: pct(comRetry, tentativasTodas.length),
    },
    por_modelo: [...porModelo.entries()]
      .map(([modelo, a]) => ({
        modelo,
        execucoes: a.execucoes,
        latencia: resumoLatencia(a.latencias),
        tentativas_media: a.tentativas.length
          ? arred(a.tentativas.reduce((x, y) => x + y, 0) / a.tentativas.length, 2)
          : null,
        em_cooldown: cooldownIds.has(modelo),
        falhas_saude: numero(saudePorModelo.get(modelo)?.fail),
      }))
      .sort((a, b) => b.execucoes - a.execucoes)
      .slice(0, 20),
    cooldown: { em_cooldown: emCooldown.length, modelos: emCooldown.slice(0, 20) },
    historico_horario: historicoHorario(
      linhas.map((l) => {
        const dur = numero(l.duracao_ms);
        return { em: l.criado_em, erro: false, ms: dur !== null && dur >= 0 ? dur : null };
      }),
      agoraMs,
    ),
  };
}

export type TelemetriaModelos = ReturnType<typeof telemetriaUsoModelos>;

/** Classifica falha de probe sem vazar URL/chave da mensagem original. */
export function classificarErroProbe(erro: unknown): string {
  const nome = erro instanceof Error ? erro.name : "";
  const msg = erro instanceof Error ? erro.message.toLowerCase() : "";
  if (nome === "TimeoutError" || nome === "AbortError" || msg.includes("timed out") || msg.includes("timeout")) {
    return "timeout";
  }
  if (msg.includes("dns") || msg.includes("name resolution") || msg.includes("getaddrinfo")) return "dns";
  if (msg.includes("certificate") || msg.includes("tls") || msg.includes("ssl")) return "tls";
  return "rede";
}

export type Incidente = {
  id: string;
  severidade: "critica" | "alta" | "media" | "baixa";
  titulo: string;
  detalhe: string;
  fonte: string;
  medido_em: string;
};

export type Diagnostico = {
  codigo: string;
  severidade: Incidente["severidade"];
  titulo: string;
  causa: string;
  sugestao: string;
};

// Limiares de derivação (documentados; não são medição, são regra).
export const LIMIARES = {
  taxaErroAlta: 0.1, // >=10% de erros com amostra mínima
  amostraMinimaErro: 10,
  p95ApiLentoMs: 5_000,
  p95ModeloLentoMs: 30_000,
  retryAltoPct: 25,
};

/**
 * Incidentes e diagnóstico derivados só do medido: probe fora do ar,
 * modelo em cooldown, taxa de erro/latência acima do limiar, fonte
 * não medida. Sem evidência, lista vazia — nunca incidente inventado.
 */
export function derivarIncidentesEDiagnostico(entrada: {
  servicos: ServicoMedido[];
  api: TelemetriaApi | ReturnType<typeof naoMedido> | null;
  modelos: TelemetriaModelos | ReturnType<typeof naoMedido> | null;
  medidoEm: string;
}): { incidentes: Incidente[]; diagnostico: Diagnostico[] } {
  const incidentes: Incidente[] = [];
  const diagnostico: Diagnostico[] = [];
  const { servicos, api, modelos, medidoEm } = entrada;

  for (const s of servicos) {
    if (s.ok === false) {
      incidentes.push({
        id: `servico-fora:${s.id}`,
        severidade: "alta",
        titulo: `${s.nome} não respondeu OK`,
        detalhe: s.status !== null
          ? `Probe retornou HTTP ${s.status} em ${s.ms ?? "?"} ms.`
          : `Probe falhou (${s.erro ?? "erro"}) após ${s.ms ?? "?"} ms.`,
        fonte: "probe",
        medido_em: s.medido_em,
      });
      diagnostico.push({
        codigo: `probe:${s.id}`,
        severidade: "alta",
        titulo: `${s.nome} indisponível ou recusando`,
        causa: s.status !== null
          ? `O endpoint de saúde respondeu HTTP ${s.status}.`
          : `A chamada de saúde falhou por ${s.erro ?? "erro de rede"} (timeout/rede/TLS).`,
        sugestao: s.erro === "timeout"
          ? "Verificar se o serviço está frio/lento (cold start) ou sobrecarregado e repetir a medição."
          : "Verificar o painel/logs do serviço e a configuração da URL/chave usada pelo probe.",
      });
    } else if (s.ok === null) {
      diagnostico.push({
        codigo: `nao-medido:${s.id}`,
        severidade: "baixa",
        titulo: `${s.nome} não medido`,
        causa: `Probe não executado: ${s.erro ?? "sem configuração"}.`,
        sugestao: "Configurar a variável/URL do serviço para habilitar a medição.",
      });
    }
  }

  if (api && api.medido) {
    const amostras = api.sucessos + api.erros;
    if (amostras >= LIMIARES.amostraMinimaErro && (api.taxa_erro ?? 0) >= LIMIARES.taxaErroAlta) {
      const topo = api.erros_http[0];
      incidentes.push({
        id: "api-taxa-erro-alta",
        severidade: "alta",
        titulo: "Taxa de erro da API alta nas últimas 24h",
        detalhe: `${api.erros} erros em ${amostras} chamadas com status (${api.sucesso_pct ?? "?"}% de sucesso)${topo ? `; HTTP ${topo.status} lidera com ${topo.quantidade}` : ""}.`,
        fonte: "api_log",
        medido_em: medidoEm,
      });
      diagnostico.push({
        codigo: "api-taxa-erro",
        severidade: "alta",
        titulo: "Erros HTTP concentrados",
        causa: topo
          ? `HTTP ${topo.status} responde por ${topo.pct_dos_erros ?? "?"}% dos erros registrados.`
          : "Erros distribuídos entre vários status HTTP.",
        sugestao: "Olhar por_rota/erros_http da telemetria e os logs da rota com mais erros antes de mexer em código.",
      });
    }
    if ((api.latencia.p95_ms ?? 0) > LIMIARES.p95ApiLentoMs && api.latencia.amostras >= LIMIARES.amostraMinimaErro) {
      incidentes.push({
        id: "api-p95-lento",
        severidade: "media",
        titulo: "Latência P95 da API acima do limiar",
        detalhe: `P95 de ${api.latencia.p95_ms} ms (limiar ${LIMIARES.p95ApiLentoMs} ms) em ${api.latencia.amostras} amostras.`,
        fonte: "api_log",
        medido_em: medidoEm,
      });
      diagnostico.push({
        codigo: "api-p95",
        severidade: "media",
        titulo: "Cauda de latência da API lenta",
        causa: `P50 ${api.latencia.p50_ms ?? "?"} ms contra P95 ${api.latencia.p95_ms} ms: a cauda, não a mediana, está lenta.`,
        sugestao: "Comparar o P95 por rota para isolar a rota lenta (provedor, banco ou cold start).",
      });
    }
  } else if (api) {
    diagnostico.push({
      codigo: "nao-medido:api_log",
      severidade: "media",
      titulo: "Telemetria da API não medida",
      causa: `Consulta à api_log falhou (${api.motivo}); números de chamadas/erros não estão disponíveis.`,
      sugestao: "Verificar a tabela api_log e as permissões da service role; o restante do status segue medido.",
    });
  }

  if (modelos && modelos.medido) {
    if (modelos.cooldown.em_cooldown > 0) {
      incidentes.push({
        id: "modelos-em-cooldown",
        severidade: "media",
        titulo: "Modelo(s) em cooldown",
        detalhe: `${modelos.cooldown.em_cooldown} modelo(s) fora de rotação agora: ${modelos.cooldown.modelos.map((m) => m.modelo).join(", ")}.`,
        fonte: "model_health",
        medido_em: medidoEm,
      });
      diagnostico.push({
        codigo: "modelos-cooldown",
        severidade: "media",
        titulo: "Cooldown ativo no roteador",
        causa: "model_health.cooldown_until está no futuro para esses modelos (falhas recentes registradas pelo roteador).",
        sugestao: "Aguardar o fim do cooldown ou verificar o provedor; o roteador já desvia para outros modelos.",
      });
    }
    if ((modelos.latencia.p95_ms ?? 0) > LIMIARES.p95ModeloLentoMs && modelos.latencia.amostras >= LIMIARES.amostraMinimaErro) {
      diagnostico.push({
        codigo: "modelos-p95",
        severidade: "media",
        titulo: "Latência P95 dos modelos alta",
        causa: `P95 de ${modelos.latencia.p95_ms} ms em ${modelos.latencia.amostras} execuções nas últimas 24h.`,
        sugestao: "Comparar por_modelo para ver se é um modelo específico ou o provedor inteiro.",
      });
    }
    if ((modelos.tentativas.com_retry_pct ?? 0) >= LIMIARES.retryAltoPct && modelos.tentativas.amostras >= LIMIARES.amostraMinimaErro) {
      diagnostico.push({
        codigo: "modelos-retry",
        severidade: "media",
        titulo: "Retry frequente nos modelos",
        causa: `${modelos.tentativas.com_retry_pct}% das execuções precisaram de mais de uma tentativa (média ${modelos.tentativas.media ?? "?"}).`,
        sugestao: "Verificar falhas do provedor/modelos em cooldown; retry alto costuma acompanhar instabilidade do provedor.",
      });
    }
  } else if (modelos) {
    diagnostico.push({
      codigo: "nao-medido:uso_modelos",
      severidade: "media",
      titulo: "Telemetria de modelos não medida",
      causa: `Consulta à uso_modelos falhou (${modelos.motivo}); percentis de modelo não estão disponíveis.`,
      sugestao: "Verificar a tabela uso_modelos e as permissões da service role; o restante do status segue medido.",
    });
  }

  return { incidentes, diagnostico };
}

/**
 * Lê um corpo contando bytes e descartando o conteúdo (medição de
 * upload real sem armazenar/logar). Para no teto: excedeu=true e
 * bytes = teto + 1 no máximo lido (o resto não é consumido).
 */
export async function contarBytesComTeto(
  corpo: ReadableStream<Uint8Array> | null,
  tetoBytes: number,
): Promise<{ bytes: number; excedeu: boolean }> {
  if (!corpo) return { bytes: 0, excedeu: false };
  const leitor = corpo.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await leitor.read();
      if (done) break;
      const tamanho = value?.byteLength ?? 0;
      if (bytes + tamanho > tetoBytes) {
        bytes = tetoBytes + 1;
        await leitor.cancel().catch(() => {});
        return { bytes, excedeu: true };
      }
      bytes += tamanho;
    }
    return { bytes, excedeu: false };
  } finally {
    leitor.releaseLock();
  }
}

/** Serviços cuja queda derruba o ok geral (fallback/página espelho não). */
export const SERVICOS_CRITICOS = [
  "vercel", "supabase-rest", "supabase-auth", "render-agente", "nvidia-modelos",
] as const;

/**
 * ok do /status DERIVADO do medido (antes era true fixo mesmo com banco
 * em falha/serviço fora — monitor externo nunca alertava). Serviço não
 * medido (ok=null) não derruba; medido fora (false) em crítico derruba.
 */
export function statusOkDerivado(bancoOk: boolean, servicos: ServicoMedido[]): boolean {
  if (!bancoOk) return false;
  return !servicos.some(
    (s) => s.ok === false && (SERVICOS_CRITICOS as readonly string[]).includes(s.id),
  );
}

/** Incidentes visíveis no público: alta/crítico (antes só "critico", que nunca é emitido). */
export function incidentesPublicos<T extends { severidade: string }>(incidentes: T[]): T[] {
  return incidentes.filter((i) => i.severidade === "alta" || i.severidade === "critico");
}
