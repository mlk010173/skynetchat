// Honestidade do catálogo exibido na UI (ConnectorExplorer).
import { describe, expect, it } from "vitest";
import catalog from "./data/connectors.json";

describe("catálogo de conectores", () => {
  it("568 entradas e contagem por status fecha", () => {
    expect(catalog.total).toBe(568);
    expect(catalog.connectors).toHaveLength(568);
    expect(Object.values(catalog.contagem).reduce((a, b) => a + b, 0)).toBe(568);
  });

  it("só ativo pode se dizer sem chave; requer_chave/instância não está conectado", () => {
    for (const c of catalog.connectors) {
      expect(["ativo", "requer_chave", "requer_instancia", "invalido", "catalog_only", "capacidade_interna"]).toContain(c.status);
      if (c.status === "requer_chave" || c.status === "requer_instancia") {
        expect(c.credentialsExpected).toBe(true);
        expect(c.capabilities).not.toContain("executar");
      }
      if (c.status === "ativo") expect(c.credentialsExpected).toBe(false);
    }
    expect(catalog.contagem.ativo).toBe(32);
    expect(catalog.contagem.capacidade_interna).toBe(2);
    const openMeteo = catalog.connectors.find((c) => c.id === "open-meteo");
    expect(openMeteo.condicoes).toMatch(/NÃO COMERCIAL/);
  });
});
