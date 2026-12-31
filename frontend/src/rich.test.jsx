import { describe, expect, it, vi } from "vitest";

// rich.jsx -> media.jsx -> lib.js cria cliente Supabase no import;
// sem env no CI isso quebra a coleta. Mock mínimo, sem rede.
vi.mock("./lib.js", () => ({
  SUPA_URL: "https://example.supabase.co",
  SUPA_ANON: "anon-teste",
  API: "https://example.supabase.co/functions/v1",
  supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
}));
import { renderToStaticMarkup } from "react-dom/server";
import RichText from "./rich.jsx";

// Regressão da frente (e): markdown-blocos.js existia testado, mas o RichText
// não o usava — tabela/título/citação/checklist chegavam como texto literal.
describe("RichText markdown completo", () => {
  it("tabela vira <table> com alinhamento e botão copiar CSV", () => {
    const html = renderToStaticMarkup(
      <RichText texto={"| Nome | Valor |\n|---|---:|\n| **a** | 10 |"} />,
    );
    expect(html).toContain("<table");
    expect(html).toContain("rich-tabela-wrap");
    expect(html).toContain("copiar CSV");
    expect(html).toContain("<strong><span>a</span></strong>");
    expect(html).not.toContain("| Nome |");
  });

  it("título, citação, checklist e separador renderizam", () => {
    const html = renderToStaticMarkup(
      <RichText texto={"# Título\n\n> nota\n\n- [x] feito\n- [ ] pendente\n\n---"} />,
    );
    expect(html).toContain("<h2");
    expect(html).toContain("<blockquote");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("checked");
    expect(html).toContain("<hr");
  });

  it("imagem inline e link seguro; javascript: não vira link", () => {
    const html = renderToStaticMarkup(
      <RichText texto={"veja ![foto](https://exemplo.com/f.png) e [ok](https://exemplo.com) e [x](javascript:alert(1))"} />,
    );
    expect(html).toContain('src="https://exemplo.com/f.png"');
    expect(html).toContain('href="https://exemplo.com"');
    expect(html).not.toContain('href="javascript:');
  });

  it("código mantém copiar e HTML cru não vira marcação", () => {
    const html = renderToStaticMarkup(
      <RichText texto={"```js\nconst a = 1;\n```\n\n<img src=x onerror=alert(1)>"} />,
    );
    expect(html).toContain("rich-code");
    expect(html).toContain("copiar");
    expect(html).not.toContain("<img src=\"x\"");
    expect(html).toContain("&lt;img");
  });
});
