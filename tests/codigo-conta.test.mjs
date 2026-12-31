// Frente B (auth P0): testes puros de _shared/codigo-conta.ts.
// O helper não lê Deno.env nem importa bcrypt (injeção), então roda em
// Node com type-stripping. Chaves abaixo são de TESTE, geradas aqui.
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  gerarCodigo12, formatarCodigo, normalizarCodigo,
  cifrarAccounts, decifrarAccounts, cifrarAuthCodes, decifrarAuthCodes,
  lookupHmac, codigoConfereAuthCodes, rotacionarCodigoConta, ErroRotacao,
} = await import('../supabase/functions/_shared/codigo-conta.ts');

const CODE_ENC_KEY = Buffer.alloc(32, 7).toString('base64'); // chave de teste
const PEPPER = 'pepper-de-teste-com-mais-de-32-bytes!!';
const hashFake = (c) => `hash(${c})`;

test('gerarCodigo12: sempre 12 dígitos; formatar/normalizar', () => {
  for (let i = 0; i < 200; i++) assert.match(gerarCodigo12(), /^\d{12}$/);
  assert.equal(formatarCodigo('123456789012'), '1234-5678-9012');
  assert.equal(normalizarCodigo('1234-5678-9012'), '123456789012');
});

test('formato accounts v1:iv:ct ida e volta; chave errada falha', async () => {
  const pacote = await cifrarAccounts('123456789012', CODE_ENC_KEY);
  assert.match(pacote, /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  assert.equal(await decifrarAccounts(pacote, CODE_ENC_KEY), '123456789012');
  await assert.rejects(decifrarAccounts(pacote, Buffer.alloc(32, 9).toString('base64')));
  await assert.rejects(cifrarAccounts('123456789012', ''), /CODE_ENC_KEY ausente/);
});

test('formato auth_codes base64(iv||ct) ida e volta; compatível com auth-code', async () => {
  const pacote = await cifrarAuthCodes('123456789012', PEPPER);
  assert.equal(Buffer.from(pacote, 'base64').length, 12 + 12 + 16); // iv + ct + tag GCM
  assert.equal(await decifrarAuthCodes(pacote, PEPPER), '123456789012');
  await assert.rejects(decifrarAuthCodes(pacote, 'outro-pepper-com-mais-de-32-bytes-aqui'));
  await assert.rejects(cifrarAuthCodes('123456789012', ''), /AUTH_CODE_PEPPER ausente/);
  await assert.rejects(cifrarAuthCodes('123456789012', 'curto-demais-20bytes'), /PEPPER\[0:32\]/);
});

test('cópia entre sistemas: auth_codes -> accounts preserva o código', async () => {
  const emAuthCodes = await cifrarAuthCodes('987654321098', PEPPER);
  const claro = await decifrarAuthCodes(emAuthCodes, PEPPER);
  const emAccounts = await cifrarAccounts(claro, CODE_ENC_KEY);
  assert.equal(await decifrarAccounts(emAccounts, CODE_ENC_KEY), '987654321098');
});

test('lookupHmac determinístico e codigoConfereAuthCodes', async () => {
  const lookup = await lookupHmac('1234-5678-9012', PEPPER);
  assert.match(lookup, /^[0-9a-f]{64}$/);
  assert.equal(lookup, await lookupHmac('123456789012', PEPPER));
  const linha = { id: '1', user_id: 'u', email: null, code_lookup: lookup, code_enc: null };
  assert.equal(await codigoConfereAuthCodes('123456789012', linha, PEPPER), true);
  assert.equal(await codigoConfereAuthCodes('000000000000', linha, PEPPER), false);
});

// --- svc falso mínimo (só o que rotacionarCodigoConta usa) ---
function svcFalso({ linhaAuthCodes = null, falharAccounts = false } = {}) {
  const gravacoes = [];
  return {
    gravacoes,
    from(tabela) {
      const estado = { tabela, filtro: {} };
      const q = {
        select: () => q,
        update: (valores) => { estado.update = valores; return q; },
        eq: (col, val) => { estado.filtro[col] = val; return q; },
        maybeSingle: async () => {
          if (tabela === 'auth_codes' && estado.filtro.user_id) return { data: linhaAuthCodes, error: null };
          if (tabela === 'auth_codes' && estado.filtro.code_lookup) return { data: null, error: null };
          if (tabela === 'auth_codes' && estado.filtro.id) return { data: { code_hash: 'antigo' }, error: null };
          return { data: null, error: null };
        },
        then: (resolve) => { // update(...).eq(...) aguardado direto
          gravacoes.push({ tabela, valores: estado.update });
          const error = falharAccounts && tabela === 'accounts' && gravacoes.length <= 2
            ? { message: 'falha simulada' } : null;
          resolve({ error });
        },
      };
      return q;
    },
  };
}
const contaSync = { id: 'acc1', auth_user_id: 'user1' };
const linha = { id: 'ac1', user_id: 'user1', email: 'skynet.x@auth.skynet.chat', code_lookup: 'velho', code_enc: 'velho' };

test('rotação sincronizada grava auth_codes e accounts com o mesmo código', async () => {
  const svc = svcFalso({ linhaAuthCodes: linha });
  const r = await rotacionarCodigoConta(svc, contaSync, { pepper: PEPPER, codeEncKey: CODE_ENC_KEY, hashCodigo: hashFake });
  assert.equal(r.escopo, 'sincronizado');
  assert.match(r.codigo, /^\d{4}-\d{4}-\d{4}$/);
  const digitos = normalizarCodigo(r.codigo);
  const [gAuth, gAcc] = svc.gravacoes;
  assert.equal(gAuth.tabela, 'auth_codes');
  assert.equal(gAuth.valores.code_hash, hashFake(digitos));
  assert.equal(gAuth.valores.code_lookup, await lookupHmac(digitos, PEPPER));
  assert.equal(await decifrarAuthCodes(gAuth.valores.code_enc, PEPPER), digitos);
  assert.equal(gAcc.tabela, 'accounts');
  assert.equal(await decifrarAccounts(gAcc.valores.code_enc, CODE_ENC_KEY), digitos);
  assert.equal(gAcc.valores.code_hint, digitos.slice(-4));
});

test('sem PEPPER e com linha em auth_codes: falha fechada, nada gravado', async () => {
  const svc = svcFalso({ linhaAuthCodes: linha });
  await assert.rejects(
    rotacionarCodigoConta(svc, contaSync, { pepper: '', codeEncKey: CODE_ENC_KEY, hashCodigo: hashFake }),
    (e) => e instanceof ErroRotacao && e.codigo === 'pepper_ausente',
  );
  assert.equal(svc.gravacoes.length, 0);
});

test('legado sem auth_user_id: só accounts, mesmo sem PEPPER', async () => {
  const svc = svcFalso();
  const r = await rotacionarCodigoConta(svc, { id: 'acc2', auth_user_id: null },
    { pepper: '', codeEncKey: CODE_ENC_KEY, hashCodigo: hashFake });
  assert.equal(r.escopo, 'somente-accounts-legado');
  assert.deepEqual(svc.gravacoes.map((g) => g.tabela), ['accounts']);
});

test('auth_user_id sem linha em auth_codes: só accounts com escopo avisado', async () => {
  const svc = svcFalso({ linhaAuthCodes: null });
  const r = await rotacionarCodigoConta(svc, contaSync, { pepper: '', codeEncKey: CODE_ENC_KEY, hashCodigo: hashFake });
  assert.equal(r.escopo, 'somente-accounts-sem-auth-codes');
  assert.deepEqual(svc.gravacoes.map((g) => g.tabela), ['accounts']);
});

test('accounts falha após auth_codes: restaura auth_codes e lança', async () => {
  const svc = svcFalso({ linhaAuthCodes: linha, falharAccounts: true });
  await assert.rejects(
    rotacionarCodigoConta(svc, contaSync, { pepper: PEPPER, codeEncKey: CODE_ENC_KEY, hashCodigo: hashFake }),
    (e) => e instanceof ErroRotacao && e.codigo === 'accounts_update',
  );
  assert.deepEqual(svc.gravacoes.map((g) => g.tabela), ['auth_codes', 'accounts', 'auth_codes']);
  assert.equal(svc.gravacoes[2].valores.code_lookup, 'velho');
});
