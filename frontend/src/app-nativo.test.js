import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// App, não site (2027-01-01): sem zoom de site, sem bloquear pinch.
const css = readFileSync(new URL("./app-nativo.css", import.meta.url), "utf8");
const main = readFileSync(new URL("./main.jsx", import.meta.url), "utf8");
const index = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../public/manifest-v2.json", import.meta.url), "utf8"));
const dropdown = readFileSync(new URL("./components/Dropdown.css", import.meta.url), "utf8");

describe("app nativo (sem zoom/coisas de site)", () => {
  it("app-nativo.css é a última camada da cascata", () => {
    expect(main.indexOf("app-nativo.css")).toBeGreaterThan(main.indexOf("mobile-limpo.css"));
  });
  it("campo de texto >=16px no toque vence regra de classe (zoom iOS)", () => {
    expect(css).toContain("font-size: 16px !important");
    expect(css).toContain('input:not([type="checkbox"])');
  });
  it("sem double-tap zoom, mas pinch livre (acessibilidade)", () => {
    expect(css).toContain("touch-action: manipulation");
    expect(index).not.toContain("maximum-scale");
    expect(index).not.toContain("user-scalable=no");
    expect(index).toContain("viewport-fit=cover");
  });
  it("sem pull-to-refresh/bounce nem inflação de texto", () => {
    expect(css).toContain("overscroll-behavior: none");
    expect(css).toContain("overscroll-behavior: contain");
    expect(css).toContain("text-size-adjust: 100%");
  });
  it("toda página interna rola e o fim é alcançável (última seção não corta)", () => {
    for (const raiz of [".auth-page", ".arquivo-pagina", ".wg-shell", ".tela-permissoes",
      ".sbx", ".lem-page", ".dev-page", ".pc-page", ".tela-crm", ".pagina-ferramentas",
      ".ck-pagina", ".perm-pagina", ".doc-page"]) {
      expect(css).toContain(raiz);
    }
    expect(css).toContain("overflow-y: auto");
    expect(css).toContain("touch-action: pan-y");
    expect(css).toContain("grid-auto-rows: max-content");
    expect(css).toContain(".auth-page { display: block; }");
    expect(css).toContain(".pro-modal-wrap");
    expect(css).toContain("safe-area-inset-bottom");
  });
  it("dropdown da última linha da seção não é cortado", () => {
    expect(dropdown).toContain(".secao-dd:has(.dd-lista)");
    expect(dropdown).not.toMatch(/\.secao-dd \{[^}]*overflow: hidden/);
  });
  it("instalável como app standalone", () => {
    expect(index).toContain('name="mobile-web-app-capable"');
    expect(index).toContain('name="apple-mobile-web-app-capable"');
    expect(manifest.display).toBe("standalone");
    expect(manifest.display_override).toContain("standalone");
  });
});
