// Testes da Frente C (memória inteligente, observabilidade, segurança).
// Rodar: node --test tests/memoria-obs.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const memoria = await import("../supabase/functions/_shared/memoria.ts");
const obs = await import("../supabase/functions/_shared/observabilidade.ts");
const seg = await import("../supabase/functions/_shared/seguranca.ts");

const AGORA = Date.parse("2026-12-28T12:00:00Z");
const dia = 86_400_000;

/* ---------------------------------------------------------- Memory Engine */

test("relevância: texto parecido + importância vencem item distante", () => {
  const perto = { conteudo: "Prefiro respostas curtas em português", importancia: 5, atualizado_em: new Date(AGORA).toISOString() };
  const longe = { conteudo: "O servidor de imagens usa fila", importancia: 1, atualizado_em: new Date(AGORA - 90 * dia).toISOString() };
  const a = memoria.pontuarRelevancia(perto, "respostas curtas em português", AGORA);
  const b = memoria.pontuarRelevancia(longe, "respostas curtas em português", AGORA);
  assert.ok(a > b, `${a} > ${b}`);
  assert.ok(a <= 1 && b >= 0);
});

test("relevância: similaridade vetorial entra com peso 0.6 (igual ao SQL)", () => {
  const base = { conteudo: "fato qualquer", importancia: 3, atualizado_em: new Date(AGORA).toISOString() };
  const sem = memoria.pontuarRelevancia(base, "outra coisa", AGORA);
  const com = memoria.pontuarRelevancia({ ...base, similaridade: 1 }, "outra coisa", AGORA);
  assert.ok(Math.abs(com - sem - 0.6) < 1e-6);
});

test("expiração: prazo explícito e retenção por último uso", () => {
  assert.equal(memoria.estaExpirada({ conteudo: "x", expira_em: new Date(AGORA - 1).toISOString() }, AGORA), true);
  assert.equal(memoria.estaExpirada({ conteudo: "x", expira_em: new Date(AGORA + dia).toISOString() }, AGORA), false);
  assert.equal(memoria.estaExpirada({ conteudo: "x" }, AGORA, null), false);
  const velho = { conteudo: "x", ultimo_uso_em: new Date(AGORA - 31 * dia).toISOString() };
  assert.equal(memoria.estaExpirada(velho, AGORA, 30), true);
  assert.equal(memoria.estaExpirada(velho, AGORA, 60), false);
  assert.equal(memoria.calcularExpiraEm(AGORA, null), null);
  assert.equal(memoria.calcularExpiraEm(AGORA, 30), new Date(AGORA + 30 * dia).toISOString());
});

test("recuperação: isolamento por dono, sensível/inativo/expirado fora", () => {
  const itens = [
    { id: "1", user_id: "dono-a", conteudo: "Prefiro tema escuro", importancia: 4 },
    { id: "2", user_id: "dono-b", conteudo: "Prefiro tema escuro do outro", importancia: 5 },
    { id: "3", account_id: "conta-a", conteudo: "Projeto SKYNET usa Supabase", projeto: "SKYNET" },
    { id: "4", user_id: "dono-a", conteudo: "segredo guardado", sensivel: true },
    { id: "5", user_id: "dono-a", conteudo: "item apagado", ativo: false },
    { id: "6", user_id: "dono-a", conteudo: "item vencido", expira_em: new Date(AGORA - dia).toISOString() },
    { id: "7", conteudo: "sem dono registrado" },
  ];
  const r = memoria.filtrarRecuperaveis(itens, {
    donos: ["dono-a", "conta-a"], consulta: "tema escuro Supabase", agora: AGORA, limite: 10,
  });
  assert.deepEqual(r.map((i: any) => i.id).sort(), ["1", "3"]);
  // sem dono identificado nada vaza; memória desligada idem
  assert.deepEqual(memoria.filtrarRecuperaveis(itens, { donos: [], agora: AGORA }), []);
  assert.deepEqual(memoria.filtrarRecuperaveis(itens, { donos: ["dono-a"], ativa: false, agora: AGORA }), []);
  // filtro de projeto
  const p = memoria.filtrarRecuperaveis(itens, { donos: ["conta-a"], projeto: "Outro", agora: AGORA });
  assert.deepEqual(p, []);
});

test("exclusão pelo usuário: plano só inclui item do próprio dono", () => {
  const itens = [
    { id: "1", user_id: "dono-a", conteudo: "meu" },
    { id: "2", user_id: "dono-b", conteudo: "alheio" },
    { id: 3, account_id: "conta-a", conteudo: "meu da conta" },
  ];
  const tudo = memoria.planejarExclusao(itens, ["dono-a", "conta-a"], null);
  assert.deepEqual(tudo.apagar, ["1", 3]);
  assert.equal(tudo.ignorados, 1);
  const parcial = memoria.planejarExclusao(itens, ["dono-a"], ["2"]);
  assert.deepEqual(parcial.apagar, []);
  assert.equal(parcial.ignorados, 1);
});

test("resumo + contexto: montarContexto respeita orçamento e ordem", () => {
  const resumo = memoria.resumirConversa([
    { role: "user", content: "Prefiro respostas curtas. Meu projeto é o SKYNETchat." },
    { role: "assistant", content: "Entendido." },
    { role: "user", content: "Agora corrija o login por código." },
  ]);
  assert.match(resumo, /Abertura:/);
  const ctx = memoria.montarContexto([
    { tipo: "preferencia", conteudo: "respostas curtas", score: 0.9 },
    { tipo: "fato", conteudo: "x".repeat(500), score: 0.1 },
  ], 80);
  assert.match(ctx, /respostas curtas/);
  assert.ok(memoria.estimarTokens(ctx) <= 80);
});

/* --------------------------------------------------------- observabilidade */

test("execução: resolve do corpo/header, ignora inválido, gera quando falta", () => {
  const h = new Headers({ "x-execucao-id": "header-123" });
  assert.deepEqual(obs.resolverExecucaoId(h, { execucaoId: "corpo-456" }), { id: "corpo-456", doCliente: true });
  assert.deepEqual(obs.resolverExecucaoId(h), { id: "header-123", doCliente: true });
  const gerado = obs.resolverExecucaoId(new Headers({ "x-execucao-id": "!!!" }), { execucaoId: "curto" });
  assert.equal(gerado.doCliente, false);
  assert.ok(obs.execucaoIdValido(gerado.id));
  assert.deepEqual(obs.headersCorrelacao("abc-12345"), { "x-execucao-id": "abc-12345" });
  assert.deepEqual(obs.headersCorrelacao("!!"), {});
});

test("log estruturado: sem segredo, sem conteúdo, com correlação", () => {
  const linhas: string[] = [];
  const reg = obs.registrarLog({
    servico: "chat", evento: "fim", execucaoId: "exec-12345",
    modelo: "modelo-x", duracaoMs: 120, tokensEntrada: 10,
    authorization: "Bearer abcdefghijklmnopqrst",
    content: "minha senha é segredo e meu e-mail é a@b.com",
    detalhe: { api_key: "sk-abcdefghijklmnopqrstuv", nota: "fale com a@b.com" },
  } as any, (l: string) => linhas.push(l));
  const texto = linhas[0];
  assert.equal(reg.execucao_id, "exec-12345");
  assert.doesNotMatch(texto, /segredo|a@b\.com|sk-abcdefghij|Bearer abc/);
  assert.match(texto, /content_chars/);
  const parsed = JSON.parse(texto);
  assert.equal(parsed.servico, "chat");
  assert.equal(parsed.tokensEntrada, 10);
});

test("métricas: latência, erro, tokens e tarefas agregados", () => {
  const c = new obs.ColetorMetricas();
  c.registrar({ operacao: "chat", ok: true, duracaoMs: 100, tokensEntrada: 50, tokensSaida: 20 });
  c.registrar({ operacao: "chat", ok: true, duracaoMs: 300, tokensEntrada: 50, tokensSaida: 30, tarefas: 2 });
  c.registrar({ operacao: "chat", ok: false, duracaoMs: 200 });
  const [r] = c.resumo();
  assert.equal(r.total, 3);
  assert.equal(r.erros, 1);
  assert.ok(Math.abs(r.taxaErro - 1 / 3) < 1e-9);
  assert.equal(r.latenciaMediaMs, 200);
  assert.equal(r.latenciaP95Ms, 300);
  assert.equal(r.tokensEntrada, 100);
  assert.equal(r.tarefas, 2);
});

/* ---------------------------------------------------------------- segurança */

test("validação: texto, ação, id e inteiro com teto", () => {
  assert.equal(seg.validarTexto("  oi  ", { min: 2, max: 10 }).ok, true);
  assert.equal(seg.validarTexto("x".repeat(11), { max: 10 }).ok, false);
  assert.equal(seg.validarTexto("", {}).ok, false);
  assert.equal(seg.validarTexto(undefined, { obrigatorio: false }).ok, true);
  assert.equal(seg.validarTexto(123, {}).ok, false);
  assert.equal(seg.validarAcao("LIST", ["list"]).texto, "list");
  assert.equal(seg.validarAcao("drop", ["list"]).ok, false);
  assert.equal(seg.idValido("123"), true);
  assert.equal(seg.idValido("550e8400-e29b-41d4-a716-446655440000"), true);
  assert.equal(seg.idValido("1;drop"), false);
  assert.equal(seg.limitarInteiro("999", 10, 1, 50), 50);
  assert.equal(seg.limitarInteiro("abc", 10, 1, 50), 10);
});

test("rate limit em memória: janela fixa por chave", () => {
  const lim = seg.criarLimitador({ limite: 2, janelaMs: 1000 });
  assert.equal(lim.tentar("a", 0).permitido, true);
  assert.equal(lim.tentar("a", 10).permitido, true);
  const negado = lim.tentar("a", 20);
  assert.equal(negado.permitido, false);
  assert.ok(negado.esperaMs > 0);
  assert.equal(lim.tentar("b", 20).permitido, true); // outra chave não é afetada
  assert.equal(lim.tentar("a", 1001).permitido, true); // janela virou
});

const jwt = (role: string) => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256" })}.${b64({ role, iss: "supabase" })}.assinatura123`;
};

test("detector de segredo: service_role pega, anon (público) não", () => {
  assert.deepEqual(seg.detectarSegredos(`const k = "${jwt("anon")}"`), []);
  const achados = seg.detectarSegredos(`const k = "${jwt("service_role")}"`);
  assert.equal(achados[0]?.tipo, "jwt_service_role");
  assert.equal(seg.detectarSegredos("-----BEGIN RSA PRIVATE KEY-----")[0]?.tipo, "chave_privada_pem");
  assert.equal(seg.detectarSegredos('SUPABASE_SERVICE_ROLE_KEY = "valorcomprido123456"')[0]?.tipo, "atribuicao_segredo");
  // referência a variável de ambiente não é segredo embutido
  assert.deepEqual(seg.detectarSegredos('const k = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")'), []);
});

test("varredura: frontend e bundle publicado sem segredo privado", () => {
  const raiz = new URL("..", import.meta.url).pathname;
  const alvos: string[] = [join(raiz, "frontend/index.html"), join(raiz, "frontend/.env.production")];
  const andar = (dir: string) => {
    for (const nome of readdirSync(dir)) {
      const caminho = join(dir, nome);
      if (statSync(caminho).isDirectory()) andar(caminho);
      else if (/\.(js|jsx|html|json|css)$/.test(nome) && !/\.test\./.test(nome)) alvos.push(caminho);
    }
  };
  andar(join(raiz, "frontend/src"));
  andar(join(raiz, "site"));
  const problemas: string[] = [];
  for (const arquivo of alvos) {
    const achados = seg.detectarSegredos(readFileSync(arquivo, "utf8"));
    // só tipo + arquivo no relatório; o valor nunca aparece
    for (const a of achados) problemas.push(`${arquivo.replace(raiz, "")}: ${a.tipo}`);
  }
  assert.deepEqual(problemas, []);
});

/* ------------------------------------------------------------- schema (SQL) */

test("migration da missão: tabelas novas com RLS e rollback presente", () => {
  const raiz = new URL("..", import.meta.url).pathname;
  const sql = readFileSync(join(raiz, "supabase/migrations/20261228010000_missao_memoria_obs.sql"), "utf8");
  for (const tabela of ["agent_steps", "agent_tool_calls", "knowledge_documents", "knowledge_chunks",
    "model_registry", "user_integrations", "task_queue"]) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${tabela}`), tabela);
    assert.match(sql, new RegExp(`alter table public\\.${tabela} enable row level security`), tabela);
    assert.match(sql, new RegExp(`revoke all on public\\.${tabela} from anon`), tabela);
  }
  // aditiva: nada de drop table/column na migration de subida
  assert.doesNotMatch(sql, /drop table|drop column/i);
  assert.match(sql, /add column if not exists expira_em/);
  assert.match(sql, /add column if not exists account_id/);
  const down = readFileSync(join(raiz, "supabase/rollbacks/20261228010000_missao_memoria_obs_down.sql"), "utf8");
  assert.match(down, /drop table if exists public\.task_queue/);
});
