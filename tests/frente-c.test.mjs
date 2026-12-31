// Frente C (2026-12-30), itens 4/5/6: calcular extraindo expressão da
// frase + guardas de regressão das Edge Functions/config/migração.
// As guardas são leitura de fonte (as funções são Deno e não rodam aqui):
// travam exatamente os defeitos medidos em produção — chave em query,
// OPTIONS ausente, diag sondando antes do 401, midia sem rate limit,
// tick com !==/query, status expondo contagens/secrets, config fora de
// sincronia com as 28 funções de produção.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
process.env.SKYNET_AGENT_NO_LISTEN = '1';
const { calcular, extrairExpressao } = await import('../server/agent.mjs');
const ler = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

/* ---------------------------------------------------------- item 5 */
test('calcular extrai a expressão da frase inteira (caso medido)', () => {
  assert.deepEqual(calcular('17*19 e responda só o resultado.'),
    { ok: true, expressao: '17*19', resultado: 323 });
  assert.equal(calcular('calcule (2+3)*4 por favor').resultado, 20);
  assert.equal(calcular('quanto é 10 / 4?').resultado, 2.5);
  assert.equal(calcular('1,5+2,5').resultado, 4);
  assert.equal(calcular('17 vezes 19').resultado, 323);
  assert.equal(calcular('100 dividido por 8').resultado, 12.5);
  assert.equal(extrairExpressao('responda só: 6×7'), '6*7');
});

test('calcular não transforma documento/data/telefone em conta', () => {
  assert.equal(calcular('meu cpf 123.456.789-09').ok, false);
  assert.equal(calcular('em 30/12/2026').ok, false);
  assert.equal(calcular('liga (11) 98765-4321').ok, false);
  assert.equal(calcular('process.exit()').ok, false);
  assert.equal(calcular('').erro, 'expressao vazia');
  assert.equal(calcular('2+3*4').resultado, 14);
});

/* ---------------------------------------------------------- item 4 */
test('config.toml: 31 entradas contáveis por regex (incl. conectores/manutencao/video), verify_jwt=true só em 4', () => {
  const cfg = ler('supabase/config.toml');
  const blocos = [...cfg.matchAll(/\[functions\.([\w-]+)\]\s*\nverify_jwt = (true|false)/g)]
    .map((m) => [m[1], m[2] === 'true']);
  assert.equal(blocos.length, 31);
  assert.ok(blocos.some(([n, v]) => n === 'manutencao' && v === false),
    'manutencao: GET público + POST admin com x-session, verify_jwt=false');
  assert.deepEqual(blocos.filter(([, v]) => v).map(([n]) => n).sort(),
    ['agent-exec', 'conectores', 'email', 'integracoes']);
  const nomes = blocos.map(([n]) => n);
  assert.ok(nomes.includes('video'), 'video está deployada (v2): entrada no config');
  assert.ok(!nomes.includes('mock-llm'), 'mock-llm não deployada: fora do config');
});

test('modelos-provedor: OPTIONS e chave só no header x-ops-key', () => {
  const s = ler('supabase/functions/modelos-provedor/index.ts');
  assert.match(s, /req\.method === "OPTIONS"/);
  assert.match(s, /headers\.get\("x-ops-key"\)/);
  assert.doesNotMatch(s, /searchParams\.get\("k"\)/);
  assert.match(s, /segredoConfere\(chave, esperada\)/);
});

/* ---------------------------------------------------------- item 5 */
test('diag: 401 antes de qualquer sonda e sem chave em query', () => {
  const s = ler('supabase/functions/diag/index.ts');
  assert.doesNotMatch(s, /searchParams\.get\("k"\)/);
  const i401 = s.indexOf('json(401');
  const iFetch = s.indexOf('await fetch(');
  assert.ok(i401 > 0 && iFetch > i401, 'autenticação precede a primeira sonda');
});

/* ---------------------------------------------------------- item 6 */
test('midia: rate limit persistido por IP antes de resolver', () => {
  const s = ler('supabase/functions/midia/index.ts');
  assert.match(s, /liberar\("midia:" \+ ipDe\(req\), LIMITE_MIDIA_MIN, "minute"\)/);
  assert.ok(s.indexOf('liberar(') < s.indexOf('resolverMidia('));
});

test('automations-tick: token só no header, comparação timing-safe', () => {
  const s = ler('supabase/functions/automations-tick/index.ts');
  assert.doesNotMatch(s, /searchParams\.get\("x-tick-token"\)/);
  assert.doesNotMatch(s, /reqTickToken !==/);
  assert.match(s, /segredoConfere\(reqTickToken, TICK_TOKEN\)/);
});

test('status público não expõe contagens, secrets nem lista de funções', () => {
  const s = ler('supabase/functions/status/index.ts');
  for (const campo of ['numeros:', 'chaves:', 'funcoes:', 'HF_TOKEN', 'GMAIL_ACCESS_TOKEN']) {
    assert.ok(!s.includes(campo), `status não deve conter ${campo}`);
  }
  // o que o frontend usa continua lá
  for (const campo of ['modelos:', 'uso_24h:', 'integracoes:', 'banco:', 'verificado_em:']) {
    assert.ok(s.includes(campo), `status deve manter ${campo}`);
  }
});

test('migração revoga EXECUTE anon/PUBLIC das RPCs e tem rollback fora de migrations/', () => {
  const m = ler('supabase/migrations/20261231010000_revogar_execute_rpcs_memoria.sql');
  assert.match(m, /match_memories/);
  assert.match(m, /search_conversations/);
  assert.match(m, /revoke all on function %s from public, anon, authenticated/);
  assert.match(m, /grant execute on function %s to service_role/);
  const r = ler('supabase/rollback/20261231010000_revogar_execute_rpcs_memoria_rollback.sql');
  assert.match(r, /grant execute on function %s to public, anon, authenticated/);
});
