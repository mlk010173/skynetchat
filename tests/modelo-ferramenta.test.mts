// JSON/XML de ferramenta escrito pelo modelo no texto (reconciliação
// Activity UI 2026-12-31): o pedido é lido e executado de verdade, e o
// markup nunca vaza para a tela nem vira a resposta persistida.
// Reproduzido em produção: {"acao":"buscar","consulta":...} como
// resposta da pesquisa e {"name":"calcular","arguments":...} no 10/0.
// Rodar: node --test tests/modelo-ferramenta.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";

const mf = await import("../supabase/functions/_shared/modelo-ferramenta.ts");

test("lerJsonAcao: JSON de ação vira chamada real (pesquisa e cálculo)", () => {
  assert.deepEqual(
    mf.lerJsonAcao('{"acao": "buscar", "consulta": "último jogo do Flamengo"}'),
    { nome: "web_pesquisar", args: { consulta: "último jogo do Flamengo" } },
  );
  assert.deepEqual(
    mf.lerJsonAcao('{"name":"calcular","arguments":{"expressao":"10/0"}}'),
    { nome: "calcular", args: { expressao: "10/0" } },
  );
  assert.deepEqual(
    mf.lerJsonAcao('```json\n{"tool":"calcular","args":{"expressao":"2+2"}}\n```'),
    { nome: "calcular", args: { expressao: "2+2" } },
  );
  // sem nome, argumento típico ainda é pedido de ação
  assert.equal(mf.lerJsonAcao('{"consulta":"notícias de hoje"}')?.nome, "web_pesquisar");
  assert.equal(mf.lerJsonAcao('{"expressao":"10/0"}')?.nome, "calcular");
});

test("lerJsonAcao: JSON comum de resposta não é ação", () => {
  assert.equal(mf.lerJsonAcao('{"cidade":"Vitória","temp":30}'), null);
  assert.equal(mf.lerJsonAcao('{"nome":"produto","preco":10}'), null);
  assert.equal(mf.lerJsonAcao("texto normal"), null);
  assert.equal(mf.lerJsonAcao('{"name":"apagar_tudo","arguments":{"alvo":"x"}}'), null);
});

test("lerChamadasDoModelo: JSON e XML coexistem", () => {
  const xml = mf.lerChamadasDoModelo(
    "<tool_call><tool_name>buscar_web</tool_name><arg_key>consulta</arg_key><arg_value>dólar</arg_value></tool_call>",
  );
  assert.deepEqual(xml, [{ nome: "buscar_web", args: { consulta: "dólar" } }]);
  assert.equal(mf.lerChamadasDoModelo('{"acao":"buscar","consulta":"dólar"}')[0].nome, "web_pesquisar");
});

test("limparTextoModelo: JSON de ação some, JSON legítimo fica", () => {
  assert.equal(mf.limparTextoModelo('{"acao":"buscar","consulta":"x"}'), "");
  assert.equal(mf.limparTextoModelo('```json\n{"name":"calcular","arguments":{"expressao":"10/0"}}\n```'), "");
  assert.equal(mf.limparTextoModelo('{"cidade":"Vitória","temp":30}'), '{"cidade":"Vitória","temp":30}');
  assert.equal(
    mf.limparTextoModelo('Vou verificar. {"acao":"buscar","consulta":"x"}').trim(),
    "Vou verificar.",
  );
});

test("emissor limpo: eco JSON (inclusive malformado) nunca streama", () => {
  for (const eco of [
    '{"name":"calcular","arguments":{"expressao":"10/0"}}',
    '{\n  "name": "calcular",\n  "arguments: {\n    "expressao": "10/0"\n  }\n}',
    '{"acao":"buscar","consulta":"último jogo"}',
    '{"expressao":"10/0"}',
    '{"name":"ferramenta_desconhecida","arguments":{"x":1}}',
  ]) {
    const partes: string[] = [];
    const emissor = mf.criarEmissorLimpo((t: string) => partes.push(t));
    for (const pedaco of eco.match(/.{1,7}/gs) ?? []) emissor.push(pedaco);
    assert.equal(partes.join(""), "", eco);
    assert.equal(emissor.texto, "", eco);
    assert.equal(emissor.bruto, eco);
  }
});

test("emissor limpo: texto normal e JSON legítimo passam inteiros", () => {
  const partes: string[] = [];
  const emissor = mf.criarEmissorLimpo((t: string) => partes.push(t));
  emissor.push("Divisão por zero ");
  emissor.push("não é definida.");
  assert.equal(partes.join(""), "Divisão por zero não é definida.");

  const partes2: string[] = [];
  const emissor2 = mf.criarEmissorLimpo((t: string) => partes2.push(t));
  emissor2.push('{"cidade":"Vitória","temp":30}');
  assert.equal(partes2.join(""), '{"cidade":"Vitória","temp":30}');
});
