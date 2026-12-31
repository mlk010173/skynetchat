import { readFileSync } from "node:fs";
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
