// Regressão do cadastro por código secreto (auth-code signup):
// a senha interna era randomUUID()+randomUUID() (hex minúsculo, sem maiúscula)
// e a política do Supabase Auth (minúscula+maiúscula+dígito) recusava a
// criação do usuário com 422 — o cliente só via o erro opaco "user_create".
import { test } from "node:test";
import assert from "node:assert/strict";
const { senhaInterna } = await import("../supabase/functions/_shared/senha-interna.ts");

// Política configurada no projeto: password_min_length=8,
// password_required_characters = minúsculas:maiúsculas:dígitos.
function atendePolitica(senha: string): boolean {
  return senha.length >= 8 && /[a-z]/.test(senha) && /[A-Z]/.test(senha) && /[0-9]/.test(senha);
}

test("senhaInterna sempre atende à política de senha do Auth", () => {
  for (let i = 0; i < 1000; i++) {
    const senha = senhaInterna();
    assert.ok(atendePolitica(senha), `senha fora da política: ${senha}`);
    assert.ok(senha.length >= 40, "senha interna curta demais");
  }
});

test("senhaInterna é aleatória (sem repetição em 1000 amostras)", () => {
  const vistas = new Set(Array.from({ length: 1000 }, () => senhaInterna()));
  assert.equal(vistas.size, 1000);
});

test("UUID puro (formato antigo) não atenderia à política", () => {
  // Documenta a causa raiz: hex minúsculo nunca tem maiúscula.
  for (let i = 0; i < 100; i++) {
    assert.equal(atendePolitica(crypto.randomUUID() + crypto.randomUUID()), false);
  }
});
