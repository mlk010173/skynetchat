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

test("resumo honesto: vários campos legíveis por ferramenta (ação/pedido/args)", () => {
  // devtool escondia a ação e o pedido; mcp escondia pedido e args
  assert.equal(
    resumoHumanoPedido("devtool", { acao: "base64", extra: "decodificar", texto: "aGVsbG8=", pedido: "decodifica aGVsbG8=" }),
    "devtool base64/decodificar: aGVsbG8= · pedido: decodifica aGVsbG8=",
  );
  assert.equal(
    resumoHumanoPedido("mcp", { ferramenta: "skynet_imagem", pedido: "gera lua", args: { prompt: "lua roxa" } }),
    "MCP skynet_imagem: gera lua · args.prompt: lua roxa",
  );
  assert.equal(
    resumoHumanoPedido("memoria", { acao: "salvar", texto: "prefiro café" }),
    "memória salvar: prefiro café",
  );
  assert.equal(
    resumoHumanoPedido("arquivo", { nome: "notas.txt", pedido: "cria notas.txt com a lista" }),
    "arquivo: notas.txt · pedido: cria notas.txt com a lista",
  );
  assert.equal(resumoHumanoPedido("moeda", { valor: 100, de: "USD", para: "BRL" }), "moeda: 100 USD → BRL");
  // sem alvo no payload, não inventa destino de deploy
  assert.equal(resumoHumanoPedido("deploy", {}), "Publicar/deploy");
  assert.equal(
    resumoHumanoPedido("deploy", { alvo: "vercel", branch: "main" }),
    "deploy em: vercel · branch: main",
  );
});

test("resumo honesto: truncamento mostra cabeça e cauda com indicação, no teto gravado", () => {
  const cmd = `echo ${"a".repeat(300)} && rm -rf /tmp/x`;
  const r = resumoHumanoPedido("terminal", { cmd });
  assert.ok(r.startsWith("comando: echo "), r);
  assert.ok(r.includes("rm -rf /tmp/x"), r); // cauda não some atrás do teto
  assert.match(r, /…\[\+\d+ caracteres\]…/);
  // 240 é o corte do resumo gravado em permissoes.ts: nada some em silêncio
  assert.ok(r.length <= 240, `${r.length}: ${r}`);
  const dev = resumoHumanoPedido("devtool", {
    acao: "hash", extra: "sha256", texto: "b".repeat(500), pedido: "hash disso",
  });
  assert.ok(dev.includes("devtool hash/sha256:"), dev);
  assert.ok(dev.includes("pedido: hash disso"), dev);
  assert.match(dev, /…\[\+\d+ caracteres\]…/);
  assert.ok(dev.length <= 240, `${dev.length}: ${dev}`);
});

test("resumo honesto: segredo e campo interno/desconhecido não vazam (allowlist)", () => {
  const mcp = resumoHumanoPedido("mcp", {
    ferramenta: "skynet_imagem", pedido: "gera lua",
    args: { prompt: "lua", token: "nao-vaza", interno: "nao-vaza" },
    segredoInterno: "nao-vaza",
  });
  assert.ok(!mcp.includes("nao-vaza"), mcp);
  const cmd = resumoHumanoPedido("terminal", {
    cmd: 'curl -H "Authorization: Bearer abcdefghij" https://x.test && echo ok',
  });
  assert.ok(!cmd.includes("abcdefghij"), cmd);
  assert.ok(cmd.includes("[oculto]") && cmd.includes("echo ok"), cmd);
  const jwt = resumoHumanoPedido("devtool", {
    acao: "jwt", texto: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.assinatura123", pedido: "lê esse jwt",
  });
  assert.ok(!jwt.includes("eyJhbGciOiJIUzI1NiJ9"), jwt);
  assert.ok(jwt.includes("[jwt oculto]"), jwt);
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
