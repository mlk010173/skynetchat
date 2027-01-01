import { describe, expect, it } from "vitest";
import {
  aplicarTransicao, decisaoEmCurso, destinoRetomada, estadoCartao, podeDecidir, resumoLegivel, rotuloBotaoDecisao,
} from "./permissao-fluxo.js";

describe("cartão de permissão", () => {
  it("classifica os estados, inclusive sem-id (botão morto de antes)", () => {
    expect(estadoCartao(null)).toBe("ausente");
    expect(estadoCartao({ id: null, ferramenta: "imagem" })).toBe("sem-id");
    expect(estadoCartao({ id: "p1" })).toBe("pendente");
    expect(estadoCartao({ id: "p1", decidindo: true })).toBe("decidindo");
    expect(estadoCartao({ id: "p1", resolvido: true })).toBe("autorizado");
    expect(estadoCartao({ id: "p1", resolvido: true, negado: true })).toBe("negado");
    expect(estadoCartao({ id: "p1", erroDecisao: "rede" })).toBe("erro");
  });

  it("só pendente/erro aceita clique (sem duplo clique nem clique pós-decisão)", () => {
    expect(podeDecidir({ id: "p1" })).toBe(true);
    expect(podeDecidir({ id: "p1", erroDecisao: "x" })).toBe(true);
    expect(podeDecidir({ id: "p1", decidindo: true })).toBe(false);
    expect(podeDecidir({ id: "p1", resolvido: true })).toBe(false);
    expect(podeDecidir({ id: null })).toBe(false);
  });

  it("negar marca resolvido+negado; autorizar marca resolvido", () => {
    const msgs = [{ role: "assistant", permissao: { id: "p1", ferramenta: "imagem" } }];
    const negado = aplicarTransicao(msgs, "p1", "negado");
    expect(estadoCartao(negado[0].permissao)).toBe("negado");
    const autorizado = aplicarTransicao(msgs, "p1", "autorizado");
    expect(estadoCartao(autorizado[0].permissao)).toBe("autorizado");
    // original intacta (imutável)
    expect(msgs[0].permissao.resolvido).toBeUndefined();
  });

  it("erro de rede volta a ser clicável e guarda a mensagem", () => {
    const msgs = [{ role: "assistant", permissao: { id: "p1", decidindo: true } }];
    const comErro = aplicarTransicao(msgs, "p1", "erro", "Sem conexão.");
    expect(estadoCartao(comErro[0].permissao)).toBe("erro");
    expect(comErro[0].permissao.erroDecisao).toBe("Sem conexão.");
    expect(podeDecidir(comErro[0].permissao)).toBe(true);
  });

  it("pedido desconhecido não muda a lista (mesma referência)", () => {
    const msgs = [{ role: "assistant", permissao: { id: "p1" } }];
    expect(aplicarTransicao(msgs, "outro", "autorizado")).toBe(msgs);
  });

  it("feedback imediato cai no botão clicado: negar não vira 'Autorizando…'", () => {
    const msgs = [{ role: "assistant", permissao: { id: "p1", ferramenta: "imagem" } }];
    const negando = aplicarTransicao(msgs, "p1", "decidindo", null, "negar")[0].permissao;
    expect(rotuloBotaoDecisao(negando, false)).toBe("Negando…");
    expect(rotuloBotaoDecisao(negando, true)).toBe("Autorizar e executar");
    expect(decisaoEmCurso(negando, false)).toBe(true);
    expect(decisaoEmCurso(negando, true)).toBe(false);
    expect(podeDecidir(negando)).toBe(false);

    const autorizando = aplicarTransicao(msgs, "p1", "decidindo", null, "autorizar")[0].permissao;
    expect(rotuloBotaoDecisao(autorizando, true)).toBe("Autorizando…");
    expect(rotuloBotaoDecisao(autorizando, false)).toBe("Negar");

    // erro limpa a escolha: botões voltam ao rótulo normal e clicáveis
    const comErro = aplicarTransicao(
      [{ role: "assistant", permissao: negando }], "p1", "erro", "Sem conexão.",
    )[0].permissao;
    expect(comErro.escolha).toBeNull();
    expect(rotuloBotaoDecisao(comErro, false)).toBe("Negar");
    expect(podeDecidir(comErro)).toBe(true);
  });

  it("autorizar com chat ocupado enfileira a retomada em vez de descartar", () => {
    expect(destinoRetomada({ ocupado: true })).toBe("enfileirar");
    expect(destinoRetomada({ ocupado: false })).toBe("retomar-agora");
  });
});

describe("resumoLegivel (JSON cru do print)", () => {
  it("resumo legado com JSON vira texto humano com o prompt", () => {
    expect(resumoLegivel({ ferramenta: "imagem", rotulo: "Gerar imagem", resumo: 'Gerar imagem: {"prompt":"Lua roxa"}' }))
      .toBe("imagem: Lua roxa");
  });
  it("resumo já humano passa intacto; vazio cai no texto padrão", () => {
    expect(resumoLegivel({ ferramenta: "imagem", resumo: "imagem: Lua roxa" })).toBe("imagem: Lua roxa");
    expect(resumoLegivel({ ferramenta: "imagem", resumo: "" })).toContain("executar esta ação");
  });
  it("JSON truncado/ilegível nunca aparece cru", () => {
    const r = resumoLegivel({ ferramenta: "imagem", rotulo: "Gerar imagem", resumo: 'Gerar imagem: {"prompt":"Lua' });
    expect(r).toBe("Gerar imagem");
    expect(r).not.toContain("{");
  });
});
