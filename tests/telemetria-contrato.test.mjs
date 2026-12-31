// Contrato de integração da telemetria: backend `status` (Edge Function +
// _shared/telemetria.ts) <-> frontend/src/telemetria.js <-> PainelTelemetria.jsx.
//
// Como este teste é resiliente às frentes editando em paralelo:
// - espera (curto, sem busy-poll longo) os arquivos surgirem, se faltarem;
// - monta o payload do `status` com os helpers REAIS do backend e coloca cada
//   bloco (servicos/api/modelos/incidentes/diagnostico) no caminho que o
//   `montarStatus` realmente usa hoje (topo ou dentro de `telemetria`), para o
//   teste passar se qualquer lado alinhar o posicionamento;
// - executa os helpers puros REAIS do PainelTelemetria.jsx (extraídos da fonte,
//   sem JSX/React) contra esse payload e contra os retornos reais de
//   telemetria.js — nada de fixture inventada espelhando o formato esperado;
// - onde o backend ainda emite um legado (ex.: `?? 0`), a fixture reproduz o
//   que a fonte emite e o teste exige que o painel não transforme isso em
//   valor medido. Corrigir qualquer lado faz o teste passar.
//
// Rodar: node --test tests/telemetria-contrato.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), "..");
const CAMINHOS = {
  status: "supabase/functions/status/index.ts",
  backend: "supabase/functions/_shared/telemetria.ts",
  telemetria: "frontend/src/telemetria.js",
  painel: "frontend/src/components/PainelTelemetria.jsx",
  lib: "frontend/src/lib.js",
};

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espera curta por arquivo que outra frente ainda pode estar criando. */
async function esperarArquivo(relativo, tetoMs = 3000) {
  const inicio = Date.now();
  while (!existsSync(join(RAIZ, relativo)) && Date.now() - inicio < tetoMs) {
    await dormir(150);
  }
  return existsSync(join(RAIZ, relativo));
}

const fontes = {};
for (const [nome, relativo] of Object.entries(CAMINHOS)) {
  fontes[nome] = (await esperarArquivo(relativo))
    ? readFileSync(join(RAIZ, relativo), "utf8")
    : null;
}

async function importarSeExistir(relativo) {
  if (!(await esperarArquivo(relativo))) return { modulo: null, erro: `arquivo ausente: ${relativo}` };
  try {
    return { modulo: await import(join(RAIZ, relativo)), erro: null };
  } catch (e) {
    return { modulo: null, erro: `${relativo}: ${e?.message || e}` };
  }
}

const backendImp = await importarSeExistir(CAMINHOS.backend);
const telemetriaImp = await importarSeExistir(CAMINHOS.telemetria);
const painelSaudeImp = await importarSeExistir("frontend/src/painel-saude.js");
const backend = backendImp.modulo ?? {};
const telemetria = telemetriaImp.modulo ?? {};

// ---------------------------------------------------------------------------
// Extração dos helpers puros do painel (antes da seção do componente JSX)
// ---------------------------------------------------------------------------

const HELPERS_PAINEL = [
  "LIMIAR_LATENCIA_ELEVADA_MS", "formatarMbps", "formatarBytes", "formatarPct",
  "percentilLocal", "normalizarResumoAmostras", "proximoIntervaloMs",
  "mensagemPrincipal", "pontosSparkline", "mesclarHistorico",
  "normalizarServicos", "normalizarApiTelemetria", "normalizarModelosUso",
  "normalizarIncidentes", "normalizarDiagnostico", "normalizarLocal",
  "normalizarMedicaoRede", "sugestoesLocais",
];

function extrairHelpersPainel(src) {
  if (!src) return { helpers: {}, erro: `arquivo ausente: ${CAMINHOS.painel}` };
  const marcadores = ["\nconst ROTULO_ESTADO", "\nfunction Indicador", "export default function PainelTelemetria"];
  const cortes = marcadores.map((m) => src.indexOf(m)).filter((i) => i > 0);
  if (!cortes.length) return { helpers: {}, erro: "não achei o fim dos helpers puros no PainelTelemetria.jsx" };
  const codigo = src
    .slice(0, Math.min(...cortes))
    .replace(/^import[\s\S]*?;\s*$/gm, "")
    .replace(/^export\s+(?=(?:const|function|let|var|class)\b)/gm, "");
  // Dependências reais importadas pelo painel viram parâmetros.
  const deps = {
    ...telemetria,
    formatarMs: painelSaudeImp.modulo?.formatarMs
      ?? ((ms) => (ms === null || ms === undefined ? "—" : `${Math.round(Number(ms))} ms`)),
    api: async () => ({ ok: false, error: "stub de contrato" }),
    API: "https://exemplo.test/functions/v1",
  };
  const nomesDeps = Object.keys(deps).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
  const retorno = HELPERS_PAINEL
    .map((n) => `${n}: typeof ${n} !== "undefined" ? ${n} : undefined`)
    .join(", ");
  try {
    const fabrica = new Function(...nomesDeps, `${codigo}\nreturn { ${retorno} };`);
    return { helpers: fabrica(...nomesDeps.map((n) => deps[n])), erro: null };
  } catch (e) {
    return { helpers: {}, erro: `extrair helpers do painel falhou: ${e?.message || e}` };
  }
}

const painelExtraido = extrairHelpersPainel(fontes.painel);
const painel = painelExtraido.helpers;

function exigirPainel(...nomes) {
  assert.equal(painelExtraido.erro, null, painelExtraido.erro ?? "");
  for (const nome of nomes) {
    assert.notEqual(painel[nome], undefined, `PainelTelemetria.jsx não exporta/define helper esperado: ${nome}`);
  }
}

// ---------------------------------------------------------------------------
// Posicionamento real dos blocos na resposta do `status`
// ---------------------------------------------------------------------------

function objetoBalanceado(src, inicioChave) {
  let profundidade = 0;
  let aspas = null;
  for (let i = inicioChave; i < src.length; i++) {
    const c = src[i];
    if (aspas) {
      if (c === "\\") i++;
      else if (c === aspas) aspas = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") aspas = c;
    else if (c === "{") profundidade++;
    else if (c === "}" && --profundidade === 0) return src.slice(inicioChave, i + 1);
  }
  return null;
}

function entradasDeObjeto(textoObjeto) {
  if (!textoObjeto) return [];
  const dentro = textoObjeto.slice(1, -1);
  const partes = [];
  let profundidade = 0;
  let aspas = null;
  let atual = "";
  for (const c of dentro) {
    if (aspas) {
      atual += c;
      if (c === aspas) aspas = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { aspas = c; atual += c; continue; }
    if ("{[( ".includes(c) && c !== " ") profundidade++;
    if ("}])".includes(c)) profundidade--;
    if (c === "," && profundidade === 0) { partes.push(atual); atual = ""; continue; }
    atual += c;
  }
  if (atual.trim()) partes.push(atual);
  return partes
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const m = p.match(/^([A-Za-z_$][\w$]*)\s*(?::([\s\S]*))?$/);
      return m ? { chave: m[1], valor: (m[2] ?? m[1]).trim() } : { chave: null, valor: p };
    })
    .filter((e) => e.chave);
}

function retornoMontarStatus(src) {
  if (!src) return null;
  const inicioFuncao = src.indexOf("async function montarStatus");
  const busca = inicioFuncao >= 0 ? src.slice(inicioFuncao) : src;
  const idxReturn = busca.indexOf("return {");
  if (idxReturn < 0) return null;
  return objetoBalanceado(busca, busca.indexOf("{", idxReturn));
}

const retornoStatus = retornoMontarStatus(fontes.status);
const entradasStatus = entradasDeObjeto(retornoStatus);
const entradaTelemetria = entradasStatus.find((e) => e.chave === "telemetria");
const entradasTelemetria = entradaTelemetria?.valor.startsWith("{")
  ? entradasDeObjeto(objetoBalanceado(entradaTelemetria.valor, 0))
  : [];

/** Caminho onde o backend coloca o bloco cujo valor é `identificador`. */
function caminhoDoBloco(identificador) {
  // Valor exato primeiro (shorthand `api,` ou `modelos: usoModelos`): sem
  // isso, `uso_24h: api.medido ? ...` casaria com o bloco api por engano.
  const dentroExato = entradasTelemetria.find((e) => e.valor === identificador);
  if (dentroExato) return ["telemetria", dentroExato.chave];
  const topoExato = entradasStatus.find((e) => e.valor === identificador && e.chave !== "telemetria");
  if (topoExato) return [topoExato.chave];
  const token = new RegExp(`\\b${identificador}\\b`);
  const dentro = entradasTelemetria.find((e) => token.test(e.valor));
  if (dentro) return ["telemetria", dentro.chave];
  const topo = entradasStatus.find((e) => e.chave !== "telemetria" && token.test(e.valor));
  if (topo) return [topo.chave];
  return null;
}

function colocar(payload, caminho, valor) {
  let alvo = payload;
  for (const chave of caminho.slice(0, -1)) alvo = alvo[chave] ??= {};
  alvo[caminho[caminho.length - 1]] = valor;
}

// ---------------------------------------------------------------------------
// Payload de status montado com os helpers reais do backend
// ---------------------------------------------------------------------------

const AGORA = Date.parse("2026-12-31T21:30:00.000Z");
const horaAtras = (h) => new Date(AGORA - h * 3600_000).toISOString();

function dadosBackend() {
  const api = backend.telemetriaApiLog([
    { rota: "/chat", status: 200, ms: 100, created_at: horaAtras(0) },
    { rota: "/chat", status: 200, ms: 300, created_at: horaAtras(0) },
    { rota: "/chat", status: 500, ms: 900, created_at: horaAtras(1) },
    { rota: "/models", status: 404, ms: 50, created_at: horaAtras(1) },
  ], AGORA);
  const modelosUso = backend.telemetriaUsoModelos([
    { modelo: "modelo-a", duracao_ms: 1000, criado_em: horaAtras(0), tentativas: 1 },
    { modelo: "modelo-a", duracao_ms: 3000, criado_em: horaAtras(0), tentativas: 3 },
    { modelo: "modelo-b", duracao_ms: 500, criado_em: horaAtras(2), tentativas: 1 },
  ], [
    { model_id: "modelo-a", fail: 4, cooldown_until: new Date(AGORA + 120_000).toISOString() },
    { model_id: "modelo-b", fail: 0, cooldown_until: new Date(AGORA - 1000).toISOString() },
  ], AGORA);
  const servicos = [
    { id: "vercel", nome: "Site (Vercel)", ok: true, ms: 120, status: 200, erro: null, medido_em: horaAtras(0) },
    { id: "render-agente", nome: "Agente (Render)", ok: false, ms: 4000, status: null, erro: "timeout", medido_em: horaAtras(0) },
    { id: "nvidia-modelos", nome: "NVIDIA (modelos)", ok: null, ms: null, status: null, erro: "nao_configurado", medido_em: horaAtras(0) },
  ];
  const { incidentes, diagnostico } = backend.derivarIncidentesEDiagnostico({
    servicos, api, modelos: modelosUso, medidoEm: horaAtras(0),
  });
  return { api, modelosUso, servicos, incidentes, diagnostico };
}

function payloadStatus(sobreposicoes = {}) {
  const dados = { ...dadosBackend(), ...sobreposicoes };
  const payload = {
    ok: true,
    verificado_em: horaAtras(0),
    resposta_ms: 42,
    banco: "ok",
    modelos: {
      medidos: 2,
      saudaveis: 1,
      detalhe: sobreposicoes.modelosDetalhe ?? [
        { modelo: "modelo-b", ok: true, ms: 500, falhas: 0, em_espera: false, visto: horaAtras(0), latencia_ms: 500, visto_em: horaAtras(0) },
        { modelo: "modelo-a", ok: false, ms: 2000, falhas: 4, em_espera: true, visto: horaAtras(0), latencia_ms: 2000, visto_em: horaAtras(0) },
      ],
    },
    integracoes: [
      { motor: "render-agente", ok: false, ms: 4000 },
      { motor: "provedor-modelos", ok: false, ms: null },
    ],
    uso_24h: sobreposicoes.uso24h ?? {
      chamadas_api: dados.api.medido ? dados.api.chamadas : null,
      erros: dados.api.medido ? dados.api.erros : null,
      taxa_erro: dados.api.medido ? dados.api.taxa_erro : null,
    },
    telemetria: { janela_horas: 24, tabelas: { model_health: "ok", api_log: "ok", uso_modelos: "ok" } },
  };
  // Cada bloco vai para onde o montarStatus realmente o coloca hoje.
  colocar(payload, caminhoDoBloco("listaServicos") ?? ["servicos"], dados.servicos);
  colocar(payload, caminhoDoBloco("api") ?? ["telemetria", "api"], dados.api);
  colocar(payload, caminhoDoBloco("usoModelos") ?? ["telemetria", "modelos"], dados.modelosUso);
  colocar(payload, caminhoDoBloco("incidentes") ?? ["incidentes"], dados.incidentes);
  colocar(payload, caminhoDoBloco("diagnostico") ?? ["diagnostico"], dados.diagnostico);
  return { payload, dados };
}

/** Argumento que o componente passa a normalizarDiagnostico, resolvido no payload. */
function diagnosticoComoComponenteLe(payload) {
  const ocorrencias = [...(fontes.painel ?? "").matchAll(/normalizarDiagnostico\(([^)]*)\)/g)]
    .map((m) => m[1].trim())
    .filter((arg) => arg.includes("status"));
  const arg = ocorrencias[0];
  if (!arg) return payload.diagnostico ?? payload.telemetria?.diagnostico;
  // Resolve cadeias simples status?.a?.b ?? status?.c contra o payload real.
  for (const alternativa of arg.split("??")) {
    const caminho = alternativa.trim().replace(/^status/, "").split("?.").map((s) => s.replace(/^\./, "").trim()).filter(Boolean);
    if (!caminho.length) return payload;
    let valor = payload;
    for (const chave of caminho) valor = valor?.[chave];
    if (valor !== undefined && valor !== null) return valor;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Arquivos, imports e exports
// ---------------------------------------------------------------------------

test("arquivos do contrato existem e imports relativos do painel resolvem", () => {
  for (const [nome, relativo] of Object.entries(CAMINHOS)) {
    assert.ok(fontes[nome], `arquivo do contrato ausente: ${relativo} (${nome})`);
  }
  const dirPainel = dirname(join(RAIZ, CAMINHOS.painel));
  const imports = [...fontes.painel.matchAll(/from\s+"(\.[^"]+)"|import\s+"(\.[^"]+)"/g)]
    .map((m) => m[1] ?? m[2]);
  assert.ok(imports.length >= 3, "painel deveria importar lib/telemetria/css");
  for (const rel of imports) {
    const candidatos = [rel, `${rel}.js`, `${rel}.jsx`, `${rel}.css`, join(rel, "index.js")];
    assert.ok(
      candidatos.some((c) => existsSync(join(dirPainel, c))),
      `import do painel não resolve (build quebra): ${rel}`,
    );
  }
});

test("exports: painel só importa de telemetria.js o que telemetria.js exporta", () => {
  assert.equal(telemetriaImp.erro, null, telemetriaImp.erro ?? "");
  const bloco = fontes.painel.match(/import\s*\{([^}]*)\}\s*from\s*"\.\.\/telemetria\.js"/);
  assert.ok(bloco, 'painel não importa de "../telemetria.js"');
  const nomes = bloco[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
  assert.ok(nomes.length >= 5, `imports de telemetria.js esperados, vieram: ${nomes.join(", ")}`);
  for (const nome of nomes) {
    assert.notEqual(telemetria[nome], undefined, `telemetria.js não exporta "${nome}" importado pelo painel`);
  }
  // Contrato mínimo do coletor/probes usado pelo painel.
  for (const nome of ["criarColetorTelemetria", "medirPing", "medirDownload", "medirUpload", "resumirAmostras", "diagnosticarLocal"]) {
    assert.equal(typeof telemetria[nome], "function", `telemetria.js deveria exportar função ${nome}`);
  }
  assert.equal(telemetria.NAO_MEDIDO, "Não medido");
});

test("exports: status só importa de _shared/telemetria.ts o que ele exporta; lib aceita timeout/signal", () => {
  assert.equal(backendImp.erro, null, backendImp.erro ?? "");
  const bloco = fontes.status.match(/import\s*\{([^}]*)\}\s*from\s*"\.\.\/_shared\/telemetria\.ts"/);
  assert.ok(bloco, 'status não importa de "../_shared/telemetria.ts"');
  const nomes = bloco[1].split(",")
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("type "))
    .map((s) => s.split(/\s+as\s+/)[0]);
  for (const nome of nomes) {
    assert.notEqual(backend[nome], undefined, `_shared/telemetria.ts não exporta "${nome}" importado pelo status`);
  }
  // Painel chama api("status", { timeoutMs, signal }) e usa API p/ os probes.
  assert.match(fontes.painel, /api\(\s*"status"\s*,\s*\{[^}]*timeoutMs[^}]*signal/s,
    'painel deveria chamar api("status", { timeoutMs, signal })');
  assert.match(fontes.lib, /export\s+(?:async\s+)?function\s+api\b|export\s+const\s+api\b/, "lib.js não exporta api");
  assert.match(fontes.lib, /export\s+const\s+API\b/, "lib.js não exporta API");
  assert.match(fontes.lib, /opts\.timeoutMs/, "lib.api não aceita opts.timeoutMs");
  assert.match(fontes.lib, /opts\.signal/, "lib.api não aceita opts.signal (abort do polling não chega ao fetch)");
});

// ---------------------------------------------------------------------------
// Backend status: forma, ping/upload, sem segredo
// ---------------------------------------------------------------------------

test("status: campos históricos + blocos de telemetria posicionados e sem segredo na resposta", () => {
  assert.ok(retornoStatus, "não achei o return do montarStatus em status/index.ts");
  const chaves = entradasStatus.map((e) => e.chave);
  for (const campo of ["ok", "verificado_em", "resposta_ms", "banco", "modelos", "integracoes", "uso_24h", "telemetria"]) {
    assert.ok(chaves.includes(campo), `status perdeu campo do contrato: ${campo} (chaves: ${chaves.join(", ")})`);
  }
  for (const bloco of ["listaServicos", "api", "usoModelos", "incidentes", "diagnostico"]) {
    assert.ok(caminhoDoBloco(bloco), `status não expõe o bloco ${bloco} na resposta`);
  }
  assert.doesNotMatch(retornoStatus, /service_role|chaveModelos|anonKey|secret|token/i,
    "resposta pública do status não pode carregar segredo/chave");
  for (const id of ["vercel", "github-pages", "supabase-rest", "supabase-auth", "render-agente", "nvidia-modelos"]) {
    assert.ok(fontes.status.includes(`"${id}"`), `probe de serviço ausente no status: ${id}`);
  }
  assert.match(fontes.status, /AbortSignal\.timeout/, "probes do status sem timeout");
  assert.match(fontes.status, /s-maxage=30/, "status sem cache público de 30s (polling do painel é 30s)");
});

test("status ?acao=ping: GET leve e POST de upload com teto, ambos no-store", () => {
  assert.match(fontes.status, /acao\s*===\s*"ping"/, 'status não trata ?acao=ping');
  assert.match(fontes.status, /contarBytesComTeto\(req\.body/, "POST ping não conta bytes com teto");
  assert.match(fontes.status, /413/, "POST ping acima do teto deveria responder 413");
  assert.match(fontes.status, /corpo_acima_do_teto/, "POST ping deveria nomear o erro corpo_acima_do_teto");
  assert.match(fontes.status, /"Cache-Control":\s*"no-store"/, "ping deveria ser no-store (senão mede cache)");
  const tetoBackend = fontes.status.match(/TETO_UPLOAD_BYTES\s*=\s*([\d\s*]+)/)?.[1];
  assert.ok(tetoBackend, "status sem TETO_UPLOAD_BYTES");
  assert.equal(Function(`return (${tetoBackend})`)(), 256 * 1024, "teto de upload do backend != 256 KiB");
  assert.match(fontes.telemetria, /UPLOAD_TETO_BYTES\s*=\s*1024\s*\*\s*1024/,
    "teto de upload do frontend (telemetria.js) != 1 MiB do backend");
});

// ---------------------------------------------------------------------------
// Payload real do backend -> normalizadores reais do painel
// ---------------------------------------------------------------------------

test("serviços: ok/falha/não-configurado sobrevivem; não medido não vira falha nem ms inventado", () => {
  exigirPainel("normalizarServicos");
  const { payload, dados } = payloadStatus();
  const servicos = painel.normalizarServicos(payload);
  assert.equal(servicos.length, dados.servicos.length,
    `painel deveria listar os ${dados.servicos.length} probes do backend, listou ${servicos.length}: ${JSON.stringify(servicos)}`);
  const porId = Object.fromEntries(servicos.map((s) => [s.id, s]));
  assert.equal(porId["vercel"].estado, "ok");
  assert.equal(porId["vercel"].ms, 120);
  assert.equal(porId["render-agente"].estado, "falha");
  assert.match(porId["render-agente"].detalhe ?? "", /timeout/);
  assert.notEqual(porId["nvidia-modelos"].estado, "falha",
    "serviço não configurado (ok=null) não pode aparecer como falha");
  assert.equal(porId["nvidia-modelos"].ms, null, "ms de serviço não medido tem que ser null, não 0");
});

test("api 24h: total/sucesso/erros/taxa e percentis latencia.* chegam ao painel", () => {
  exigirPainel("normalizarApiTelemetria", "formatarPct");
  const { payload, dados } = payloadStatus();
  const apiTel = painel.normalizarApiTelemetria(payload);
  assert.equal(apiTel.temBloco, true);
  assert.equal(apiTel.total, dados.api.chamadas);
  assert.equal(apiTel.sucesso, dados.api.sucessos);
  assert.equal(apiTel.erros, dados.api.erros);
  assert.ok(Math.abs(apiTel.taxaSucesso - dados.api.sucesso_pct / 100) < 1e-9,
    `taxaSucesso deveria ser sucesso_pct/100=${dados.api.sucesso_pct / 100}, veio ${apiTel.taxaSucesso}`);
  assert.equal(painel.formatarPct(apiTel.taxaSucesso), `${dados.api.sucesso_pct.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`);
  assert.equal(apiTel.p50, dados.api.latencia.p50_ms, "p50 do painel != telemetria.api.latencia.p50_ms do backend");
  assert.equal(apiTel.p95, dados.api.latencia.p95_ms, "p95 do painel != telemetria.api.latencia.p95_ms do backend");
  assert.equal(apiTel.p99, dados.api.latencia.p99_ms, "p99 do painel != telemetria.api.latencia.p99_ms do backend");
});

test("api 24h: por_rota e historico_horario chegam ao painel sem entradas inventadas", () => {
  exigirPainel("normalizarApiTelemetria");
  const { payload, dados } = payloadStatus();
  const apiTel = painel.normalizarApiTelemetria(payload);
  assert.deepEqual(apiTel.rotas.map((r) => r.nome), dados.api.por_rota.map((r) => r.rota),
    `rotas do painel deveriam ser por_rota do backend, vieram: ${JSON.stringify(apiTel.rotas)}`);
  const chat = apiTel.rotas.find((r) => r.nome === "/chat");
  const chatBackend = dados.api.por_rota.find((r) => r.rota === "/chat");
  assert.equal(chat.chamadas, chatBackend.chamadas);
  assert.equal(chat.erros, chatBackend.erros);
  assert.equal(chat.p95, chatBackend.latencia.p95_ms);
  const horaAtual = dados.api.historico_horario[dados.api.historico_horario.length - 1];
  const ponto = apiTel.historico.find((h) => h.em === horaAtual.hora);
  assert.ok(ponto, `histórico do painel sem o balde da hora atual (${horaAtual.hora}): ${JSON.stringify(apiTel.historico)}`);
  assert.equal(ponto.ms, horaAtual.p95_ms ?? horaAtual.media_ms);
  for (const h of apiTel.historico) {
    assert.ok(Number.isFinite(h.ms) && h.em, `ponto de histórico inválido/inventado: ${JSON.stringify(h)}`);
  }
});

test("modelos: por_modelo (execuções, latência, cooldown, falhas) chega ao painel", () => {
  exigirPainel("normalizarModelosUso");
  const { payload, dados } = payloadStatus();
  const modelos = painel.normalizarModelosUso(payload);
  assert.deepEqual(modelos.map((m) => m.nome), dados.modelosUso.por_modelo.map((m) => m.modelo),
    `modelos do painel deveriam vir de telemetria.modelos.por_modelo, vieram: ${JSON.stringify(modelos)}`);
  const a = modelos.find((m) => m.nome === "modelo-a");
  const aBackend = dados.modelosUso.por_modelo.find((m) => m.modelo === "modelo-a");
  assert.equal(a.chamadas, aBackend.execucoes, "chamadas do painel != execucoes do backend");
  assert.equal(a.ms, aBackend.latencia.p95_ms, "ms do painel != latencia.p95_ms do backend");
  assert.equal(a.erros, aBackend.falhas_saude);
  assert.match(a.detalhe ?? "", /cooldown/i, "modelo em cooldown deveria ser sinalizado no painel");
});

test("incidentes e diagnóstico do backend chegam ao painel com título/causa/sugestão", () => {
  exigirPainel("normalizarIncidentes", "normalizarDiagnostico");
  const { payload, dados } = payloadStatus();
  assert.ok(dados.incidentes.length > 0, "fixture deveria gerar incidente (probe fora/cooldown)");
  const incidentes = painel.normalizarIncidentes(payload);
  assert.equal(incidentes.temBloco, true,
    "painel diz que o backend não reporta incidentes, mas o status reporta (posicionamento divergente)");
  assert.deepEqual(incidentes.itens.map((i) => i.id), dados.incidentes.map((i) => i.id));
  assert.equal(incidentes.itens[0].titulo, dados.incidentes[0].titulo);
  assert.equal(incidentes.itens[0].severidade, dados.incidentes[0].severidade);
  assert.equal(incidentes.itens[0].detalhe, dados.incidentes[0].detalhe);
  assert.equal(incidentes.itens[0].em, dados.incidentes[0].medido_em,
    "painel perde o medido_em do incidente");

  const bruto = diagnosticoComoComponenteLe(payload);
  assert.ok(bruto !== undefined, "componente lê o diagnóstico de um caminho que o status não preenche");
  const diagnostico = painel.normalizarDiagnostico(bruto);
  const texto = [...diagnostico.mensagens, ...diagnostico.sugestoes, diagnostico.resumo ?? ""].join("\n");
  for (const d of dados.diagnostico) {
    assert.ok(texto.includes(d.sugestao), `sugestão do diagnóstico backend perdida no painel: ${d.codigo}`);
    assert.ok(texto.includes(d.causa) || texto.includes(d.titulo),
      `causa/título do diagnóstico backend perdido no painel: ${d.codigo}`);
  }
});

// ---------------------------------------------------------------------------
// Não medido / sem amostras: nunca zero, nunca 100% inventado
// ---------------------------------------------------------------------------

test("Não medido do backend: painel mostra ausência, não zero nem lista inventada", () => {
  exigirPainel("normalizarApiTelemetria", "normalizarModelosUso", "formatarPct", "formatarMbps", "formatarBytes");
  const naoMedidoApi = backend.naoMedido("consulta_api_log_falhou");
  const naoMedidoModelos = backend.naoMedido("consulta_uso_modelos_falhou");
  assert.deepEqual(naoMedidoApi, { medido: false, rotulo: "Não medido", motivo: "consulta_api_log_falhou" });
  const { payload } = payloadStatus({
    api: naoMedidoApi,
    modelosUso: naoMedidoModelos,
    modelosDetalhe: [],
    uso24h: { chamadas_api: null, erros: null, taxa_erro: null },
  });
  const apiTel = painel.normalizarApiTelemetria(payload);
  assert.equal(apiTel.total, null, "total de api não medida tem que ser null");
  assert.equal(apiTel.sucesso, null);
  assert.equal(apiTel.erros, null);
  assert.equal(apiTel.taxaSucesso, null, "taxa de sucesso de api não medida tem que ser null");
  assert.equal(apiTel.p50, null);
  assert.equal(apiTel.p95, null);
  assert.equal(apiTel.p99, null);
  assert.deepEqual(apiTel.rotas, [], "rotas de api não medida têm que ser [] (sem entradas de mapa)");
  assert.deepEqual(apiTel.historico, []);
  assert.match(apiTel.naoMedidoMotivo ?? "", /consulta_api_log_falhou/,
    "painel deveria expor o motivo do Não medido do backend");
  assert.deepEqual(painel.normalizarModelosUso(payload), [],
    "modelos não medidos e sem detalhe têm que ser []");
  assert.equal(painel.formatarPct(null), "Não medido");
  assert.equal(painel.formatarMbps(null), "Não medido");
  assert.equal(painel.formatarBytes(null), "Não medido");
});

test("api medida sem amostras: sucesso não vira 100% inventado (uso_24h taxa_erro)", () => {
  exigirPainel("normalizarApiTelemetria");
  const apiVazia = backend.telemetriaApiLog([], AGORA);
  assert.equal(apiVazia.sucesso_pct, null);
  assert.equal(apiVazia.taxa_erro, null);
  // Reproduz o que o status emite hoje em uso_24h (inclusive um eventual ?? 0).
  const taxaErroUso = /taxa_erro\s*:\s*api\.taxa_erro\s*\?\?\s*0/.test(fontes.status)
    ? (apiVazia.taxa_erro ?? 0)
    : apiVazia.taxa_erro;
  const { payload } = payloadStatus({
    api: apiVazia,
    uso24h: { chamadas_api: 0, erros: 0, taxa_erro: taxaErroUso },
  });
  const apiTel = painel.normalizarApiTelemetria(payload);
  assert.equal(apiTel.total, 0, "zero chamadas medidas é fato, pode mostrar 0");
  assert.equal(apiTel.taxaSucesso, null,
    `sem amostras a taxa de sucesso é Não medido; painel/backend produziram ${apiTel.taxaSucesso} (uso_24h.taxa_erro=${taxaErroUso})`);
  assert.equal(apiTel.p95, null);
});

test("modelo sem latência medida: painel não mostra 0 ms inventado (modelos.detalhe.ms)", () => {
  exigirPainel("normalizarModelosUso");
  const modelosVazios = backend.telemetriaUsoModelos([], [], AGORA);
  // Reproduz o que o status emite em modelos.detalhe[].ms quando avg_ms é null.
  const msDetalhe = /ms:\s*m\.avg_ms\s*\?\?\s*0/.test(fontes.status) ? 0 : null;
  const { payload } = payloadStatus({
    modelosUso: modelosVazios,
    modelosDetalhe: [
      { modelo: "modelo-sem-latencia", ok: true, ms: msDetalhe, falhas: 0, em_espera: false, visto: horaAtras(0), latencia_ms: null, visto_em: horaAtras(0) },
    ],
  });
  const modelos = painel.normalizarModelosUso(payload);
  assert.equal(modelos.length, 1);
  assert.equal(modelos[0].ms, null,
    `latência não medida (avg_ms null) virou ${modelos[0].ms} ms no painel — valor inventado`);
});

// ---------------------------------------------------------------------------
// telemetria.js: probes reais -> normalizarMedicaoRede do painel
// ---------------------------------------------------------------------------

const semEspera = async () => {};

test("ping real de telemetria.js -> painel: p50, jitter, perda % e tentativas", async () => {
  exigirPainel("normalizarMedicaoRede");
  let t = 0;
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    t += 50;
    return { status: 200, body: { cancel: async () => {} } };
  };
  const bruto = await telemetria.medirPing("https://exemplo.test/functions/v1/status", {
    tentativas: 3, intervaloMs: 0, fetchImpl, agora: () => t, dormir: semEspera,
  });
  assert.equal(bruto.medido, true);
  assert.ok(urls.every((u) => u.includes("_telemetria=")), "ping sem cache-bust mede cache, não rede");
  const rede = painel.normalizarMedicaoRede("ping", bruto);
  assert.equal(rede.ok, true, `painel recusou ping medido: ${JSON.stringify(rede)}`);
  assert.equal(rede.ms, bruto.resumo.p50);
  assert.equal(rede.jitterMs, bruto.jitterMs);
  assert.equal(rede.perdaPct, bruto.perdaPercentual, "perdaPct do painel != perdaPercentual (0..100) de telemetria.js");
  assert.equal(rede.tentativas, bruto.alvos[0].tentativas);
});

test("download/upload reais de telemetria.js -> painel: Mbps, bytes, nota e confiança", async () => {
  exigirPainel("normalizarMedicaoRede");
  let t = 0;
  const pedacos = [new Uint8Array(50_000), new Uint8Array(50_000)];
  const fetchDownload = async () => {
    t += 100;
    let i = 0;
    return {
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            t += 200;
            return i < pedacos.length ? { done: false, value: pedacos[i++] } : { done: true, value: undefined };
          },
          cancel: async () => {},
        }),
      },
    };
  };
  const download = await telemetria.medirDownload("https://exemplo.test/functions/v1/status", {
    fetchImpl: fetchDownload, agora: () => t,
  });
  const redeDownload = painel.normalizarMedicaoRede("download", download);
  assert.equal(redeDownload.ok, true, `painel recusou download medido: ${JSON.stringify(redeDownload)}`);
  assert.equal(redeDownload.mbps, download.mbps);
  assert.equal(redeDownload.bytes, download.bytes);
  assert.equal(redeDownload.confianca, download.confianca, "painel perde a confiança da amostra de download");

  let t2 = 0;
  const chamadasUpload = [];
  const fetchUpload = async (url, init) => {
    chamadasUpload.push({ url, init });
    t2 += 400;
    return { status: 200, body: { cancel: async () => {} } };
  };
  const upload = await telemetria.medirUpload("https://exemplo.test/functions/v1/status", {
    bytes: 10 * 1024 * 1024, fetchImpl: fetchUpload, agora: () => t2,
  });
  assert.equal(chamadasUpload[0].url, "https://exemplo.test/functions/v1/status?acao=ping",
    "upload tem que ir para status?acao=ping (contrato do backend)");
  assert.equal(chamadasUpload[0].init.method, "POST");
  assert.ok(chamadasUpload[0].init.body.byteLength <= 1024 * 1024, "upload acima do teto de 1 MiB do backend");
  const redeUpload = painel.normalizarMedicaoRede("upload", upload);
  assert.equal(redeUpload.ok, true, `painel recusou upload medido: ${JSON.stringify(redeUpload)}`);
  assert.equal(redeUpload.mbps, upload.mbps);
  assert.match(redeUpload.nota ?? "", /piso/, "painel perde a ressalva honesta do upload (inclui processamento do servidor)");
});

test("probes não medidos: painel mantém ok=false e a mensagem Não medido", async () => {
  exigirPainel("normalizarMedicaoRede");
  const ping = painel.normalizarMedicaoRede("ping", await telemetria.medirPing([]));
  assert.equal(ping.ok, false);
  assert.match(ping.erro ?? "", /Não medido/);
  const download = painel.normalizarMedicaoRede("download", await telemetria.medirDownload(
    "https://exemplo.test/x",
    { fetchImpl: async () => ({ status: 404, body: { cancel: async () => {} } }) },
  ));
  assert.equal(download.ok, false);
  assert.match(download.erro ?? "", /Não medido/);
  const upload = painel.normalizarMedicaoRede("upload", await telemetria.medirUpload(
    "https://exemplo.test/functions/v1/status",
    { fetchImpl: async () => ({ status: 503, body: { cancel: async () => {} } }) },
  ));
  assert.equal(upload.ok, false);
  assert.match(upload.erro ?? "", /Não medido/);
  assert.equal(painel.normalizarMedicaoRede("download", null).ok, false);
});

test("painel chama os probes na assinatura de telemetria.js, com signal, e ping usa o ping leve", () => {
  // Assinatura real: medirPing(alvo, opcoes), medirDownload(url, opcoes),
  // medirUpload(url, opcoes) — objeto {url} como 1º argumento não mede nada.
  for (const nome of ["medirPing", "medirDownload", "medirUpload"]) {
    const chamada = fontes.painel.match(new RegExp(`${nome}\\(([^)]*)\\)`));
    assert.ok(chamada, `painel não chama ${nome}`);
    assert.doesNotMatch(chamada[1].trim(), /^\{/,
      `painel chama ${nome}({url,...}) mas telemetria.js espera (url/alvo, opcoes)`);
    assert.match(chamada[1], /signal/, `painel não passa signal para ${nome} (cancelar não cancela o fetch)`);
  }
  // O backend tem GET ?acao=ping leve justamente para o ping; medir o status
  // completo mistura montagem/cache do painel na latência de rede.
  const pingUsaAcaoPing = /medirPing\([^)]*acao=ping/.test(fontes.painel)
    || /alvo\w*\s*=\s*`[^`]*acao=ping/.test(fontes.painel)
    || /function medirPing[\s\S]{0,2000}comAcaoPing\(/.test(fontes.telemetria);
  assert.ok(pingUsaAcaoPing,
    "ping do painel mede GET status completo; o contrato do backend é GET status?acao=ping (ping leve, no-store)");
});

// ---------------------------------------------------------------------------
// Coletor local -> normalizarLocal, cleanup e histórico
// ---------------------------------------------------------------------------

function ambienteFalso() {
  const listeners = new Map();
  const janela = {
    addEventListener: (tipo, fn) => listeners.set(tipo, fn),
    removeEventListener: (tipo) => listeners.delete(tipo),
    disparar: (tipo) => listeners.get(tipo)?.(),
    temListener: (tipo) => listeners.has(tipo),
  };
  const navegador = {
    onLine: true,
    connection: {
      effectiveType: "4g", downlink: 10, rtt: 50, saveData: false, type: "wifi",
      addEventListener: () => {}, removeEventListener: () => {},
    },
  };
  const performanceImpl = {
    memory: {
      usedJSHeapSize: 50 * 1024 ** 2,
      totalJSHeapSize: 80 * 1024 ** 2,
      jsHeapSizeLimit: 100 * 1024 ** 2,
    },
    getEntriesByType: (tipo) => {
      if (tipo === "navigation") return [{ responseStart: 123 }];
      if (tipo === "paint") return [{ name: "first-contentful-paint", startTime: 456 }];
      return [];
    },
  };
  const observers = [];
  class ObserverFalso {
    static supportedEntryTypes = [
      "largest-contentful-paint", "layout-shift", "event", "paint", "longtask", "resource",
    ];
    constructor(cb) { this.cb = cb; this.desconectado = false; observers.push(this); }
    observe({ type }) { this.tipo = type; }
    disconnect() { this.desconectado = true; }
    emitir(entradas) { this.cb({ getEntries: () => entradas }); }
  }
  const dados = new Map();
  const storage = {
    getItem: (k) => dados.get(k) ?? null,
    setItem: (k, v) => dados.set(k, v),
    removeItem: (k) => dados.delete(k),
  };
  let rafCb = null;
  let cancelamentos = 0;
  const raf = (cb) => { rafCb = cb; return 42; };
  const cancelRaf = () => { cancelamentos++; rafCb = null; };
  const quadro = (t) => { const cb = rafCb; rafCb = null; cb?.(t); };
  return {
    janela, navegador, performanceImpl, ObserverFalso, observers,
    storage, dados, raf, cancelRaf, quadro, cancelamentos: () => cancelamentos,
  };
}

function coletorDe(amb, extras = {}) {
  return telemetria.criarColetorTelemetria({
    janela: amb.janela,
    navegador: amb.navegador,
    performanceImpl: amb.performanceImpl,
    PerformanceObserverImpl: amb.ObserverFalso,
    storage: amb.storage,
    raf: amb.raf,
    cancelRaf: amb.cancelRaf,
    intervaloMs: 0,
    fpsJanelaMs: 1000,
    historico: { habilitado: true },
    ...extras,
  });
}

test("snapshot do coletor -> normalizarLocal: vitals, FPS, memória e rede preservados", () => {
  exigirPainel("normalizarLocal");
  const amb = ambienteFalso();
  const atualizacoes = [];
  const coletor = coletorDe(amb, { onUpdate: (s) => atualizacoes.push(s) });
  // Contrato que o painel usa: criarColetorTelemetria({ onUpdate }), iniciar(),
  // registrarLatencia({ms, ok, rotulo}), parar().
  coletor.iniciar();
  const porTipo = Object.fromEntries(amb.observers.map((o) => [o.tipo, o]));
  porTipo["largest-contentful-paint"].emitir([{ startTime: 1800 }]);
  porTipo["layout-shift"].emitir([{ value: 0.05, startTime: 100, hadRecentInput: false }]);
  porTipo.event.emitir([{ interactionId: 7, duration: 240 }]);
  porTipo.longtask.emitir([{ duration: 120, startTime: 10 }]);
  for (let i = 0; i <= 60; i++) amb.quadro(i * (1000 / 60)); // ~60 fps por 1s
  coletor.registrarLatencia({ ms: 90, ok: true, rotulo: "status" });
  coletor.registrarLatencia({ ms: null, ok: false, rotulo: "status" });

  const snapshot = coletor.snapshot();
  assert.ok(atualizacoes.length > 0, "coletor não chamou onUpdate (painel fica sem dado local)");
  assert.equal(snapshot.latencia.tentativas, 2);
  assert.equal(snapshot.latencia.perdaPercentual, 50);

  const local = painel.normalizarLocal(snapshot);
  assert.equal(local.lcpMs, 1800);
  assert.equal(local.inpMs, 240);
  assert.equal(local.fcpMs, 456);
  assert.equal(local.ttfbMs, 123);
  assert.ok(Math.abs(local.cls - 0.05) < 1e-9, `cls perdido: ${local.cls}`);
  assert.ok(local.fps > 55 && local.fps < 65, `fps do coletor perdido no painel: ${local.fps}`);
  assert.equal(local.memoriaMb, 50, "memoria.usadoBytes do coletor não vira memoriaMb no painel");
  assert.equal(local.memoriaLimiteMb, 100);
  assert.equal(local.longTasks, 1);
  assert.equal(local.redeTipo, "4g");
  assert.equal(local.downlinkMbps, 10);
  assert.equal(local.online, true);
  coletor.parar();
});

test("coletor: parar() limpa observers/listeners/rAF, é idempotente e grava histórico legível pelo painel", () => {
  const amb = ambienteFalso();
  const coletor = coletorDe(amb);
  coletor.iniciar();
  const totalObservers = amb.observers.length;
  coletor.iniciar(); // idempotente: não duplica observers/listeners
  assert.equal(amb.observers.length, totalObservers, "iniciar() duas vezes duplicou observers");
  coletor.registrarLatencia({ ms: 90, ok: true, rotulo: "status" });
  const snapshot = coletor.parar();
  assert.equal(snapshot.iniciado, false);
  assert.ok(amb.observers.every((o) => o.desconectado), "parar() não desconectou todos os observers");
  assert.equal(amb.janela.temListener("offline"), false, "parar() manteve listener offline");
  assert.equal(amb.janela.temListener("online"), false, "parar() manteve listener online");
  assert.ok(amb.cancelamentos() >= 1, "parar() não cancelou o rAF de FPS");
  assert.equal(coletor.parar().iniciado, false, "parar() não é idempotente");
  // O painel lê historico.registros[].{t, pingP50Ms} para o sparkline.
  const registros = snapshot.historico?.registros;
  assert.ok(Array.isArray(registros) && registros.length >= 1, "snapshot sem historico.registros");
  const ultimo = registros[registros.length - 1];
  assert.equal(typeof ultimo.t, "number");
  assert.equal(ultimo.pingP50Ms, 90);
});

test("sem APIs do navegador: coletor e resumo são Não medido, nada inventado", () => {
  exigirPainel("normalizarLocal", "normalizarResumoAmostras");
  const coletor = telemetria.criarColetorTelemetria({
    janela: {}, navegador: {}, performanceImpl: {},
    PerformanceObserverImpl: null, storage: null, raf: null, intervaloMs: 0,
  });
  const snapshot = coletor.iniciar();
  assert.equal(snapshot.vitals.lcpMs, null);
  assert.equal(snapshot.memoria, null);
  assert.match(snapshot.memoriaMensagem ?? "", /Não medido/);
  assert.equal(snapshot.fps.medido, false);
  assert.ok(snapshot.naoMedidos.length > 3, "snapshot deveria listar os não medidos");
  assert.ok(snapshot.naoMedidos.every((m) => m.includes("Não medido")));
  assert.equal(snapshot.diagnostico.estado, "inconclusivo");
  const local = painel.normalizarLocal(snapshot);
  assert.equal(local.lcpMs, undefined, "painel inventou LCP sem medição");
  assert.equal(local.memoriaMb, undefined, "painel inventou memória sem medição");
  coletor.parar();

  const vazio = telemetria.resumirAmostras([]);
  assert.equal(vazio.medido, false);
  assert.equal(vazio.p95, null);
  assert.match(vazio.mensagem ?? "", /Não medido/);
  assert.equal(telemetria.percentil([], 95), null);
  assert.equal(telemetria.estimarPerda({ tentativas: 0 }), null);
  const resumoPainel = painel.normalizarResumoAmostras([]);
  assert.equal(resumoPainel.p50, null);
  assert.equal(resumoPainel.p95, null);
  const cheio = painel.normalizarResumoAmostras([100, 120, 110, 300]);
  assert.equal(cheio.total, 4);
  assert.equal(cheio.minimo, 100);
  assert.equal(cheio.maximo, 300);
  assert.ok(cheio.p95 >= cheio.p50);
});

// ---------------------------------------------------------------------------
// Mensagens e diagnóstico local
// ---------------------------------------------------------------------------

test("mensagens do painel derivam do estado real (verificando/operacional/latência/degradação/erro)", () => {
  exigirPainel("mensagemPrincipal", "sugestoesLocais", "formatarPct");
  assert.equal(painel.mensagemPrincipal({ verificando: true }), "Verificando conexão");
  assert.equal(painel.mensagemPrincipal({ temDados: true, latenciaMs: 100 }), "Servidor operacional");
  assert.equal(painel.mensagemPrincipal({ temDados: true, latenciaMs: 5000 }), "Latência elevada");
  assert.equal(painel.mensagemPrincipal({ temDados: true, degradado: true }), "Degradação detectada");
  assert.equal(painel.mensagemPrincipal({ erro: "rede", temDados: true }), "Tentando restabelecer conexão");
  assert.equal(painel.mensagemPrincipal({}), "Verificando conexão",
    "sem dado nenhum o painel não pode afirmar que está operacional");
  // Perda já é percentual (0..100): 1% não pode virar 100% em nenhuma mensagem.
  const sugestoes = painel.sugestoesLocais({ rede: { ping: { perdaPct: 1 } } });
  assert.ok(sugestoes.some((s) => s.includes("1%") && !s.includes("100%")),
    `perda de 1% exibida errada: ${JSON.stringify(sugestoes)}`);
  assert.equal(painel.formatarPct(0.01), "1%", "taxa fração 0,01 deveria exibir 1%");
});

test("diagnosticarLocal (forma que o painel chama) -> normalizarDiagnostico preserva mensagem/sugestões", () => {
  exigirPainel("normalizarDiagnostico");
  // O painel precisa passar evidência que diagnosticarLocal reconhece.
  const chamada = fontes.painel.match(/diagnosticarLocal\(\{([\s\S]*?)\}\)/);
  assert.ok(chamada, "painel não chama diagnosticarLocal({...})");
  const chaves = [...chamada[1].matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:/gm)].map((m) => m[1]);
  const reconhecidas = ["online", "ping", "download", "vitals", "fps", "longTasks", "rede", "latencia"];
  assert.ok(chaves.some((c) => reconhecidas.includes(c)),
    `painel passa só chaves que diagnosticarLocal ignora: ${chaves.join(", ")}`);

  const casos = [
    [{ online: false }, "offline"],
    [{ online: true, ping: { statusHttp: 502 } }, "servidor"],
    [{ online: true, ping: { resumo: telemetria.resumirAmostras([400, 500, 450]), perdaPercentual: 0 } }, "rede-lenta"],
    [{ online: true, fps: 12, ping: { resumo: telemetria.resumirAmostras([40, 50]), perdaPercentual: 0 } }, "cliente"],
    [{ online: true, ping: { resumo: telemetria.resumirAmostras([40, 50, 45]), perdaPercentual: 0 } }, "ok"],
    [{}, "inconclusivo"],
  ];
  for (const [entrada, estado] of casos) {
    const bruto = telemetria.diagnosticarLocal(entrada);
    assert.equal(bruto.estado, estado, `diagnosticarLocal(${JSON.stringify(Object.keys(entrada))})`);
    const normalizado = painel.normalizarDiagnostico(bruto);
    assert.equal(normalizado.nivel, estado);
    assert.equal(normalizado.resumo, bruto.mensagem, `mensagem do diagnóstico ${estado} perdida no painel`);
    assert.deepEqual(normalizado.sugestoes, bruto.recomendacoes,
      `recomendações do diagnóstico ${estado} perdidas no painel`);
    if (estado === "inconclusivo") assert.match(bruto.mensagem, /Não medido/);
  }
});

// ---------------------------------------------------------------------------
// Polling adaptativo e cleanup do componente (contrato estático + intervalos)
// ---------------------------------------------------------------------------

test("polling: intervalos com backoff e teto; sucesso rápido espaça", () => {
  exigirPainel("proximoIntervaloMs");
  assert.equal(painel.proximoIntervaloMs({ latenciaMs: 100 }), 30000);
  assert.equal(painel.proximoIntervaloMs({ latenciaMs: 5000 }), 15000);
  assert.equal(painel.proximoIntervaloMs({ falhasConsecutivas: 1 }), 5000);
  assert.equal(painel.proximoIntervaloMs({ falhasConsecutivas: 2 }), 10000);
  assert.equal(painel.proximoIntervaloMs({ falhasConsecutivas: 3 }), 20000);
  assert.equal(painel.proximoIntervaloMs({ falhasConsecutivas: 30 }), 60000, "backoff sem teto");
});

test("cleanup/polling do painel: dedup, aba oculta, abort, listeners, coletor e observers", () => {
  const exigencias = [
    [/emVooRef\.current/, "sem trava de requisição em voo (polling duplica)"],
    [/document\.hidden/, "polling não pausa com a aba oculta"],
    [/addEventListener\("visibilitychange"/, "sem listener de visibilitychange"],
    [/removeEventListener\("visibilitychange"/, "cleanup não remove visibilitychange"],
    [/addEventListener\("online"/, "sem listener online para retomar"],
    [/removeEventListener\("online"/, "cleanup não remove listener online"],
    [/clearTimeout\(timerRef\.current\)/, "cleanup não limpa o timer do polling"],
    [/abortPollRef\.current\?\.abort\(\)/, "cleanup não aborta a consulta status em voo"],
    [/abortRedeRef\.current\?\.abort\(\)/, "cleanup não aborta o teste de rede em voo"],
    [/vivoRef\.current\s*=\s*false/, "cleanup não marca o componente como desmontado"],
    [/coletor\?\.parar\?\.\(\)|coletor\.parar\(\)/, "cleanup não para o coletor de telemetria"],
    // fila E: coleta local é só do coletor (telemetria.js) — o painel não
    // duplica PerformanceObserver/FPS/memória; parar() do coletor faz cleanup.
    [/onClick=\{testarRede\}/, "teste de internet deveria ser sob demanda (clique)"],
  ];
  for (const [padrao, mensagem] of exigencias) {
    assert.match(fontes.painel, padrao, mensagem);
  }
  // Teste de internet consome dados: nunca automático na montagem/polling.
  assert.doesNotMatch(fontes.painel, /useEffect\(\(\)\s*=>\s*\{[^}]*testarRede/,
    "testarRede chamado automaticamente em useEffect (gasta dados sem clique)");
  assert.doesNotMatch(fontes.painel, /new PerformanceObserver/,
    "painel duplicando coleta do coletor (PerformanceObserver próprio)");
  const ocorrenciasTestarRede = [...fontes.painel.matchAll(/\btestarRede\b/g)].length;
  assert.ok(ocorrenciasTestarRede <= 3,
    `testarRede aparece ${ocorrenciasTestarRede}x — conferir se não virou automático`);
});
