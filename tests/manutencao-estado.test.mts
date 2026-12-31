// Estado de manutenção: núcleo puro (validação + resposta pública
// fail-open) e contrato estático (migration RLS/RPC, portão admin da
// função, config). O banco real só é exercitado após aplicar a
// migration na fila — aqui nada simula sucesso de produção.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const m = await import("../supabase/functions/_shared/manutencao.ts");
const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const AGORA = Date.parse("2026-12-31T21:40:00.000Z");

test("validarPedido: modos válidos fora do normal exigem mensagem", () => {
  for (const modo of ["manutencao", "somente_leitura", "degradado"]) {
    const r = m.validarPedido({ modo, mensagem: "  Mexendo no código  " }, AGORA);
    assert.equal(r.ok, true, modo);
    if (r.ok) {
      assert.equal(r.valor.mensagem, "Mexendo no código");
      assert.equal(r.valor.previsaoRetorno, null); // sem previsão, nunca ETA inventado
      assert.deepEqual(r.valor.componentes, []);
    }
    assert.equal(m.validarPedido({ modo }, AGORA).ok, false, `${modo} sem mensagem`);
    assert.equal(m.validarPedido({ modo, mensagem: "   " }, AGORA).ok, false);
  }
});

test("validarPedido: modo inválido, corpo inválido e mensagem longa recusam", () => {
  assert.equal(m.validarPedido({ modo: "fechado", mensagem: "x" }, AGORA).ok, false);
  assert.equal(m.validarPedido(null, AGORA).ok, false);
  assert.equal(m.validarPedido("manutencao", AGORA).ok, false);
  assert.equal(m.validarPedido([], AGORA).ok, false);
  assert.equal(
    m.validarPedido({ modo: "manutencao", mensagem: "x".repeat(501) }, AGORA).ok,
    false,
  );
});

test("validarPedido: voltar ao normal limpa mensagem/previsão/componentes", () => {
  const r = m.validarPedido(
    { modo: "normal", mensagem: "acabou", previsao_retorno: "2027-01-01T00:00:00Z", componentes: ["chat"] },
    AGORA,
  );
  assert.deepEqual(r, {
    ok: true,
    valor: { modo: "normal", mensagem: null, previsaoRetorno: null, expiraEm: null, componentes: [] },
  });
});

test("validarPedido: previsão só futura e ISO; null = sem previsão", () => {
  const ok = m.validarPedido(
    { modo: "degradado", mensagem: "lento", previsao_retorno: "2026-12-31T23:00:00-03:00" },
    AGORA,
  );
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.valor.previsaoRetorno, "2027-01-01T02:00:00.000Z");
  assert.equal(
    m.validarPedido({ modo: "degradado", mensagem: "lento", previsao_retorno: "2026-12-31T20:00:00Z" }, AGORA).ok,
    false,
    "previsão no passado",
  );
  assert.equal(
    m.validarPedido({ modo: "degradado", mensagem: "lento", previsao_retorno: "daqui a pouco" }, AGORA).ok,
    false,
  );
  assert.equal(
    m.validarPedido({ modo: "degradado", mensagem: "lento", previsao_retorno: 123 }, AGORA).ok,
    false,
  );
});

test("normalizarComponentes: slug, dedupe, teto e lixo recusado", () => {
  assert.deepEqual(m.normalizarComponentes(["Chat", " modelos ", "chat"]), ["chat", "modelos"]);
  assert.deepEqual(m.normalizarComponentes(undefined), []);
  assert.equal(m.normalizarComponentes("chat"), null);
  assert.equal(m.normalizarComponentes(["chat; drop"]), null);
  assert.equal(m.normalizarComponentes([42]), null);
  assert.equal(m.normalizarComponentes(Array.from({ length: 13 }, (_, i) => `c${i}`)), null);
});

test("montarRespostaPublica: linha real de manutenção vira contrato", () => {
  const r = m.montarRespostaPublica(
    {
      modo: "manutencao",
      mensagem: "Mexendo no código",
      inicio: "2026-12-31T21:30:00.000Z",
      previsao_retorno: null,
      componentes: ["chat", "modelos"],
      versao: 7,
      atualizado_em: "2026-12-31T21:30:00.000Z",
    },
    new Date(AGORA),
  );
  assert.equal(r.medido, true);
  assert.equal(r.modo, "manutencao");
  assert.equal(r.bloquear_uso, true);
  assert.equal(r.somente_leitura, false);
  assert.equal(r.previsao_retorno, null);
  assert.deepEqual(r.componentes, ["chat", "modelos"]);
  assert.equal(r.versao, 7);
  assert.equal(r.fonte, "supabase:manutencao_estado");
});

test("montarRespostaPublica: normal não carrega resíduo; flags por modo", () => {
  const normal = m.montarRespostaPublica(
    { modo: "normal", mensagem: "velha", inicio: "x", previsao_retorno: "y", componentes: ["chat"] },
    new Date(AGORA),
  );
  assert.equal(normal.bloquear_uso, false);
  assert.equal(normal.mensagem, null);
  assert.equal(normal.inicio, null);
  assert.deepEqual(normal.componentes, []);

  const leitura = m.montarRespostaPublica({ modo: "somente_leitura", mensagem: "só leitura" }, new Date(AGORA));
  assert.equal(leitura.somente_leitura, true);
  assert.equal(leitura.bloquear_uso, false);
  const degradado = m.montarRespostaPublica({ modo: "degradado", mensagem: "lento" }, new Date(AGORA));
  assert.equal(degradado.degradado, true);
  assert.equal(degradado.bloquear_uso, false);
});

test("fail-open: sem linha/modo desconhecido = não medido, nunca normal fingido", () => {
  for (const linha of [null, undefined, {}, { modo: "fechado" }, { modo: 42 }]) {
    const r = m.montarRespostaPublica(linha as never, new Date(AGORA));
    assert.equal(r.ok, true);
    assert.equal(r.medido, false);
    assert.equal(r.modo, null);
    assert.equal(r.rotulo, "não medido/indisponível");
    assert.equal(r.bloquear_uso, false); // não trava o site
    assert.equal(r.fonte, "indisponivel");
    assert.equal(r.erro_codigo, "status_indisponivel");
  }
});

test("contrato estático: migration tem RLS leitura pública, escrita só RPC service_role, auditoria", () => {
  const sql = ler("supabase/migrations/20270102010000_manutencao_estado.sql");
  assert.match(sql, /create table if not exists public\.manutencao_estado/);
  assert.match(sql, /check \(id = 1\)/);
  assert.match(sql, /'normal', 'manutencao', 'somente_leitura', 'degradado'/);
  assert.match(sql, /alter table public\.manutencao_estado enable row level security/);
  assert.match(sql, /for select\s+to anon, authenticated/);
  assert.match(sql, /revoke all on table public\.manutencao_estado from public, anon, authenticated/);
  assert.match(sql, /grant select on table public\.manutencao_estado to anon, authenticated/);
  assert.doesNotMatch(sql, /for (insert|update|delete)\s+to (anon|authenticated)/);
  assert.match(sql, /create table if not exists public\.manutencao_historico/);
  assert.match(sql, /alter table public\.manutencao_historico enable row level security/);
  assert.match(sql, /revoke all on table public\.manutencao_historico from public, anon, authenticated/);
  assert.match(sql, /create or replace function public\.manutencao_definir/);
  assert.match(sql, /insert into public\.manutencao_historico/);
  assert.match(sql, /grant execute on function public\.manutencao_definir\(text, text, timestamptz, timestamptz, jsonb, uuid, text\)\s+to service_role/);
  const rollback = ler("supabase/rollbacks/20270102010000_manutencao_estado_down.sql");
  assert.match(rollback, /drop table if exists public\.manutencao_estado/);
});

test("contrato estático: função é pública na leitura, admin na escrita/histórico, fail-open no GET", () => {
  const fn = ler("supabase/functions/manutencao/index.ts");
  assert.match(fn, /resolverIdentidade/);
  assert.match(fn, /ehAdmin\(ident\)/);
  assert.match(fn, /somente admin.*403|403/);
  assert.match(fn, /rpc\("manutencao_definir"/);
  assert.match(fn, /respostaIndisponivel\(\)/);
  assert.match(fn, /migration_pendente/);
  assert.match(fn, /historico/);
  const config = ler("supabase/config.toml");
  assert.match(config, /\[functions\.manutencao\]\s+verify_jwt = false/);
  const doc = ler("docs/manutencao-estado.md");
  assert.match(doc, /previsao_retorno/);
  assert.match(doc, /não medido\/indisponível/);
});

test("bypass_permitido: só calculado no servidor p/ admin, fora do normal", () => {
  const linha = { modo: "manutencao", mensagem: "x", componentes: [] };
  assert.equal(m.montarRespostaPublica(linha, new Date(AGORA)).bypass_permitido, false);
  assert.equal(
    m.montarRespostaPublica(linha, new Date(AGORA), { bypassPermitido: true }).bypass_permitido, true);
  assert.equal(
    m.montarRespostaPublica({ modo: "normal" }, new Date(AGORA), { bypassPermitido: true }).bypass_permitido,
    false);
  assert.equal(m.respostaIndisponivel(new Date(AGORA)).bypass_permitido, false);
});

test("anti-XSS: mensagem vira texto puro na validação e na resposta", () => {
  const r = m.validarPedido(
    { modo: "manutencao", mensagem: '<script>alert(1)</script> Voltamos <b>já</b>' }, AGORA);
  assert.equal(r.ok, true);
  if (r.ok) assert.doesNotMatch(r.valor.mensagem!, /[<>]|script>/);
  const pub = m.montarRespostaPublica(
    { modo: "manutencao", mensagem: '<img src=x onerror=alert(1)> oi' }, new Date(AGORA));
  assert.doesNotMatch(String(pub.mensagem), /[<>]/);
  assert.equal(m.sanitizarMensagem("<b></b>"), null);
});

test("prazo/auto-desligar: expira_em e prazo_minutos validados, vencido = normal", () => {
  const r = m.validarPedido({ modo: "manutencao", mensagem: "x", prazo_minutos: 60 }, AGORA);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.valor.expiraEm, new Date(AGORA + 3600_000).toISOString());
  assert.equal(m.validarPedido({ modo: "manutencao", mensagem: "x", prazo_minutos: 0 }, AGORA).ok, false);
  assert.equal(m.validarPedido({ modo: "manutencao", mensagem: "x", prazo_minutos: 99999 }, AGORA).ok, false);
  assert.equal(m.validarPedido(
    { modo: "manutencao", mensagem: "x", expira_em: "2026-12-31T20:00:00Z" }, AGORA).ok, false);
  const vencida = { modo: "manutencao", mensagem: "x", expira_em: "2026-12-31T21:00:00.000Z" };
  const pub = m.montarRespostaPublica(vencida, new Date(AGORA));
  assert.equal(pub.modo, "normal");
  assert.equal(pub.auto_desligado, true);
  assert.equal(pub.mensagem, null);
});

test("decidirBloqueio: imposição escrita, admin break-glass, leitura drena, fail-open", () => {
  const man = { modo: "manutencao", mensagem: "mexendo", previsao_retorno: null };
  const d = m.decidirBloqueio({ linha: man, escrita: true, agoraMs: AGORA });
  assert.equal(d.bloquear, true);
  if (d.bloquear) { assert.equal(d.retryAfter, 60); assert.equal(d.mensagem, "mexendo"); }
  assert.equal(m.decidirBloqueio({ linha: man, escrita: true, admin: true, agoraMs: AGORA }).bloquear, false);
  assert.equal(m.decidirBloqueio({ linha: man, escrita: false, agoraMs: AGORA }).bloquear, false);
  assert.equal(m.decidirBloqueio({ linha: man, escrita: true, admin: true, sistema: true, agoraMs: AGORA }).bloquear, true);
  assert.equal(m.decidirBloqueio({ linha: { modo: "somente_leitura", mensagem: "x" }, escrita: true, agoraMs: AGORA }).bloquear, true);
  assert.equal(m.decidirBloqueio({ linha: { modo: "degradado", mensagem: "x" }, escrita: true, agoraMs: AGORA }).bloquear, false);
  assert.equal(m.decidirBloqueio({ linha: { modo: "normal" }, escrita: true, agoraMs: AGORA }).bloquear, false);
  assert.equal(m.decidirBloqueio({ linha: null, escrita: true, agoraMs: AGORA }).bloquear, false);
  const expirada = { ...man, expira_em: "2026-12-31T21:00:00.000Z" };
  assert.equal(m.decidirBloqueio({ linha: expirada, escrita: true, agoraMs: AGORA }).bloquear, false);
  // Retry-After até a previsão, com teto — dica, não promessa
  const comPrev = { ...man, previsao_retorno: new Date(AGORA + 30 * 60_000).toISOString() };
  const d2 = m.decidirBloqueio({ linha: comPrev, escrita: true, agoraMs: AGORA });
  if (d2.bloquear) assert.equal(d2.retryAfter, 1800);
});

test("contrato estático: guard ligado nas escritas, no-store, página estática, frontend /manutencao", () => {
  for (const f of ["chat", "conversations", "auth", "auth-code", "automations-run",
    "automations-tick", "midia", "imagem", "video", "agent", "agent-exec",
    "memorias", "email", "integracoes", "crm", "lembretes", "skills", "mcp",
    "api", "computer", "sandbox", "permissoes", "conectores", "print"]) {
    assert.match(ler(`supabase/functions/${f}/index.ts`), /guardManutencao/, f);
  }
  const guard = ler("supabase/functions/_shared/manutencao-guard.ts");
  assert.match(guard, /status: 503/);
  assert.match(guard, /"Retry-After"/);
  assert.match(guard, /"Cache-Control": "no-store"/);
  const fn = ler("supabase/functions/manutencao/index.ts");
  assert.doesNotMatch(fn, /s-maxage|CACHE_PUBLICO/);
  assert.match(fn, /no-store/);
  // chat: guard antes da quota
  const chat = ler("supabase/functions/chat/index.ts");
  assert.ok(chat.indexOf("guardManutencao(req") < chat.indexOf("consumirMensagem("), "guard antes da quota");
  const tela = ler("frontend/src/components/TelasManutencao.jsx");
  assert.match(tela, /\/manutencao`/);
  assert.doesNotMatch(tela, /\/status`/);
  assert.match(tela, /hidden=\{bloqueando\}/); // drenagem: não desmonta
  const pagina = ler("frontend/public/manutencao.html");
  assert.match(pagina, /textContent/);
  assert.doesNotMatch(pagina, /\.innerHTML/);
  assert.match(pagina, /no-store/);
});
