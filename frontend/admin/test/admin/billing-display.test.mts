import assert from 'node:assert/strict';
import { test } from 'node:test';
import { billingDate, billingMoney, isFreeAmount } from '../../src/shared/billing-display.ts';

const plain = (value: string) => value.replace(/\s/g, ' ');

test('billing money always shows the currency minor digits, exactly', () => {
  // Shopify returns development test terms as "0.0".
  assert.equal(plain(billingMoney('0.0', 'USD', 'en')), 'USD 0.00');
  assert.equal(plain(billingMoney('0', 'USD', 'en')), 'USD 0.00');
  assert.equal(plain(billingMoney('49.99', 'USD', 'en')), 'USD 49.99');
  assert.equal(plain(billingMoney('49.9', 'EUR', 'en')), 'EUR 49.90');
  assert.equal(plain(billingMoney('0.125', 'USD', 'en')), 'USD 0.125', 'extra provider digits stay exact');
  assert.equal(plain(billingMoney('0.0', 'EUR', 'nl')), 'EUR 0,00');
});

test('a plan price of exactly zero reads as Free, whatever digits Shopify sends', () => {
  for (const zero of ['0', '0.0', '0.00', '00.000']) assert.equal(isFreeAmount(zero), true, zero);
  for (const paid of ['0.01', '49.99', '0.0000001', '', 'free', '-0']) assert.equal(isFreeAmount(paid), false, paid);
});

test('a billing day is the day in the store, not in UTC', () => {
  const end = '2027-01-15T02:00:00Z';
  assert.equal(billingDate(end, 'en', 'America/Los_Angeles'), 'Jan 14, 2027');
  assert.equal(billingDate(end, 'en', 'Asia/Tokyo'), 'Jan 15, 2027');
  assert.equal(billingDate(end, 'en'), 'Jan 15, 2027', 'an older server sends no time zone');
});
