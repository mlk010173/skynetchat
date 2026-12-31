import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Contrato da camada de inspiração 2026-12-31: shimmer só como estado
// visual da bolha de geração real, sempre com saída em reduced-motion.
const css = readFileSync(new URL("./design-ui.css", import.meta.url), "utf8");

describe("design inspiração: shimmer + toque", () => {
  it("typing-bubble usa shimmer de texto com keyframes próprios", () => {
    expect(css).toContain(".typing-bubble em");
    expect(css).toContain("background-clip: text");
    expect(css).toContain("@keyframes tbShimmer");
  });
  it("reduced-motion desliga shimmer e devolve cor legível", () => {
    const bloco = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(bloco).toContain(".typing-bubble em");
    expect(bloco).toContain("animation: none");
    expect(bloco).toContain("color: var(--sk-fg-3)");
  });
  it("feedback de toque é leve e também respeita reduced-motion", () => {
    expect(css).toContain(".chip:active");
    expect(css).toContain("transform: scale(0.97)");
    const bloco = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(bloco).toContain("transform: none");
  });
});
