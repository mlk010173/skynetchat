// Frente backend/banco 5/10 (2026-12-31): conversations/messages —
// payload (allowlist+teto), histórico (página mais recente + cursor),
// delete em cascata transacional e retenção de órfãs via cron.
// Rodar: node --test tests/conversations-payload-retencao.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const m = await import("../supabase/functions/_shared/mensagens.ts");
const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const UUID = "123e4567-e89b-12d3-a456-426614174000";

test("payloadParaGravar: só midia/quadro objetos, resto descartado", () => {
  assert.deepEqual(
    m.payloadParaGravar({ midia: { titulo: "x" }, segredo: "y", quadro: "texto" }),
    { midia: { titulo: "x" } },
  );
  assert.deepEqual(
    m.payloadParaGravar({ quadro: { tipo: "clima", dados: { temp: 30 } } }),
    { quadro: { tipo: "clima", dados: { temp: 30 } } },
  );
  assert.equal(m.payloadParaGravar(null), undefined);
  assert.equal(m.payloadParaGravar("midia"), undefined);
  assert.equal(m.payloadParaGravar([{ midia: {} }]), undefined);
  assert.equal(m.payloadParaGravar({ outro: { a: 1 } }), undefined);
});

test("payloadParaGravar: acima do teto descarta o extra (texto fica)", () => {
  const gigante = { midia: { embed: "x".repeat(m.PAYLOAD_MAX_BYTES + 1) } };
  assert.equal(m.payloadParaGravar(gigante), undefined);
  const circular: Record<string, unknown> = { midia: {} };
  (circular.midia as Record<string, unknown>).self = circular;
  assert.equal(m.payloadParaGravar(circular), undefined);
});

test("payloadParaHistorico: legado inválido/gigante volta {}", () => {
  assert.deepEqual(m.payloadParaHistorico(null), {});
  assert.deepEqual(m.payloadParaHistorico("lixo"), {});
  assert.deepEqual(m.payloadParaHistorico({ midia: { embed: "y".repeat(40_000) } }), {});
  assert.deepEqual(m.payloadParaHistorico({ midia: { titulo: "ok" }, extra: 1 }),
    { midia: { titulo: "ok" } });
});

test("parseLimite/parseOffset: padrão, teto e inválidos", () => {
  assert.deepEqual(m.parseLimite(null, 500, 500), { ok: true, limite: 500 });
  assert.deepEqual(m.parseLimite("10", 500, 500), { ok: true, limite: 10 });
  assert.deepEqual(m.parseLimite("99999", 100, 200), { ok: true, limite: 200 });
  assert.equal(m.parseLimite("0", 500, 500).ok, false);
  assert.equal(m.parseLimite("-5", 500, 500).ok, false);
  assert.equal(m.parseLimite("abc", 500, 500).ok, false);
  assert.deepEqual(m.parseOffset(null), { ok: true, offset: 0 });
  assert.deepEqual(m.parseOffset("40"), { ok: true, offset: 40 });
  assert.equal(m.parseOffset("1.5").ok, false);
});

test("cursor do histórico: ida e volta, inválidos recusados", () => {
  const cursor = m.cursorHistorico({ created_at: "2026-12-31T10:00:00.000Z", id: UUID });
  assert.equal(cursor, `2026-12-31T10:00:00.000Z|${UUID}`);
  const parsed = m.parseCursorHistorico(cursor);
  assert.deepEqual(parsed, { ok: true, cursor: { createdAt: "2026-12-31T10:00:00.000Z", id: UUID } });
  assert.deepEqual(m.parseCursorHistorico(null), { ok: true, cursor: null });
  assert.equal(m.parseCursorHistorico("ontem|xyz").ok, false);
  assert.equal(m.parseCursorHistorico(`2026-12-31T10:00:00Z|nao-uuid`).ok, false);
  assert.equal(m.parseCursorHistorico(`${cursor}|extra`).ok, false);
  assert.equal(m.cursorHistorico({ created_at: "x", id: UUID }), null);
});

test("ehErroRpcAusente só para apagar_conversa ausente", () => {
  assert.equal(m.ehErroRpcAusente({ code: "PGRST202", message: "Could not find the function public.apagar_conversa" }), true);
  assert.equal(m.ehErroRpcAusente({ code: "42883", message: "function public.apagar_conversa(uuid) does not exist" }), true);
  assert.equal(m.ehErroRpcAusente({ code: "42501", message: "permission denied for function apagar_conversa" }), false);
  assert.equal(m.ehErroRpcAusente({ code: "PGRST202", message: "Could not find the function public.outra" }), false);
  assert.equal(m.ehErroRpcAusente(null), false);
});

test("conversations: página mais recente, cursor, POST e delete via RPC", () => {
  const src = ler("supabase/functions/conversations/index.ts");
  // desc + reverse: conversa longa reabre com as mensagens recentes
  assert.match(src, /order\("created_at", \{ ascending: false \}\)/);
  assert.match(src, /\.reverse\(\)/);
  assert.match(src, /proximoCursor/);
  assert.match(src, /payloadParaHistorico\(m\.payload\)/);
  // criar conversa (contrato GET/POST do AGENTS.md)
  assert.match(src, /req\.method === "POST" && !id/);
  // delete transacional com fallback honesto pré-migration
  assert.match(src, /rpc\("apagar_conversa"/);
  assert.match(src, /ehErroRpcAusente\(rpc\.error\)/);
  // lista paginável sem quebrar cliente antigo
  assert.match(src, /temMais/);
});

test("chat: extra passa pela allowlist antes de gravar", () => {
  const src = ler("supabase/functions/chat/index.ts");
  assert.match(src, /const payload = payloadParaGravar\(extra\)/);
  assert.doesNotMatch(src, /payload: extra/);
});

test("migration: cascatas guardadas, RPC só service_role, cron de órfãs", () => {
  const sql = ler("supabase/migrations/20261231130000_conversations_cascades_retencao.sql");
  assert.match(sql, /on delete cascade not valid/);
  assert.match(sql, /messages_payload_objeto_teto/);
  assert.match(sql, /create trigger trg_touch_conversation/);
  assert.match(sql, /create or replace function public\.apagar_conversa/);
  assert.match(sql, /grant execute on function public\.apagar_conversa\(uuid, uuid, uuid\) to service_role/);
  assert.match(sql, /revoke all on function public\.apagar_conversa\(uuid, uuid, uuid\) from authenticated/);
  // retenção só de órfã, nunca histórico vivo por idade
  assert.match(sql, /limpar_mensagens_orfas/);
  assert.match(sql, /not exists \(\s*select 1 from public\.conversations/);
  assert.match(sql, /cron\.schedule\(\s*'limpar-mensagens-orfas'/);
  assert.doesNotMatch(sql, /delete from public\.conversations\s+where[^;]*created_at/);
  const down = ler("supabase/rollbacks/20261231130000_conversations_cascades_retencao_down.sql");
  assert.match(down, /drop function if exists public\.apagar_conversa/);
  assert.match(down, /limpar-mensagens-orfas/);
});
