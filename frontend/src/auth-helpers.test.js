import { describe, expect, it } from "vitest";
import { destinoSeguro, forcaDaSenha, traduzirErro } from "./auth-helpers.js";

describe("traduzirErro", () => {
  it("traduz credenciais inválidas", () => {
    expect(traduzirErro({ message: "Invalid login credentials" })).toBe("E-mail ou senha incorretos.");
  });
  it("avisa sobre e-mail não confirmado", () => {
    expect(traduzirErro({ message: "Email not confirmed" })).toContain("Confirme seu e-mail");
  });
  it("explica senha vazada", () => {
    expect(traduzirErro({ message: "Password is known to be pwned" })).toContain("vazamentos");
  });
  it("usa a mensagem crua quando não conhece o erro", () => {
    expect(traduzirErro({ message: "erro estranho" })).toBe("erro estranho");
  });
  it("não quebra sem erro", () => {
    expect(traduzirErro(null)).toBe("Não foi possível concluir. Tente de novo.");
  });
});

describe("forcaDaSenha", () => {
  it("recusa senha curta", () => {
    expect(forcaDaSenha("Ab1!").minimo).toBe(false);
  });
  it("conta os níveis", () => {
    expect(forcaDaSenha("SenhaForte#2026").pontos).toBe(4);
    expect(forcaDaSenha("senhafraca").pontos).toBe(1);
  });
  it("aceita 8 caracteres", () => {
    expect(forcaDaSenha("12345678").minimo).toBe(true);
  });
});

describe("destinoSeguro", () => {
  it("mantém caminho interno", () => {
    expect(destinoSeguro("/dashboard")).toBe("/dashboard");
  });
  it("bloqueia domínio externo", () => {
    expect(destinoSeguro("//evil.com")).toBe("/");
    expect(destinoSeguro("https://evil.com")).toBe("/");
  });
  it("usa o padrão quando vazio", () => {
    expect(destinoSeguro(undefined)).toBe("/");
  });
});

import { correlationIdDe, mensagemErroAuth, mensagemErroRede, normalizarRespostaAuth } from "./auth-helpers.js";

describe("mensagemErroAuth (sem código cru)", () => {
  it("mapeia user_create e mostra correlation_id", () => {
    const m = mensagemErroAuth({ error: "user_create", correlation_id: "abc-123" });
    expect(m).not.toContain("user_create");
    expect(m).toContain("código de suporte: abc-123");
  });
  it("mapeia code_store/code_collision/unauthorized", () => {
    expect(mensagemErroAuth({ error: "code_store" })).not.toContain("code_store");
    expect(mensagemErroAuth({ error: "code_collision" })).toContain("Tente novamente");
    expect(mensagemErroAuth({ error: "unauthorized" })).toContain("sessão expirou");
  });
  it("código cru desconhecido vira fallback, nunca o cru", () => {
    expect(mensagemErroAuth({ error: "algo_muito_interno" })).not.toContain("algo_muito_interno");
  });
  it("preserva frase humana do backend", () => {
    expect(mensagemErroAuth({ error: "Verifique seu e-mail de recuperação." })).toContain("Verifique seu e-mail");
  });
  it("limite de tentativas e turnstile têm mensagem própria", () => {
    expect(mensagemErroAuth({ error: "muitas tentativas por hora" })).toContain("Muitas tentativas");
    expect(mensagemErroAuth({ error: "Verificação de segurança falhou." })).toContain("Verificação de segurança");
  });
});

describe("normalizarRespostaAuth (contrato codeAuth/contaAuth)", () => {
  it("sucesso passa com ok:true e campos intactos", () => {
    expect(normalizarRespostaAuth({ ok: true, code: "123" })).toEqual({ ok: true, code: "123" });
  });
  it("erro sem ok vira ok:false amigável com codigoErro", () => {
    const r = normalizarRespostaAuth({ error: "user_create" }, { status: 500 });
    expect(r.ok).toBe(false);
    expect(r.error).not.toContain("user_create");
    expect(r.codigoErro).toBe("user_create");
    expect(r.status).toBe(500);
  });
  it("resposta inválida (null/texto) vira ok:false", () => {
    expect(normalizarRespostaAuth(null).ok).toBe(false);
    expect(normalizarRespostaAuth("oops").ok).toBe(false);
  });
  it("correlationId aceita nomes alternativos e limpa lixo", () => {
    expect(correlationIdDe({ correlationId: "x1" })).toBe("x1");
    expect(correlationIdDe({ request_id: "a b<script>" })).toBe("abscript");
    expect(correlationIdDe({})).toBeNull();
  });
});

describe("mensagemErroRede", () => {
  it("timeout, abort e queda têm mensagens distintas em pt-BR", () => {
    expect(mensagemErroRede(Object.assign(new Error("t"), { name: "TimeoutError" }))).toContain("demorou demais");
    expect(mensagemErroRede(Object.assign(new Error("a"), { name: "AbortError" }))).toContain("cancelada");
    expect(mensagemErroRede(new TypeError("Failed to fetch"))).toContain("Sem conexão");
  });
});
