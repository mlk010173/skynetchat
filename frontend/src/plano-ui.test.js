import { describe, expect, it } from "vitest";
import { estadoAvancado, limiteDiarioUI, podeAvancadoUI, rotuloAvancado, rotuloCota } from "./plano-ui.js";

describe("plano-ui (espelho do _shared/plano.ts)", () => {
  it("libera só PRO/admin (tier) ou dev/admin/owner/dono (role)", () => {
    expect(podeAvancadoUI({ tier: "pro", role: "user" })).toBe(true);
    expect(podeAvancadoUI({ tier: "admin", role: "user" })).toBe(true);
    expect(podeAvancadoUI({ tier: "free", role: "dev" })).toBe(true);
    expect(podeAvancadoUI({ tier: "free", role: "admin" })).toBe(true);
    expect(podeAvancadoUI({ tier: " PRO ", role: "user" })).toBe(true);
  });

  it("free/user e valores desconhecidos são fechados (fail-closed)", () => {
    expect(podeAvancadoUI({ tier: "free", role: "user" })).toBe(false);
    expect(podeAvancadoUI({ tier: "premium", role: "user" })).toBe(false);
    expect(podeAvancadoUI({})).toBe(false);
    expect(podeAvancadoUI()).toBe(false);
  });

  it("estado: anon bloqueado, logado sem plano confirmado é desconhecido", () => {
    expect(estadoAvancado({ logged: false, plano: null })).toBe("bloqueado");
    expect(estadoAvancado({ logged: true, plano: null })).toBe("desconhecido");
    expect(estadoAvancado({ logged: true, plano: { tier: "free", role: "user" } })).toBe("bloqueado");
    expect(estadoAvancado({ logged: true, plano: { tier: "pro", role: "user" } })).toBe("liberado");
  });

  it("rótulo bloqueado diz que o free não inclui; desconhecido não desabilita", () => {
    const b = rotuloAvancado("Codex", "bloqueado", { logged: true });
    expect(b.bloqueado).toBe(true);
    expect(b.tag).toContain("bloqueado");
    expect(b.desc).toContain("free");
    expect(rotuloAvancado("Computador", "bloqueado", { logged: false }).desc).toContain("entre");
    expect(rotuloAvancado("Codex", "desconhecido", { logged: true }).bloqueado).toBe(false);
    expect(rotuloAvancado("Codex", "liberado", { logged: true }).bloqueado).toBe(false);
  });
});

describe("cota diária visível (espelho de limiteDiario/sessao.ts)", () => {
  it("tetos: free/desconhecido 40, pro 400, admin 2000, dev sem teto", () => {
    expect(limiteDiarioUI({ tier: "free", role: "user" })).toBe(40);
    expect(limiteDiarioUI({})).toBe(40);
    expect(limiteDiarioUI({ tier: "pro" })).toBe(400);
    expect(limiteDiarioUI({ tier: "admin" })).toBe(2000);
    expect(limiteDiarioUI({ tier: "free", role: "dev" })).toBeNull();
  });
  it("sem cota do servidor mostra só o teto, nunca uso inventado", () => {
    expect(rotuloCota({ logged: true, plano: { tier: "free", role: "user" } })).toContain("40 mensagens/dia");
    expect(rotuloCota({ logged: true, plano: null })).toContain("40 mensagens/dia");
    expect(rotuloCota({ logged: false })).toContain("40 mensagens/dia");
    expect(rotuloCota({ logged: true, plano: { tier: "free", role: "dev" } })).toBeNull();
  });
  it("com cota real do backend mostra usado/limite/restam", () => {
    expect(rotuloCota({ logged: true, plano: { tier: "free" }, cota: { usado: 7, limite: 40 } }))
      .toBe("7 de 40 mensagens hoje · restam 33");
    expect(rotuloCota({ logged: true, plano: { tier: "free" }, cota: { usado: 41, limite: 40 } }))
      .toContain("restam 0");
  });
});
