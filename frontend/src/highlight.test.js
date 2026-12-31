import { describe, expect, it } from "vitest";
import { normalizarLinguagem, tokenizarCodigo } from "./highlight.js";

const juntar = (tokens) => tokens.map((t) => t.valor).join("");
const tipos = (tokens) => new Set(tokens.map((t) => t.tipo));

describe("tokenizarCodigo", () => {
  it("JS: palavra-chave, string, número, comentário e função", () => {
    const codigo = '// oi\nconst total = somar(2, 3.5);\nreturn "ok";';
    const tokens = tokenizarCodigo(codigo, "javascript");
    expect(juntar(tokens)).toBe(codigo);
    expect(tipos(tokens)).toEqual(expect.objectContaining(new Set()));
    for (const tipo of ["comentario", "palavra-chave", "funcao", "numero", "string"]) {
      expect(tipos(tokens).has(tipo)).toBe(true);
    }
    expect(tokens.find((t) => t.valor === "const").tipo).toBe("palavra-chave");
    expect(tokens.find((t) => t.valor === "somar").tipo).toBe("funcao");
  });

  it("Python: # é comentário, def/return são palavras-chave", () => {
    const codigo = "# nota\ndef f(x):\n    return x + 1";
    const tokens = tokenizarCodigo(codigo, "python");
    expect(juntar(tokens)).toBe(codigo);
    expect(tokens.find((t) => t.valor.startsWith("#")).tipo).toBe("comentario");
    expect(tokens.find((t) => t.valor === "def").tipo).toBe("palavra-chave");
  });

  it("SQL e JSON: palavra-chave e propriedade", () => {
    const sql = tokenizarCodigo("select nome from contas where id = 7", "sql");
    expect(sql.find((t) => t.valor === "select").tipo).toBe("palavra-chave");
    const json = tokenizarCodigo('{"nome": "skynet", "ativo": true}', "json");
    expect(json.find((t) => t.valor === '"nome"').tipo).toBe("propriedade");
    expect(json.find((t) => t.valor === "true").tipo).toBe("palavra-chave");
  });

  it("HTML: tag e atributo; invariante de reconstrução em tudo", () => {
    const amostras = [
      ['<div class="x">oi</div>', "html"],
      ["local x = 1 -- lua\nprint(x)", "lua"],
      [".a { color: #fff; margin: 0; }", "css"],
      ["echo $HOME # shell", "bash"],
      ["texto livre sem linguagem <script>alert(1)</script>", ""],
      ["", "js"],
    ];
    for (const [codigo, lang] of amostras) {
      expect(juntar(tokenizarCodigo(codigo, lang))).toBe(codigo);
    }
    const html = tokenizarCodigo('<div class="x">oi</div>', "html");
    expect(html.some((t) => t.tipo === "tag")).toBe(true);
    expect(html.some((t) => t.tipo === "atributo" && t.valor === "class")).toBe(true);
  });

  it("aliases de linguagem normalizam", () => {
    expect(normalizarLinguagem("TypeScript")).toBe("ts");
    expect(normalizarLinguagem("bash")).toBe("sh");
    expect(normalizarLinguagem("")).toBe("");
  });
});
