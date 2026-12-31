import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Contratos fila C (2026-12-31): tema claro legível, páginas internas
// roláveis, PWA relativo a subpath e teclado mobile sem cobrir composer.
const design = readFileSync(new URL("./design-ui.css", import.meta.url), "utf8");
const layout = readFileSync(new URL("./layout.css", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../public/manifest-v2.json", import.meta.url), "utf8"));
const index = readFileSync(new URL("../index.html", import.meta.url), "utf8");

describe("fila C frontend", () => {
  it("tema claro: texto-corpo é cor de texto, não de superfície", () => {
    const bloco = design.slice(design.indexOf(':root[data-theme="white"]{\n  --texto-corpo'));
    expect(bloco.slice(0, 200)).toContain("--texto-corpo: var(--sk-fg);");
    expect(bloco.slice(0, 200)).not.toContain("--texto-corpo: var(--sk-surface-2);");
  });
  it("páginas internas têm scroll próprio (body é overflow hidden)", () => {
    for (const cls of [".arquivo-pagina", ".tela-permissoes", ".sbx", ".lem-page", ".dev-page", ".tela-crm", ".wg-shell", ".pc-page"]) {
      expect(layout).toContain(cls);
    }
    expect(layout).toContain("height: 100dvh; overflow-y: auto;");
  });
  it("manifest relativo funciona em subpath (Pages)", () => {
    expect(manifest.id).toBe("./");
    expect(manifest.scope).toBe("./");
    expect(manifest.start_url).toBe("./");
  });
  it("viewport redimensiona com teclado virtual e OG declara ALPHA", () => {
    expect(index).toContain("interactive-widget=resizes-content");
    expect(index).toContain("SKYNETchat (ALPHA)");
  });
  it("mobile: campos 16px (sem zoom iOS) e alvo 48px em ponteiro grosso", () => {
    expect(layout).toContain("input, textarea, select { font-size: 16px; }");
    expect(layout).toContain("@media (pointer: coarse)");
    expect(layout).toContain(".icon-btn { width: 48px; height: 48px; }");
  });
});
