import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Dropdown, { SecaoDropdown } from "./Dropdown.jsx";

describe("Dropdown personalizado (sem select nativo)", () => {
  it("mostra o valor atual e não usa <select>", () => {
    const html = renderToStaticMarkup(
      <Dropdown value="pro" ariaLabel="Plano" opcoes={[{ value: "free", label: "Gratuito" }, { value: "pro", label: "PRO" }]} onChange={() => {}} />,
    );
    expect(html).not.toContain("<select");
    expect(html).toContain("PRO");
    expect(html).toContain('aria-haspopup="listbox"');
  });
  it("aceita children <option> e placeholder honesto", () => {
    const html = renderToStaticMarkup(
      <Dropdown value="" placeholder="Escolher" onChange={() => {}}><option value="a">A</option></Dropdown>,
    );
    expect(html).toContain("Escolher");
  });
  it("seção recolhível começa fechada e expõe aria-expanded", () => {
    const html = renderToStaticMarkup(<SecaoDropdown titulo="Ajuda"><p>x</p></SecaoDropdown>);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("<p>x</p>");
  });
});
