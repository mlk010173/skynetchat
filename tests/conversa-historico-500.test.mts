// Regressão do HTTP 500 ao abrir conversa do histórico (2026-12-31).
// Causa raiz: conversations/chat usavam messages.payload desde 416eeb8
// (2026-11-07) sem migration criando a coluna; em produção ela não existia,
// GET conversations?id= dava sempre 500 e a resposta direta com mídia/clima
// não era gravada. Reproduzido com conta descartável antes da correção:
// lista 200, abrir conversa 500 "Falha ao carregar mensagens.".
// Rodar: node --test tests/conversa-historico-500.test.mts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const mensagens = await import("../supabase/functions/_shared/mensagens.ts");
const ler = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("ehErroPayloadAusente reconhece o erro real de produção (42703)", () => {
  assert.equal(mensagens.ehErroPayloadAusente({
    code: "42703", message: "column messages.payload does not exist",
  }), true);
  // insert via PostgREST com coluna fora do schema cache
  assert.equal(mensagens.ehErroPayloadAusente({
    code: "PGRST204",
    message: "Could not find the 'payload' column of 'messages' in the schema cache",
  }), true);
});

test("ehErroPayloadAusente não mascara outros erros de banco", () => {
  assert.equal(mensagens.ehErroPayloadAusente(null), false);
  assert.equal(mensagens.ehErroPayloadAusente(undefined), false);
  assert.equal(mensagens.ehErroPayloadAusente({ code: "42501", message: "permission denied" }), false);
  assert.equal(mensagens.ehErroPayloadAusente({
    code: "42703", message: "column messages.embedding does not exist",
  }), false);
  assert.equal(mensagens.ehErroPayloadAusente({
    code: "23505", message: "duplicate key value violates unique constraint",
  }), false);
});

test("select do histórico traz id+payload; fallback não traz payload", () => {
  // id: Home.jsx usa m.id e o replay casa message_id com a mensagem dona
  assert.match(mensagens.SELECT_MENSAGENS, /\bid\b/);
  assert.match(mensagens.SELECT_MENSAGENS, /\bpayload\b/);
  assert.doesNotMatch(mensagens.SELECT_MENSAGENS_SEM_PAYLOAD, /payload/);
  assert.match(mensagens.SELECT_MENSAGENS_SEM_PAYLOAD, /\bid\b/);
});

test("migration aditiva cria messages.payload (e rollback existe)", () => {
  const sql = ler("supabase/migrations/20261231030000_messages_payload.sql");
  assert.match(sql, /alter table public\.messages\s+add column if not exists payload jsonb not null default '\{\}'::jsonb/);
  const down = ler("supabase/rollbacks/20261231030000_messages_payload_down.sql");
  assert.match(down, /drop column if exists payload/);
});

test("conversations: fallback sem payload + causa do 500 vai ao log", () => {
  const src = ler("supabase/functions/conversations/index.ts");
  assert.match(src, /ehErroPayloadAusente\(error\)/);
  assert.match(src, /SELECT_MENSAGENS_SEM_PAYLOAD/);
  assert.match(src, /evento: "erro_banco"/);
  assert.match(src, /falhar\("Falha ao carregar mensagens\.", error\)/);
  // nenhum 500 mudo restou nesta função
  assert.doesNotMatch(src, /error: "Falha ao [^"]+" \}, 500\)/);
});

test("chat: resposta direta com extra não some se payload faltar", () => {
  const src = ler("supabase/functions/chat/index.ts");
  assert.match(src, /ehErroPayloadAusente\(error\)/);
  assert.match(src, /resposta_direta_nao_gravada/);
});
