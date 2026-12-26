import assert from 'node:assert/strict';
import { test } from 'node:test';
import matrix from '../fixtures/currency-matrix-v2.json' with { type: 'json' };
import { CURRENCY_EXPONENTS, CURRENCY_MATRIX_VERSION, currencyExponent } from '../src/currency.ts';

test('every admitted code matches the versioned matrix and unknown/digital values reject', () => {
  assert.equal(matrix.version, CURRENCY_MATRIX_VERSION);
  assert.deepEqual(
    Object.fromEntries([...CURRENCY_EXPONENTS].sort(([a], [b]) => a.localeCompare(b))),
    matrix.exponents,
  );
  // Shopify gives these two no decimals, where ISO 4217 gives them two.
  for (const code of ['MGA', 'MRU']) assert.equal(currencyExponent(code), 0);
  for (const code of ['XXX', 'CFP', 'BTC', 'USX', 'usd', '']) assert.equal(currencyExponent(code), undefined);
});
