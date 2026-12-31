import { readFileSync, readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Contrato anti-sobreposicao: banner nao pode voltar a cobrir composer/widget.
const css = readFileSync(new URL("./consentimento.css", import.meta.url), "utf8");
const jsx = readFileSync(new URL("./components/BannerCookies.jsx", import.meta.url), "utf8");

describe("banner de cookies nao cobre composer/widget", () => {
  it("z-index do banner fica abaixo de drawer/menus/modais", () => {
    const bloco = css.match(/\.ck-banner \{[^}]+\}/)?.[0] ?? "";
    const z = Number(bloco.match(/z-index:\s*(\d+)/)?.[1]);
    expect(z).toBeLessThan(40);
  });
  it("reserva de altura medida empurra o .app (composer no fluxo sobe)", () => {
    expect(css).toContain("html.ck-banner-aberto .app");
    expect(css).toContain("var(--ck-banner-altura");
    expect(jsx).toContain("--ck-banner-altura");
    expect(jsx).toContain("ResizeObserver");
    expect(jsx).toContain('classList.remove("ck-banner-aberto")');
  });
});

const app = readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
const main = readFileSync(new URL("./main.jsx", import.meta.url), "utf8");
const banner = jsx;

describe("consentimento global e links reais", () => {
  it("banner montado no App (todas as rotas), nao so na Home", () => {
    expect(app).toContain("BannerCookies");
    expect(app).toContain('path="/cookies"');
    expect(app).toContain('path="/privacidade"');
  });
  it("banner linka privacidade e cookies reais", () => {
    expect(banner).toContain('to="/privacidade"');
    expect(banner).toContain('to="/cookies"');
    expect(banner).toContain("Aceitar tudo");
    expect(banner).toContain("Só essenciais");
    expect(banner).toContain("Personalizar");
  });
  it("reserva tambem fora da Home e enforcement na abertura", () => {
    expect(css).toContain("body:not(:has(.app))");
    expect(main).toContain("aplicarEnforcement()");
  });
  it("nenhuma gravacao direta em storage fora de consentimento.js", () => {
    const raiz = new URL(".", import.meta.url).pathname;
    const arquivos = [];
    const andar = (dir) => {
      for (const nome of readdirSync(dir)) {
        const caminho = `${dir}/${nome}`;
        if (statSync(caminho).isDirectory()) andar(caminho);
        else if (/\.(jsx?|tsx?)$/.test(nome) && !nome.includes(".test.")) arquivos.push(caminho);
      }
    };
    andar(raiz.replace(/\/$/, ""));
    const infratores = arquivos.filter((a) => !a.endsWith("consentimento.js"))
      .filter((a) => /\.setItem\(|document\.cookie\s*=/.test(readFileSync(a, "utf8")));
    expect(infratores).toEqual([]);
  });
});
