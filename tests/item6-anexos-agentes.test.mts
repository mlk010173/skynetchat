// Item 6 da reconstrução: anexos multimodais, ferramenta forçada pelo
// composer, agente selecionado e organização de conversas (núcleos puros).
// Rodar: node --test tests/item6-anexos-agentes.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  anexosParaHistorico, conteudoMultimodal, normalizarAnexos, temImagem, tituloComAnexos,
} from "../supabase/functions/_shared/anexos.ts";
import {
  FERRAMENTAS_FORCAVEIS, ferramentaForcada, mesclarFerramentas,
} from "../supabase/functions/_shared/ferramenta-forcada.ts";
import {
  AGENTES_ESPECIALISTAS, normalizarAgente, planejar,
} from "../supabase/functions/_shared/agent-core/orquestrador.ts";
import {
  conversaParaTela, ehErroColunaAusente, ordenarConversas, validarPatchConversa,
} from "../supabase/functions/_shared/conversas-organizacao.ts";

const IMG = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

test("anexos: imagem válida vira multimodal; texto entra delimitado; PDF é metadado honesto", () => {
  const { anexos, recusados } = normalizarAnexos([
    { nome: "print.png", tipo: "image/png", tamanho: 10, dados: IMG },
    { nome: "notas.md", tipo: "text/markdown", tamanho: 5, texto: "olá mundo" },
    { nome: "contrato.pdf", tipo: "application/pdf", tamanho: 999 },
  ]);
  assert.equal(recusados.length, 0);
  assert.equal(temImagem(anexos), true);

  const conteudo = conteudoMultimodal("o que é isso?", anexos) as any[];
  assert.equal(conteudo[0].type, "text");
  assert.match(conteudo[0].text, /o que é isso\?/);
  assert.match(conteudo[0].text, /arquivo anexado: notas\.md/);
  assert.match(conteudo[0].text, /anexo não lido: contrato\.pdf/);
  assert.match(conteudo[0].text, /não invente/);
  assert.deepEqual(conteudo[1], { type: "image_url", image_url: { url: IMG } });

  // sem imagem, conteúdo continua string (compatível com o resto)
  const soTexto = normalizarAnexos([{ nome: "a.txt", tipo: "text/plain", texto: "abc" }]).anexos;
  assert.equal(typeof conteudoMultimodal("oi", soTexto), "string");

  // histórico guarda a imagem redimensionada, não duplica o texto
  const hist = anexosParaHistorico(anexos);
  assert.equal(hist[0].url, IMG);
  assert.ok(!("texto" in hist[1]));
  assert.equal(tituloComAnexos("", anexos), "Anexo: print.png");
});

test("anexos: inválidos são recusados com motivo, sem derrubar os válidos", () => {
  const { anexos, recusados } = normalizarAnexos([
    { nome: "x.png", tipo: "image/png", dados: "https://evil.example/x.png" },
    { nome: "y.svg", tipo: "image/svg+xml", dados: "data:image/svg+xml;base64,PHN2Zz4=" },
    { nome: "ok.txt", tipo: "text/plain", texto: "vale" },
    ...Array.from({ length: 9 }, (_, i) => ({ nome: `f${i}.txt`, tipo: "text/plain", texto: "t" })),
  ]);
  assert.ok(anexos.some((a) => a.nome === "ok.txt"));
  assert.ok(recusados.some((r) => r.nome === "x.png"));
  assert.ok(recusados.length >= 2);
  assert.ok(anexos.length <= 8);
  // texto gigante trunca e declara
  const grande = normalizarAnexos([{ nome: "g.txt", tipo: "text/plain", texto: "x".repeat(50000) }]).anexos[0];
  assert.equal(grande.texto!.length, 20000);
  assert.equal(grande.truncado, true);
  assert.deepEqual(normalizarAnexos("lixo"), { anexos: [], recusados: [] });
});

test("ferramenta forçada: allowlist fechada, args validados, sem SSRF", () => {
  assert.deepEqual(
    ferramentaForcada({ nome: "web_pesquisar", args: { consulta: "dólar hoje" } }, ""),
    { name: "web_pesquisar", payload: { consulta: "dólar hoje" } },
  );
  assert.equal(ferramentaForcada({ nome: "imagem", args: { prompt: "um lobo neon" } }, "")?.name, "imagem");
  // fora da allowlist nunca executa pelo atalho
  for (const nome of ["terminal", "sandbox", "mcp", "infra", "deploy", "memoria"]) {
    assert.equal(ferramentaForcada({ nome, args: { cmd: "ls" } }, "ls"), null, nome);
    assert.ok(!FERRAMENTAS_FORCAVEIS.includes(nome));
  }
  // abrir: https ok, http/localhost recusados
  assert.equal(ferramentaForcada({ nome: "abrir", args: { url: "example.com" } }, "")?.payload.url, "https://example.com/");
  assert.equal(ferramentaForcada({ nome: "abrir", args: { url: "http://example.com" } }, ""), null);
  assert.equal(ferramentaForcada({ nome: "abrir", args: { url: "https://localhost:5432" } }, ""), null);
  assert.equal(ferramentaForcada({ nome: "abrir", args: { url: "https://169.254.169.254/latest" } }, ""), null);
  assert.equal(ferramentaForcada(null, "oi"), null);
  assert.equal(ferramentaForcada({ nome: "web_pesquisar", args: {} }, ""), null);
});

test("mesclarFerramentas: forçada na frente, sem duplicar, com teto", () => {
  const detectadas = [{ name: "clima" }, { name: "web_pesquisar" }, { name: "hora" }];
  const fila = mesclarFerramentas({ name: "web_pesquisar", payload: { consulta: "x" } }, detectadas);
  assert.deepEqual(fila.map((f) => f.name), ["web_pesquisar", "clima"]);
  assert.deepEqual(mesclarFerramentas(null, detectadas).map((f) => f.name), ["clima", "web_pesquisar"]);
});

test("agente selecionado vence a classificação e muda especialidade/ferramenta", () => {
  assert.equal(normalizarAgente("auto"), null);
  assert.equal(normalizarAgente("inventado"), null);
  assert.equal(normalizarAgente("Programador"), "programador");

  const plano = planejar("oi, tudo bem?", { agente: "pesquisador" });
  assert.equal(plano.classificacao.agente, "pesquisador");
  assert.equal(plano.classificacao.especialidade, "pesquisa");
  assert.equal(plano.classificacao.confianca, 1);
  assert.ok(plano.classificacao.ferramentasSugeridas.includes("web_pesquisar"));
  assert.match(AGENTES_ESPECIALISTAS.pesquisador.instrucao, /PESQUISADOR/);

  const codigo = planejar("pesquisa as notícias de hoje", { agente: "programador" });
  assert.equal(codigo.classificacao.agente, "programador");
  assert.equal(codigo.classificacao.especialidade, "codigo");

  // imagem anexada: especialidade visão (roteador exige modelo VL)
  const visao = planejar("o que é isso?", { comImagem: true });
  assert.equal(visao.classificacao.especialidade, "visao");

  // sem seleção: comportamento de sempre
  assert.equal(planejar("corrige esse bug na função").classificacao.agente, "programador");
});

test("organização de conversas: patch válido, tipos recusados, ordenação", () => {
  const agora = "2026-12-31T20:00:00.000Z";
  assert.deepEqual(
    validarPatchConversa({ fixada: true }, agora),
    { ok: true, patch: { pinned_at: agora }, organizacao: true },
  );
  assert.deepEqual(
    validarPatchConversa({ arquivada: false, pasta: "  Trabalho  " }, agora),
    { ok: true, patch: { archived_at: null, folder: "Trabalho" }, organizacao: true },
  );
  assert.deepEqual(
    validarPatchConversa({ title: " Novo nome " }, agora),
    { ok: true, patch: { title: "Novo nome" }, organizacao: false },
  );
  assert.equal(validarPatchConversa({ pasta: null }, agora).ok, true);
  assert.equal(validarPatchConversa({}, agora).ok, false);
  assert.equal(validarPatchConversa({ fixada: "sim" }, agora).ok, false);
  assert.equal(validarPatchConversa({ title: "  " }, agora).ok, false);
  assert.equal(validarPatchConversa(null, agora).ok, false);

  assert.equal(ehErroColunaAusente({ code: "42703", message: "column conversations.pinned_at does not exist" }), true);
  assert.equal(ehErroColunaAusente({ code: "23505", message: "duplicate" }), false);

  const ordenadas = ordenarConversas([
    { id: "a", updated_at: "2026-12-31T10:00:00Z", pinned_at: null },
    { id: "b", updated_at: "2026-12-30T10:00:00Z", pinned_at: "2026-12-31T09:00:00Z" },
    { id: "c", updated_at: "2026-12-31T12:00:00Z", pinned_at: null },
  ]);
  assert.deepEqual(ordenadas.map((c) => c.id), ["b", "c", "a"]);

  assert.deepEqual(
    conversaParaTela({ id: "x", title: "Oi", updated_at: "t", pinned_at: agora, archived_at: null, folder: "P" }),
    { id: "x", title: "Oi", updated_at: "t", fixada: true, arquivada: false, pasta: "P" },
  );
});
