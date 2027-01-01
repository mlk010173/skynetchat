// Bug do cartão de autorização (print 2027-01-01): "Gerar imagem
// {"prompt":"Lua roxa"}" no cartão e "Sem conexão com o servidor" ao
// tocar Autorizar, com o servidor no ar.
// Causa: api() mandava x-execucao-id e o CORS de permissoes/imagem não
// liberava o header — o preflight do navegador barrava o POST inteiro.
// Resumo: fallback do chat era JSON.stringify(payload).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resumoHumanoPedido } from "../supabase/functions/_shared/politica.ts";

const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("resumo humano: imagem mostra o prompt, nunca JSON", () => {
  assert.equal(resumoHumanoPedido("imagem", { prompt: "Lua roxa" }), "imagem: Lua roxa");
  assert.equal(resumoHumanoPedido("terminal", { cmd: "ls -la" }), "comando: ls -la");
  assert.equal(resumoHumanoPedido("web_pesquisar", { consulta: "lua" }), "pesquisa: lua");
  // payload sem campo legível: só o rótulo, sem vazar estrutura
  const r = resumoHumanoPedido("imagem", { segredoInterno: "x", n: 3 });
  assert.equal(r, "Gerar imagem");
  assert.ok(!r.includes("{"), r);
  assert.equal(resumoHumanoPedido("imagem", null), "Gerar imagem");
  assert.equal(resumoHumanoPedido("ferramenta_x", { prompt: "oi" }), "ferramenta_x: oi");
});

test("chat não monta resumo com JSON.stringify do payload", () => {
  const chat = ler("supabase/functions/chat/index.ts");
  assert.ok(chat.includes("resumoHumanoPedido(t.name, t.payload)"));
  assert.ok(!chat.includes("JSON.stringify(p).slice(0, 120)"));
});

test("CORS de permissoes e imagem libera x-execucao-id (preflight do api())", () => {
  for (const fn of ["permissoes", "imagem"]) {
    const s = ler(`supabase/functions/${fn}/index.ts`);
    const linha = s.split("\n").find((l) => /allow-headers/i.test(l)) ?? "";
    assert.ok(linha.includes("x-execucao-id"), `${fn}: ${linha}`);
    assert.ok(linha.includes("x-session"), `${fn}: ${linha}`);
  }
});

test("frontend só manda x-execucao-id onde o CORS deployado libera", () => {
  const conexao = ler("frontend/src/conexao.js");
  assert.ok(conexao.includes('new Set(["chat", "conversations", "memorias"])'));
  const lib = ler("frontend/src/lib.js");
  assert.ok(lib.includes("funcaoAceitaExecucaoId(path)"));
  // ponte agent também não libera: runTool não pode mandar o header
  const runTool = lib.slice(lib.indexOf("export async function runTool"));
  assert.ok(!runTool.slice(0, 600).includes('"x-execucao-id":'), "runTool sem header barrado");
});
