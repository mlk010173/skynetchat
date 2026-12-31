// Testes puros dos helpers do auth-code (supabase/functions/_shared/auth-code-helpers.ts).
// Sem rede, sem segredo real: a chave abaixo é gerada no próprio teste.
// Rodar: node --test tests/auth-code-helpers.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AVISO_SESSAO_PENDENTE,
  cifrarCodigoV1,
  decifrarCodigoV1,
  gerarSenhaForte,
  inteiroAleatorioSeguro,
  MENSAGEM_ERRO_CADASTRO,
  MENSAGEM_ERRO_SESSAO,
  normalizarEmailRecuperacao,
  recoveryTokenUtilizavel,
  resumoErro,
} from "../supabase/functions/_shared/auth-code-helpers.ts";

// ------------------------------------------------------------------- senha
test("senha gerada: >=32 com maiúscula, minúscula, dígito e símbolo", () => {
  for (let i = 0; i < 200; i++) {
    const senha = gerarSenhaForte();
    assert.equal(senha.length, 40);
    assert.match(senha, /[A-Z]/);
    assert.match(senha, /[a-z]/);
    assert.match(senha, /[0-9]/);
    assert.match(senha, /[^A-Za-z0-9]/);
    assert.doesNotMatch(senha, /[\s'"\\]/);
  }
  assert.equal(gerarSenhaForte(32).length, 32);
  assert.throws(() => gerarSenhaForte(31), RangeError);
  assert.throws(() => gerarSenhaForte(32.5), RangeError);
});

test("senha gerada: amostras não se repetem (CSPRNG)", () => {
  const amostras = new Set(Array.from({ length: 100 }, () => gerarSenhaForte()));
  assert.equal(amostras.size, 100);
});

test("senha gerada: fonte injetada é determinística e validada", () => {
  // LCG simples só para o teste — produção usa crypto.getRandomValues.
  const fonte = (semente: number) => {
    let estado = semente;
    return (limite: number) => {
      estado = (estado * 1103515245 + 12345) % 2147483648;
      return estado % limite;
    };
  };
  assert.equal(gerarSenhaForte(32, fonte(42)), gerarSenhaForte(32, fonte(42)));
  assert.throws(() => gerarSenhaForte(32, () => 999), RangeError);
});

test("inteiroAleatorioSeguro: dentro da faixa", () => {
  for (let i = 0; i < 500; i++) {
    const n = inteiroAleatorioSeguro(10);
    assert.ok(Number.isInteger(n) && n >= 0 && n < 10);
  }
  assert.equal(inteiroAleatorioSeguro(1), 0);
  assert.throws(() => inteiroAleatorioSeguro(0), RangeError);
});

// ------------------------------------------------------------- resumo de erro
test("resumoErro: extrai código/status/nome e nunca a mensagem", () => {
  const resumo = resumoErro({
    code: "weak_password", status: 422, name: "AuthApiError",
    message: "Password is too weak for user alguem@exemplo.com",
  });
  assert.deepEqual(resumo, { codigo: "weak_password", status: 422, nome: "AuthApiError" });
  assert.ok(!JSON.stringify(resumo).includes("exemplo.com"));

  assert.deepEqual(
    resumoErro({ code: "23505", message: "duplicate key ... code_lookup=abc" }),
    { codigo: "23505", status: null, nome: null },
  );
  // Valores com espaço/@/longos são descartados (podem conter dado pessoal).
  assert.deepEqual(
    resumoErro({ code: "erro com espaco", name: "alguem@exemplo.com", status: "500" }),
    { codigo: null, status: null, nome: null },
  );
  assert.deepEqual(resumoErro(null), { codigo: null, status: null, nome: null });
  assert.deepEqual(resumoErro(new Error("boom com segredo")), {
    codigo: null, status: null, nome: "Error",
  });
});

test("mensagens ao cliente: pt-BR, sem código interno cru", () => {
  for (const msg of [MENSAGEM_ERRO_CADASTRO, MENSAGEM_ERRO_SESSAO, AVISO_SESSAO_PENDENTE]) {
    assert.doesNotMatch(msg, /user_create|code_store|session_link|session_verify/);
    assert.ok(msg.length > 20);
  }
});

// ------------------------------------------------------------------- e-mail
test("normalizarEmailRecuperacao: trim + minúsculas, inválido vira null", () => {
  assert.equal(normalizarEmailRecuperacao("  Pessoa@Exemplo.COM "), "pessoa@exemplo.com");
  assert.equal(normalizarEmailRecuperacao("sem-arroba"), null);
  assert.equal(normalizarEmailRecuperacao("a@b"), null);
  assert.equal(normalizarEmailRecuperacao(""), null);
  assert.equal(normalizarEmailRecuperacao(null), null);
  assert.equal(normalizarEmailRecuperacao(42), null);
});

// ------------------------------------------------------------ cifra v1 (accounts)
test("cifrarCodigoV1: formato v1:iv:ct e ida/volta com AES-256-GCM", async () => {
  const chave = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  const pacote = await cifrarCodigoV1("123456789012", chave);
  assert.match(pacote, /^v1:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(await decifrarCodigoV1(pacote, chave), "123456789012");
  // IV aleatório: cifrar de novo gera pacote diferente.
  assert.notEqual(await cifrarCodigoV1("123456789012", chave), pacote);
});

test("cifrarCodigoV1: chave fora de 32 bytes e pacote adulterado falham", async () => {
  const chaveCurta = Buffer.from(new Uint8Array(16)).toString("base64");
  await assert.rejects(() => cifrarCodigoV1("123456789012", chaveCurta));

  const chave = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  const pacote = await cifrarCodigoV1("123456789012", chave);
  const [v, iv, ct] = pacote.split(":");
  const ctAdulterado = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
  await assert.rejects(() => decifrarCodigoV1(`${v}:${iv}:${ctAdulterado}`, chave));
  await assert.rejects(() => decifrarCodigoV1("sem-formato", chave));
});

// ------------------------------------------------------- token de recuperação
test("recoveryTokenUtilizavel: válido, expirado, consumido, ausente", () => {
  const agora = Date.parse("2026-12-31T00:00:00Z");
  assert.equal(
    recoveryTokenUtilizavel({ expires_at: "2026-12-31T01:00:00Z", consumed_at: null }, agora),
    true,
  );
  assert.equal(
    recoveryTokenUtilizavel({ expires_at: "2026-12-30T23:00:00Z", consumed_at: null }, agora),
    false,
  );
  assert.equal(
    recoveryTokenUtilizavel(
      { expires_at: "2026-12-31T01:00:00Z", consumed_at: "2026-12-31T00:30:00Z" }, agora,
    ),
    false,
  );
  assert.equal(recoveryTokenUtilizavel(null, agora), false);
  assert.equal(recoveryTokenUtilizavel({ expires_at: "não-é-data" }, agora), false);
});
