import { describe, expect, it } from "vitest";
import {
  atualizarMensagemImagem,
  estadoImagem,
  podeRetentarImagem,
  rotuloDecorrido,
  rotuloFaseImagem,
} from "./imagem-estado.js";

describe("skeleton honesto da imagem", () => {
  it("fases descrevem a chamada real em curso, sem percentual inventado", () => {
    expect(rotuloFaseImagem("enviando")).toContain("aguardando o provedor");
    expect(rotuloFaseImagem("ponte")).toContain("ponte do agente");
    expect(rotuloFaseImagem("banana")).toContain("aguardando o provedor");
    expect(rotuloFaseImagem("enviando")).not.toMatch(/\d+%/);
  });

  it("tempo decorrido é o relógio real, sem promessa de total", () => {
    expect(rotuloDecorrido(1000, 1000)).toBe("há 0s");
    expect(rotuloDecorrido(1000, 13000)).toBe("há 12s");
    expect(rotuloDecorrido(0, 65000)).toBe("há 1min 05s");
    expect(rotuloDecorrido(null, 1000)).toBeNull();
    expect(rotuloDecorrido(2000, 1000)).toBeNull();
  });

  it("resultado cai na bolha dona (mid), não na última da lista", () => {
    const msgs = [
      { role: "assistant", mid: "img1", imagemEstado: "gerando" },
      { role: "user", text: "outra coisa" },
      { role: "assistant", text: "resposta nova" },
    ];
    const pronta = atualizarMensagemImagem(msgs, "img1", { imagemEstado: "pronta", image: "x" });
    expect(pronta[0].imagemEstado).toBe("pronta");
    expect(pronta[2].image).toBeUndefined();
    // conversa trocou: id sumiu, lista intacta (mesma referência)
    expect(atualizarMensagemImagem(msgs, "sumiu", { image: "x" })).toBe(msgs);
    expect(atualizarMensagemImagem(msgs, null, {})).toBe(msgs);
  });

  it("retry exige prompt preservado e não fura bloqueio de permissão", () => {
    expect(podeRetentarImagem({ imagemEstado: "erro", imagemPrompt: "um lobo" })).toBe(true);
    expect(podeRetentarImagem({ imagemEstado: "cancelada", imagemPrompt: "um lobo" })).toBe(true);
    expect(podeRetentarImagem({ imagemEstado: "gerando", imagemPrompt: "um lobo" })).toBe(false);
    expect(podeRetentarImagem({ imagemEstado: "pronta", imagemPrompt: "um lobo" })).toBe(false);
    expect(podeRetentarImagem({ imagemEstado: "erro", imagemPrompt: "  " })).toBe(false);
    expect(podeRetentarImagem({
      imagemEstado: "erro", imagemPrompt: "um lobo", imagemCodigo: "permissao_bloqueada",
    })).toBe(false);
  });

  it("estado ausente para mensagens comuns", () => {
    expect(estadoImagem({ role: "assistant", text: "oi" })).toBe("ausente");
    expect(estadoImagem(null)).toBe("ausente");
    expect(estadoImagem({ imagemEstado: "gerando" })).toBe("gerando");
  });
});
