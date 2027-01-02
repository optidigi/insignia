import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUYER_CART_CAPACITY } from '@insignia/contracts';
import { admitCandidate } from '../src/admission.ts';

const members = (n: number, qty = 1) =>
  Array.from({ length: n }, (_, i) => ({
    index: i,
    variantId: String(i + 1),
    quantity: qty,
    unitMinor: '100',
    baseMinor: '100',
  }));
test('subset bounds and untrusted ordinary-line hints', () => {
  const refused = (reason: string) => ({ status: 'REJECT', reason });
  const { variants, quantity } = BUYER_CART_CAPACITY;
  const admit = (lines: ReturnType<typeof members>, ordinaryLineHint = 0) =>
    admitCandidate(lines, { ordinaryLineHint });
  assert.equal(admit(members(10), 190).status, 'ADMIT');
  assert.equal(admit(members(variants, quantity), 200 - variants).status, 'ADMIT');
  assert.deepEqual(admit(members(variants + 1)), refused('BUCKET_COUNT'));
  assert.deepEqual(admit([]), refused('BUCKET_COUNT'));
  assert.deepEqual(admit(members(10), 191), refused('CART_LINES'));
  assert.deepEqual(admit(members(1, quantity + 1)), refused('PHYSICAL_QUANTITY'));
  assert.deepEqual(admit(members(1), -1), refused('INVALID_PROJECTION'));
});
test('65 lines are refused before the v3 signer is called', async () => {
  const { issueLineSetV3 } = await import('../src/line-v3.ts');
  let called = 0;
  const claims = {
    keyId: 7,
    generationHex: '11'.repeat(16),
    epoch: 4,
    quoteHex: '22'.repeat(16),
    setHex: '33'.repeat(16),
    currency: 'EUR',
    exponent: 2,
    country: 'DE',
    marketId: '42',
    validThroughDay: 20802,
  };
  await assert.rejects(
    issueLineSetV3(claims, members(65), 20800, {
      signLineSet: async () => {
        called++;
        throw Error('must not sign');
      },
    }),
    /count/,
  );
  assert.equal(called, 0);
});
