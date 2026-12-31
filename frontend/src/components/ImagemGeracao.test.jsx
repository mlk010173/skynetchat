import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import ImagemGeracao from "./ImagemGeracao.jsx";

const base = { role: "assistant", mid: "img1", imagemPrompt: "um lobo azul" };

describe("bolha de geração de imagem", () => {
  it("gerando: skeleton com fase honesta, prompt e cancelar na bolha", () => {
    const html = renderToStaticMarkup(
      <ImagemGeracao message={{ ...base, imagemEstado: "gerando", imagemFase: "enviando", imagemInicio: Date.now() }} />,
    );
    expect(html).toContain("img-skeleton");
    expect(html).toContain("aguardando o provedor");
    expect(html).toContain("um lobo azul");
    expect(html).toContain("Cancelar geração");
    expect(html).not.toMatch(/\d+%/);
  });

  it("fase ponte aparece quando a tentativa real muda", () => {
    const html = renderToStaticMarkup(
      <ImagemGeracao message={{ ...base, imagemEstado: "gerando", imagemFase: "ponte", imagemInicio: Date.now() }} />,
    );
    expect(html).toContain("ponte do agente");
  });

  it("erro: alerta com retry do mesmo prompt; bloqueada mostra Permissões sem retry", () => {
    const erro = renderToStaticMarkup(
      <ImagemGeracao message={{ ...base, imagemEstado: "erro", imagemErro: "provedor caiu" }} />,
    );
    expect(erro).toContain('role="alert"');
    expect(erro).toContain("provedor caiu");
    expect(erro).toContain("Tentar de novo");

    const bloqueada = renderToStaticMarkup(
      <ImagemGeracao message={{ ...base, imagemEstado: "erro", imagemErro: "bloqueada", imagemCodigo: "permissao_bloqueada" }} />,
    );
    expect(bloqueada).toContain("Abrir Permissões");
    expect(bloqueada).not.toContain("Tentar de novo");
  });

  it("cancelada: honesta sobre o provedor e oferece gerar de novo; pronta não renderiza", () => {
    const html = renderToStaticMarkup(
      <ImagemGeracao message={{ ...base, imagemEstado: "cancelada" }} />,
    );
    expect(html).toContain("cancelada nesta tela");
    expect(html).toContain("Gerar de novo");
    expect(renderToStaticMarkup(
      <ImagemGeracao message={{ ...base, imagemEstado: "pronta" }} />,
    )).toBe("");
  });
});
