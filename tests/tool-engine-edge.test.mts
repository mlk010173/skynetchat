// Contrato edge do Tool Engine (_shared/tool-engine.ts) — espelho do registry.
import { test } from "node:test";
import assert from "node:assert/strict";
const E = await import("../supabase/functions/_shared/tool-engine.ts");

test("contratos cobrem as 11 ferramentas + computer, com permissão/timeout", () => {
  assert.equal(Object.keys(E.CONTRATOS).length, 12);
  assert.equal(E.contratoDa("terminal").permissao, "ADMIN");
  assert.equal(E.contratoDa("terminal").sensivel, true);
  assert.equal(E.contratoDa("web_pesquisar").conteudoExterno, true);
  assert.equal(E.contratoDa("imagem").timeoutMs, 55000);
  assert.equal(E.contratoDa("nada"), null);
});

test("validarPayload: obrigatório, apelido, tamanho e tipo", () => {
  assert.deepEqual(E.validarPayload("abrir", { url: "https://exemplo.com" }), []);
  assert.match(E.validarPayload("abrir", {}).join(), /url vazia/);
  assert.deepEqual(E.validarPayload("web_pesquisar", { q: "notícias" }), []);
  assert.match(E.validarPayload("web_pesquisar", {}).join(), /consulta vazia/);
  assert.match(E.validarPayload("calcular", { expressao: "x".repeat(201) }).join(), /longa demais/);
  assert.match(E.validarPayload("moeda", { valor: "dez" }).join(), /esperado número/);
  assert.match(E.validarPayload("desconhecida", {}).join(), /desconhecida/);
});
