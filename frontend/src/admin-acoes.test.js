import { describe, expect, it } from "vitest";
import {
  aplicarMudancaNaLista,
  mensagemConfirmacao,
  validarMudancaAdminUI,
} from "./admin-acoes.js";

const eu = { id: "eu", nickname: "dono", tier: "pro", role: "admin" };
const outra = { id: "outra", nickname: "bia", tier: "free", role: "user" };
const outroAdmin = { id: "adm2", nickname: "leo", tier: "pro", role: "admin" };

describe("validarMudancaAdminUI", () => {
  it("aceita promover plano/papel de outra conta", () => {
    expect(validarMudancaAdminUI({ euId: "eu", contas: [eu, outra], alvo: outra, campo: "tier", para: "pro" }))
      .toEqual({ ok: true, de: "free", para: "pro" });
    expect(validarMudancaAdminUI({ euId: "eu", contas: [eu, outra], alvo: outra, campo: "role", para: "admin" }).ok)
      .toBe(true);
  });

  it("recusa auto-rebaixamento", () => {
    const r = validarMudancaAdminUI({ euId: "eu", contas: [eu, outroAdmin], alvo: eu, campo: "role", para: "user" });
    expect(r.ok).toBe(false);
    expect(r.erro).toMatch(/rebaixar a si mesmo/);
  });

  it("recusa rebaixar o último admin, aceita se houver outro", () => {
    expect(validarMudancaAdminUI({ euId: "eu", contas: [outroAdmin], alvo: outroAdmin, campo: "role", para: "dev" }).ok)
      .toBe(false);
    expect(validarMudancaAdminUI({ euId: "eu", contas: [eu, outroAdmin], alvo: outroAdmin, campo: "role", para: "dev" }).ok)
      .toBe(true);
  });

  it("recusa valor inválido e mudança vazia", () => {
    expect(validarMudancaAdminUI({ euId: "eu", contas: [eu, outra], alvo: outra, campo: "tier", para: "gold" }).ok).toBe(false);
    expect(validarMudancaAdminUI({ euId: "eu", contas: [eu, outra], alvo: outra, campo: "role", para: "user" }).ok).toBe(false);
  });
});

describe("mensagemConfirmacao / aplicarMudancaNaLista", () => {
  it("confirmação mostra de → para e avisa sobre virar admin", () => {
    const msg = mensagemConfirmacao({ alvo: outra, campo: "role", de: "user", para: "admin" });
    expect(msg).toContain("bia");
    expect(msg).toContain('"user" para "admin"');
    expect(msg).toMatch(/auditoria/);
  });

  it("aplica só na conta alvo", () => {
    const lista = aplicarMudancaNaLista([eu, outra], { id: "outra", campo: "tier", para: "pro" });
    expect(lista[1].tier).toBe("pro");
    expect(lista[0].tier).toBe("pro");
    expect(outra.tier).toBe("free");
  });
});
