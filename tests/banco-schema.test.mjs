// Frente banco (2026-12-31): guarda da migration aditiva de índices de
// FK + constraints. Leitura de fonte: trava que a migration continua
// aditiva/idempotente (sem DROP/DELETE/UPDATE de dados), cobre as 10
// FKs sem índice medidas em produção e tem rollback fora de migrations/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ler = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const MIG = 'supabase/migrations/20261231090000_banco_fk_indexes_constraints.sql';
const DOWN = 'supabase/rollbacks/20261231090000_banco_fk_indexes_constraints_down.sql';

// As 10 FKs sem índice medidas em produção em 2026-12-31
// (docs/AUDITORIA-BANCO-2026-12-31.md): [índice, tabela, coluna]
const FKS_SEM_INDICE = [
  ['admin_audit_log_actor_idx', 'admin_audit_log', 'actor_account_id'],
  ['agent_steps_user_idx', 'agent_steps', 'user_id'],
  ['agent_tool_calls_step_idx', 'agent_tool_calls', 'step_id'],
  ['agent_tool_calls_user_idx', 'agent_tool_calls', 'user_id'],
  ['image_jobs_referencia_idx', 'image_jobs', 'referencia_de'],
  ['knowledge_chunks_account_idx', 'knowledge_chunks', 'account_id'],
  ['knowledge_chunks_user_idx', 'knowledge_chunks', 'user_id'],
  ['memoria_itens_substitui_idx', 'memoria_itens', 'substitui'],
  ['memoria_log_account_idx', 'memoria_log', 'account_id'],
  ['tool_executions_task_idx', 'tool_executions', 'task_id'],
];

test('migration cria índice parcial idempotente para cada FK sem índice', () => {
  const m = ler(MIG);
  for (const [idx, tabela, coluna] of FKS_SEM_INDICE) {
    const re = new RegExp(
      `create index if not exists ${idx}\\s+on public\\.${tabela} \\(${coluna}\\)\\s+where ${coluna} is not null`,
    );
    assert.match(m, re, `faltando índice ${idx} em ${tabela}(${coluna})`);
  }
});

test('migration é aditiva: sem DROP/DELETE/UPDATE/TRUNCATE de dados', () => {
  const semComentarios = ler(MIG)
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('--'))
    .join('\n');
  // "on delete set null" é cláusula da FK, não DELETE de dados
  assert.doesNotMatch(semComentarios, /\b(drop\s+(table|index|column|constraint)|delete\s+from|update\s+\w+\s+set|truncate)\b/i);
  assert.doesNotMatch(semComentarios, /create index(?! if not exists)/i);
});

test('constraints novas são guardadas por existência (idempotentes)', () => {
  const m = ler(MIG);
  assert.match(m, /conversations_dono_check/);
  assert.match(m, /check \(user_id is not null or account_id is not null\)/);
  assert.match(m, /accounts_auth_user_id_fkey/);
  assert.match(m, /foreign key \(auth_user_id\) references auth\.users \(id\)\s+on delete set null/);
  // cada ADD CONSTRAINT dentro de DO com checagem em pg_constraint
  assert.equal((m.match(/from pg_constraint/g) ?? []).length, 2);
});

test('rollback remove exatamente o que a migration cria', () => {
  const d = ler(DOWN);
  for (const [idx] of FKS_SEM_INDICE) {
    assert.match(d, new RegExp(`drop index if exists public\\.${idx}`), `rollback sem ${idx}`);
  }
  assert.match(d, /drop constraint if exists accounts_auth_user_id_fkey/);
  assert.match(d, /drop constraint if exists conversations_dono_check/);
  assert.doesNotMatch(d, /\b(delete|update|truncate)\b/i);
});
