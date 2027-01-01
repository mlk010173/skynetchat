#!/usr/bin/env node
// Verificação do bundle publicado (site/ ou dist/): segredos + integridade.
//
// Uso: node scripts/verificar-bundle.mjs [diretorio]   (padrão: site)
//
// Falha (exit 1) se encontrar:
//   1. padrão de segredo real em qualquer arquivo de texto do bundle. A chave
//      anon do Supabase é pública por design (protegida por RLS) e NÃO é
//      sinalizada; já um JWT com role service_role é vazamento grave e falha.
//      Nunca imprime o valor encontrado — só arquivo e tipo do padrão.
//   2. asset referenciado inexistente (ou vazio) no grafo alcançável a partir
//      dos .html da raiz do bundle: src/href/og:image do HTML, imports e
//      __vite__mapDeps dos chunks JS, url()/@import do CSS e icons do
//      manifest. É o que pega hash velho no index.html ou chunk que não foi
//      copiado para o espelho. Chunks órfãos (builds antigos mantidos no
//      espelho, fora do grafo) não são sinalizados aqui — mas continuam
//      passando pela varredura de segredos do item 1.
//   3. espelho divergente: se existir <diretorio>/app/index.html (o site/app/
//      do contrato do repo, cópia do mesmo build), cada arquivo fora de app/
//      tem que existir idêntico em app/ e vice-versa. O CI só compara o
//      index.html com o build; sem isto, um asset velho/ausente só numa das
//      cópias passava despercebido. Num dist/ comum (sem app/) não se aplica.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

const raiz = process.argv[2] ?? "site";
const EXTENSOES = new Set([".js", ".mjs", ".html", ".css", ".json", ".txt", ".map"]);

const PADROES = [
  ["chave NVIDIA (nvapi-)", /nvapi-[A-Za-z0-9_-]{10,}/],
  ["chave OpenAI/compatível (sk-)", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ["token GitHub", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["chave AWS", /\bAKIA[0-9A-Z]{16}\b/],
  ["chave privada PEM", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["service_role nomeado", /SUPABASE_SERVICE_ROLE(?:_KEY)?\s*[:=]\s*["'][^"']{8,}["']/],
  ["segredo nomeado com valor", /\b(?:AGENT_TOKEN|OPENAI_API_KEY|AUTH_CODE_PEPPER|CODE_ENC_KEY|TICK_TOKEN|SKYNET_OPS_KEY)\s*[:=]\s*["'][^"']{8,}["']/],
];

function* arquivos(dir) {
  for (const nome of readdirSync(dir)) {
    const caminho = join(dir, nome);
    const info = statSync(caminho);
    if (info.isDirectory()) yield* arquivos(caminho);
    else if (EXTENSOES.has(extname(nome))) yield caminho;
  }
}

/** JWTs do bundle: só o claim role importa; anon é público, service_role não. */
function jwtServiceRole(texto) {
  for (const m of texto.matchAll(/\beyJ[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\b/g)) {
    try {
      const payload = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
      if (payload?.role === "service_role") return true;
    } catch {
      /* não é JWT legível: ignora */
    }
  }
  return false;
}

// ---------- integridade: grafo de assets alcançável ----------

const raizAbs = resolve(raiz);
const problemas = [];
const problemaVisto = new Set();
function problema(msg) {
  if (!problemaVisto.has(msg)) {
    problemaVisto.add(msg);
    problemas.push(msg);
  }
}

const EXTERNO = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i; // http:, data:, blob:, mailto:, //cdn, #rota

/**
 * Resolve uma referência para um caminho dentro do bundle, ou null se ela não
 * aponta para arquivo do bundle (externa, âncora, navegação para diretório).
 * `base` é o diretório contra o qual referências relativas resolvem.
 */
function resolver(referencia, base) {
  let ref = referencia.trim();
  if (!ref || EXTERNO.test(ref)) return null;
  ref = ref.split(/[?#]/)[0];
  if (!ref || ref.endsWith("/")) return null;
  try {
    ref = decodeURIComponent(ref);
  } catch {
    /* mantém como está */
  }
  if (ref.startsWith("/")) {
    const direto = join(raizAbs, ref);
    if (existsSync(direto)) return direto;
    // base de project pages (ex.: /skynetchat/assets/...): o primeiro segmento
    // é o nome do repo, não uma pasta do bundle.
    const semPrefixo = join(raizAbs, ref.split("/").slice(2).join("/"));
    return existsSync(semPrefixo) ? semPrefixo : direto;
  }
  return resolve(base, ref);
}

const visitados = new Set();
const fila = [];
function referenciar(origem, referencia, base = dirname(origem)) {
  const alvo = resolver(referencia, base);
  if (alvo === null) return;
  const exibicao = relative(process.cwd(), origem);
  const onde = exibicao && !exibicao.startsWith(".." + sep) ? exibicao : origem;
  const rel = relative(raizAbs, alvo);
  if (rel.startsWith(".." + sep) || rel === "..") {
    problema(`${onde}: referência fora do bundle: ${referencia}`);
    return;
  }
  if (!existsSync(alvo) || !statSync(alvo).isFile()) {
    problema(`${onde}: asset referenciado inexistente: ${referencia}`);
    return;
  }
  if (statSync(alvo).size === 0) {
    problema(`${onde}: asset referenciado vazio: ${referencia}`);
    return;
  }
  if (!visitados.has(alvo)) fila.push(alvo);
}

// Em JS, "./chunk-HASH.js|css" é relativo ao chunk (import/mapDeps do Vite),
// mas "./logo.png" é asset público (BASE_URL) relativo à raiz do bundle.
const EXT_CHUNK = new Set([".js", ".mjs", ".css", ".map"]);
const RE_JS_REF =
  /["'](\.{1,2}\/[^"']+\.(?:js|mjs|css|map|json|txt|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|wasm|mp3|mp4|webm)(?:[?#][^"']*)?)["']/g;

function refsManifest(origem, texto) {
  let dados;
  try {
    dados = JSON.parse(texto);
  } catch {
    problema(`${origem}: JSON inválido referenciado pelo bundle`);
    return;
  }
  const coletar = (lista) => {
    for (const item of Array.isArray(lista) ? lista : []) {
      if (item && typeof item.src === "string") referenciar(origem, item.src);
      if (item) coletar(item.icons);
    }
  };
  if (dados && typeof dados === "object") {
    coletar(dados.icons);
    coletar(dados.screenshots);
    coletar(dados.shortcuts);
  }
}

function seguirGrafo() {
  for (const nome of readdirSync(raizAbs)) {
    if (nome.endsWith(".html")) fila.push(join(raizAbs, nome));
  }
  while (fila.length) {
    const caminho = fila.shift();
    if (visitados.has(caminho)) continue;
    visitados.add(caminho);
    const ext = extname(caminho);
    if (![".html", ".js", ".mjs", ".css", ".json"].includes(ext)) continue;
    const texto = readFileSync(caminho, "utf8");
    if (ext === ".html") {
      for (const m of texto.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/g)) {
        // href sem extensão é navegação/rota SPA, não asset do bundle
        if (extname(m[1].split(/[?#]/)[0])) referenciar(caminho, m[1]);
      }
      for (const m of texto.matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/g)) {
        if (m[1].includes("data:")) continue;
        for (const candidato of m[1].split(",")) {
          const url = candidato.trim().split(/\s+/)[0];
          if (url) referenciar(caminho, url);
        }
      }
      for (const m of texto.matchAll(
        /<meta[^>]+(?:property|name)=["']og:image["'][^>]+content=["']([^"']+)["']/g,
      )) {
        referenciar(caminho, m[1]);
      }
      for (const m of texto.matchAll(
        /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:image["']/g,
      )) {
        referenciar(caminho, m[1]);
      }
    } else if (ext === ".js" || ext === ".mjs") {
      for (const m of texto.matchAll(RE_JS_REF)) {
        const ref = m[1];
        const base =
          ref.startsWith("./") && !EXT_CHUNK.has(extname(ref.split(/[?#]/)[0]))
            ? raizAbs
            : dirname(caminho);
        referenciar(caminho, ref, base);
      }
      for (const m of texto.matchAll(/new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g)) {
        referenciar(caminho, m[1]);
      }
      for (const m of texto.matchAll(/sourceMappingURL=([^\s"']+)/g)) {
        referenciar(caminho, m[1]);
      }
    } else if (ext === ".css") {
      for (const m of texto.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
        referenciar(caminho, m[1]);
      }
      for (const m of texto.matchAll(/@import\s+["']([^"']+)["']/g)) {
        referenciar(caminho, m[1]);
      }
    } else if (ext === ".json") {
      refsManifest(caminho, texto);
    }
  }
}

// ---------- integridade: espelho site/ × site/app/ ----------

function listarTodos(dir, base = dir, saida = new Map()) {
  for (const nome of readdirSync(dir)) {
    const caminho = join(dir, nome);
    if (statSync(caminho).isDirectory()) listarTodos(caminho, base, saida);
    else saida.set(relative(base, caminho), caminho);
  }
  return saida;
}

function conferirEspelho() {
  const app = join(raizAbs, "app");
  if (!existsSync(join(app, "index.html"))) return;
  const fora = new Map(
    [...listarTodos(raizAbs)].filter(([rel]) => rel !== "app" && !rel.startsWith("app" + sep)),
  );
  const dentro = listarTodos(app);
  const divergentes = [];
  for (const [rel, caminho] of fora) {
    const copia = dentro.get(rel);
    if (!copia) divergentes.push(`${rel}: existe em ${raiz}/ mas falta em ${raiz}/app/`);
    else if (!readFileSync(caminho).equals(readFileSync(copia))) {
      divergentes.push(`${rel}: conteúdo difere entre ${raiz}/ e ${raiz}/app/`);
    }
  }
  for (const rel of dentro.keys()) {
    if (!fora.has(rel)) divergentes.push(`${rel}: existe em ${raiz}/app/ mas falta em ${raiz}/`);
  }
  const LIMITE = 20;
  for (const d of divergentes.slice(0, LIMITE)) problema(`espelho divergente: ${d}`);
  if (divergentes.length > LIMITE) {
    problema(`espelho divergente: … e mais ${divergentes.length - LIMITE} arquivo(s)`);
  }
}

// ---------- execução ----------

if (!existsSync(raizAbs) || !statSync(raizAbs).isDirectory()) {
  console.error(`verificar-bundle: diretório não encontrado: ${raiz}/`);
  process.exit(1);
}
if (!existsSync(join(raizAbs, "index.html"))) {
  problema(`${join(raiz, "index.html")}: ausente (bundle sem página de entrada)`);
} else {
  seguirGrafo();
  conferirEspelho();
}

let examinados = 0;
const achados = [];
for (const caminho of arquivos(raiz)) {
  examinados += 1;
  const texto = readFileSync(caminho, "utf8");
  for (const [nome, padrao] of PADROES) {
    if (padrao.test(texto)) achados.push(`${caminho}: ${nome}`);
  }
  if (jwtServiceRole(texto)) achados.push(`${caminho}: JWT service_role do Supabase`);
}

if (achados.length) {
  console.error(`verificar-bundle: ${achados.length} possível(is) segredo(s) em ${raiz}/ (valores omitidos):`);
  for (const a of achados) console.error(`  - ${a}`);
}
if (problemas.length) {
  console.error(`verificar-bundle: ${problemas.length} problema(s) de integridade em ${raiz}/:`);
  for (const p of problemas) console.error(`  - ${p}`);
}
if (achados.length || problemas.length) process.exit(1);
console.log(`verificar-bundle: ok — ${examinados} arquivo(s) em ${raiz}/ sem padrão de segredo.`);
