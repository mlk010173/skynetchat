import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import WidgetChat from "./chat-widgets.jsx";

// Render dos cartões na conversa: sucesso com dado real do quadro, erro
// honesto quando o quadro é inválido (nunca número inventado na tela).
describe("widgets no chat (render)", () => {
  it("conversor mostra valor convertido, taxa e ação de atualizar", () => {
    const html = renderToStaticMarkup(
      <WidgetChat quadro={{ tipo: "conversor", dados: { de: "USD", para: "BRL", valor: 100, taxa: 5.5, resultado: 550, fonte: "open.er-api.com" } }} />,
    );
    expect(html).toContain("Conversor");
    expect(html).toContain("550,00 BRL");
    expect(html).toContain("1 USD = 5,50 BRL");
    expect(html).toContain("Atualizar taxa");
    expect(html).toContain("Copiar resultado");
    expect(html).toContain('aria-label="Valor em USD"');
  });

  it("conversor com quadro inválido mostra erro, sem resultado fingido", () => {
    const html = renderToStaticMarkup(
      <WidgetChat quadro={{ tipo: "conversor", dados: { de: "USD", para: "BRL", taxa: 0 } }} />,
    );
    expect(html).toContain("não veio com dados válidos");
    expect(html).not.toContain("BRL</p>");
  });

  it("relógio mostra hora do servidor em Brasília; inválido oferece tentar de novo", () => {
    const html = renderToStaticMarkup(
      <WidgetChat quadro={{ tipo: "relogio", dados: { timestamp: 1798750445000, fuso: "America/Sao_Paulo", fonte: "servidor SKYNET" } }} />,
    );
    expect(html).toContain("Relógio");
    expect(html).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(html).toContain("horário de Brasília");
    expect(html).toContain("Copiar hora");

    const erro = renderToStaticMarkup(
      <WidgetChat quadro={{ tipo: "relogio", dados: {} }} aoPedirDeNovo={() => {}} />,
    );
    expect(erro).toContain("não informou um horário válido");
    expect(erro).toContain("Tentar de novo");
  });

  it("clima renderiza o cartão existente com atualizar real", () => {
    const html = renderToStaticMarkup(
      <WidgetChat quadro={{
        tipo: "clima",
        dados: {
          cidade: "São Paulo", pais: "BR", fonte: "Open-Meteo",
          agora: { temp: 29, sensacao: 31, umidade: 55, vento: 12, descricao: "quase limpo" },
          hoje: { min: 21, max: 32, nascer: "05:20", por: "18:55" },
          horas: [{ hora: "17:00", temp: 29, chuva: 10, vento: 12 }, { hora: "18:00", temp: 28, chuva: 20, vento: 10 }],
          dias: [],
        },
      }} />,
    );
    expect(html).toContain("São Paulo");
    expect(html).toContain("29°");
    expect(html).toContain("Atualizar clima");
    expect(html).toContain("Copiar resumo");
  });

  it("quadro desconhecido não renderiza nada", () => {
    expect(renderToStaticMarkup(<WidgetChat quadro={{ tipo: "outro", dados: {} }} />)).toBe("");
    expect(renderToStaticMarkup(<WidgetChat quadro={null} />)).toBe("");
  });
});
