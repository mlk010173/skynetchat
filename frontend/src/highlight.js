// SKYNET · syntax highlighting próprio, sem dependência (puro, testável).
//
// Antes o bloco de código era <pre><code> monocromático. Aqui um tokenizer
// pequeno e seguro: devolve TOKENS { tipo, valor } e quem renderiza é o
// React (texto vira texto — nenhum HTML cru, sem caminho de XSS).
// Cobre as linguagens que o chat mais entrega: JS/TS/JSX, Python, SQL,
// JSON, CSS, HTML/XML, shell, Lua, Go/Rust/Java/C# (família C), YAML/TOML.
// Linguagem desconhecida: comentários/strings/números ainda destacam.

const PALAVRAS = {
  js: "const let var function return if else for while do switch case break continue new class extends super this typeof instanceof in of try catch finally throw async await yield import from export default delete void null undefined true false",
  py: "def return if elif else for while in not and or is None True False class import from as with try except finally raise lambda pass break continue yield async await global nonlocal assert del print self",
  sql: "select from where insert into values update set delete create table alter drop join left right inner outer on group by order having limit offset as and or not null primary key foreign references index view union all distinct case when then else end",
  css: "important media import keyframes from to root hover focus active before after",
  sh: "if then else elif fi for while do done case esac function return echo export local set unset shift exit source in",
  lua: "local function end if then else elseif for while do return break repeat until in and or not nil true false",
  go: "func var const type struct interface map chan go defer return if else for range switch case break continue package import nil true false",
  rust: "fn let mut const static struct enum impl trait for in if else match return loop while break continue pub use mod where ref move type self Self true false",
  java: "public private protected static final class interface extends implements new return if else for while switch case break continue try catch finally throw throws void int long double float boolean char byte short this super null true false import package enum abstract synchronized volatile transient instanceof",
  c: "int long short char void float double unsigned signed struct union enum typedef static const volatile extern return if else for while do switch case break continue sizeof NULL true false include define",
  yaml: "true false null yes no on off",
};
PALAVRAS.ts = PALAVRAS.js + " interface type enum implements readonly private public protected abstract as keyof infer namespace declare string number boolean any unknown never";
PALAVRAS.jsx = PALAVRAS.ts;
PALAVRAS.tsx = PALAVRAS.ts;
PALAVRAS.json = "true false null";
PALAVRAS.html = "";
PALAVRAS.xml = "";
PALAVRAS.toml = PALAVRAS.yaml;

const ALIAS = {
  javascript: "js", mjs: "js", cjs: "js", typescript: "ts",
  python: "py", py3: "py", shell: "sh", bash: "sh", zsh: "sh",
  htm: "html", svg: "html", yml: "yaml", golang: "go", rs: "rust",
  "c++": "c", cpp: "c", csharp: "java", "c#": "java", php: "js",
};

export function normalizarLinguagem(linguagem) {
  const l = String(linguagem ?? "").trim().toLowerCase();
  return ALIAS[l] ?? l;
}

const RE = {
  comentarioLinha: /\/\/[^\n]*|#[^\n]*|--[^\n]*/y,
  comentarioBloco: /\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\{-|"""[\s\S]*?"""|'''[\s\S]*?'''/y,
  string: /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y,
  numero: /\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/y,
  palavra: /[A-Za-z_$À-ÿ][\w$À-ÿ]*/y,
  propriedade: /[A-Za-z-][\w-]*(?=\s*:)/y,
  tag: /<\/?[A-Za-z][\w-]*/y,
  atributo: /[A-Za-z-]+(?==)/y,
};

function tentar(re, codigo, pos) {
  re.lastIndex = pos;
  const m = re.exec(codigo);
  return m && m.index === pos ? m[0] : null;
}

/**
 * Tokeniza `codigo` na `linguagem`. Concatenar os valores reproduz o código
 * EXATO (invariante testada) — destaque nunca come nem inventa caractere.
 */
export function tokenizarCodigo(codigo, linguagem) {
  const fonte = String(codigo ?? "");
  const lang = normalizarLinguagem(linguagem);
  const palavras = new Set((PALAVRAS[lang] ?? "").split(/\s+/).filter(Boolean));
  const tokens = [];
  const empurrar = (tipo, valor) => {
    if (!valor) return;
    const ultimo = tokens[tokens.length - 1];
    if (ultimo && ultimo.tipo === tipo) ultimo.valor += valor;
    else tokens.push({ tipo, valor });
  };

  let i = 0;
  while (i < fonte.length) {
    const resto = fonte.slice(i, i + 2);
    let m = null;

    // comentários (por família de linguagem, para # não virar comentário em CSS)
    if (["js", "ts", "jsx", "tsx", "go", "rust", "java", "c", "css"].includes(lang) && resto === "/*") {
      m = tentar(RE.comentarioBloco, fonte, i);
      if (m) { empurrar("comentario", m); i += m.length; continue; }
    }
    if ((lang === "html" || lang === "xml") && fonte.startsWith("<!--", i)) {
      m = tentar(RE.comentarioBloco, fonte, i);
      if (m) { empurrar("comentario", m); i += m.length; continue; }
    }
    if (["js", "ts", "jsx", "tsx", "go", "rust", "java", "c"].includes(lang) && resto === "//") {
      m = tentar(RE.comentarioLinha, fonte, i);
      if (m) { empurrar("comentario", m); i += m.length; continue; }
    }
    if (["py", "sh", "yaml", "toml"].includes(lang) && fonte[i] === "#") {
      m = tentar(RE.comentarioLinha, fonte, i);
      if (m) { empurrar("comentario", m); i += m.length; continue; }
    }
    if ((lang === "sql" || lang === "lua") && resto === "--") {
      m = tentar(RE.comentarioLinha, fonte, i);
      if (m) { empurrar("comentario", m); i += m.length; continue; }
    }
    if (lang === "py" && (fonte.startsWith('"""', i) || fonte.startsWith("'''", i))) {
      m = tentar(RE.comentarioBloco, fonte, i);
      if (m) { empurrar("string", m); i += m.length; continue; }
    }

    // strings
    if (fonte[i] === '"' || fonte[i] === "'" || fonte[i] === "`") {
      m = tentar(RE.string, fonte, i);
      if (m) {
        // chave de JSON ("nome":) é propriedade, não string comum
        const ehChave = lang === "json" && /^\s*:/.test(fonte.slice(i + m.length));
        empurrar(ehChave ? "propriedade" : "string", m);
        i += m.length; continue;
      }
    }

    // HTML: tag e atributo
    if (lang === "html" || lang === "xml") {
      m = tentar(RE.tag, fonte, i);
      if (m) { empurrar("tag", m); i += m.length; continue; }
      m = tentar(RE.atributo, fonte, i);
      if (m) { empurrar("atributo", m); i += m.length; continue; }
    }

    // números
    if (/[0-9]/.test(fonte[i])) {
      m = tentar(RE.numero, fonte, i);
      if (m) { empurrar("numero", m); i += m.length; continue; }
    }

    // palavras: palavra-chave, propriedade (chave:), chamada de função, tipo
    m = tentar(RE.palavra, fonte, i);
    if (m) {
      const depois = fonte.slice(i + m.length).match(/^\s*(\(|:)/)?.[1];
      if (palavras.has(m) || palavras.has(m.toLowerCase())) empurrar("palavra-chave", m);
      else if (lang === "json" && depois === ":") empurrar("propriedade", m);
      else if ((lang === "css" || lang === "yaml" || lang === "toml") && depois === ":") empurrar("propriedade", m);
      else if (depois === "(") empurrar("funcao", m);
      else if (/^[A-Z]/.test(m)) empurrar("tipo", m);
      else empurrar("texto", m);
      i += m.length;
      continue;
    }

    empurrar("texto", fonte[i]);
    i++;
  }
  return tokens;
}
