import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localizedPurchaseMoney, purchaseRate } from '../../src/shared/purchase-view.ts';

test('an exchange rate has the same decimal separator as the money beside it', () => {
  for (const [locale, money, rate] of [
    ['en', '4.00', '176.508'],
    ['en-NL', '4.00', '176.508'],
    ['nl', '4,00', '176,508'],
  ] as const) {
    assert.ok(localizedPurchaseMoney('400', 2, 'EUR', locale).includes(money), locale);
    assert.equal(purchaseRate('176.50812', 'JPY', locale), rate, locale);
  }
  assert.equal(purchaseRate('0.85444074', 'GBP', 'en'), '0.854441');
});
