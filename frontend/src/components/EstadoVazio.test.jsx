import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import EstadoVazio from "./EstadoVazio.jsx";

describe("EstadoVazio (§14)", () => {
  it("renderiza título, descrição e ação real", () => {
    const html = renderToStaticMarkup(
      <EstadoVazio titulo="Nada aqui ainda" descricao="Orientação objetiva." acao={{ rotulo: "Tentar de novo", onClick: () => {} }} />,
    );
    expect(html).toContain("estado-vazio");
    expect(html).toContain("Nada aqui ainda");
    expect(html).toContain("Orientação objetiva.");
    expect(html).toContain("<button");
    expect(html).toContain("Tentar de novo");
  });

  it("sem ação, não renderiza botão decorativo", () => {
    const html = renderToStaticMarkup(<EstadoVazio titulo="Nenhuma notificação." />);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<a ");
  });

  it("sem título, não renderiza nada", () => {
    expect(renderToStaticMarkup(<EstadoVazio />)).toBe("");
  });
});
