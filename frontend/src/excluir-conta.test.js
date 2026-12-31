import { describe, expect, it } from "vitest";
import { CONFIRMACAO_EXCLUIR, confirmacaoValida, podeExcluir } from "./excluir-conta.js";

describe("confirmacaoValida", () => {
  it("aceita EXCLUIR exacto (com espaços nas pontas)", () => {
    expect(confirmacaoValida("EXCLUIR")).toBe(true);
    expect(confirmacaoValida("  EXCLUIR  ")).toBe(true);
    expect(CONFIRMACAO_EXCLUIR).toBe("EXCLUIR");
  });
  it("recusa caixa baixa, parcial e vazio", () => {
    expect(confirmacaoValida("excluir")).toBe(false);
    expect(confirmacaoValida("EXCLUI")).toBe(false);
    expect(confirmacaoValida("EXCLUIR AGORA")).toBe(false);
    expect(confirmacaoValida("")).toBe(false);
    expect(confirmacaoValida(null)).toBe(false);
  });
});

describe("podeExcluir", () => {
  it("só logado, confirmado e sem pedido em andamento", () => {
    expect(podeExcluir({ logado: true, confirmacao: "EXCLUIR", ocupado: false })).toBe(true);
    expect(podeExcluir({ logado: false, confirmacao: "EXCLUIR", ocupado: false })).toBe(false);
    expect(podeExcluir({ logado: true, confirmacao: "excluir", ocupado: false })).toBe(false);
    expect(podeExcluir({ logado: true, confirmacao: "EXCLUIR", ocupado: true })).toBe(false);
  });
});
