import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalPriceText, formatPrice, parsePrice } from '../../src/methods/method-workflow-prices.mts';
import {
  canonicalDecimalText,
  localizedDecimalText,
  parseDecimalNumber,
  percentFraction,
  rememberShownPercent,
} from '../../src/shared/decimal-input.mts';

const minor = (text: string) => {
  const result = parsePrice(text);
  return result.kind === 'valid' ? result.minor : null;
};

test('a comma or a dot is the same decimal separator for prices, exactly in minor units', () => {
  assert.equal(minor('7,5'), 750n);
  assert.equal(minor('7.5'), 750n);
  assert.equal(minor('12,50'), 1250n);
  assert.equal(minor(' 12.05 '), 1205n);
  assert.equal(minor('0'), 0n);
  assert.equal(minor('99999,99'), 9_999_999n);
});

test('ambiguous or unreadable prices are rejected instead of becoming another amount', () => {
  for (const text of [
    '1.234,5',
    '1,234.50',
    '7,5,0',
    '7..5',
    '7,',
    ',5',
    '.5',
    '7a',
    'abc',
    '1e3',
    '-1',
    '+1',
    '',
    ' ',
    '7,505',
    '100000',
  ])
    assert.equal(minor(text), null, text);
});

test('canonical price text is exact two-decimal dot text, and invalid text is left for the error to show', () => {
  assert.equal(canonicalPriceText('7,5'), '7.50');
  assert.equal(canonicalPriceText('7.5'), '7.50');
  assert.equal(canonicalPriceText('12,50'), '12.50');
  assert.equal(canonicalPriceText('0'), '0.00');
  assert.equal(canonicalPriceText('1.234,5'), '1.234,5');
  assert.equal(canonicalPriceText(''), '');
});

test('general decimals share the separator rule and keep their exact value', () => {
  assert.equal(parseDecimalNumber('62,5'), 62.5);
  assert.equal(parseDecimalNumber('62.5'), 62.5);
  assert.equal(parseDecimalNumber('40'), 40);
  assert.equal(parseDecimalNumber('0,05'), 0.05);
  for (const text of ['1.234,5', '7,5,0', '1e3', 'abc', '-1', '', '.5', '5,'])
    assert.equal(parseDecimalNumber(text), null, text);
  assert.equal(canonicalDecimalText('62,5'), '62.5');
  assert.equal(canonicalDecimalText('62.5'), '62.5');
  assert.equal(canonicalDecimalText('1.234,5'), '1.234,5');
});

test('shown decimals change only the separator, so reading them back gives the same amount', () => {
  assert.equal(localizedDecimalText('5.00', 'de'), '5,00');
  assert.equal(localizedDecimalText('5.00', 'en'), '5.00');
  assert.equal(localizedDecimalText('62.5', 'nl-NL'), '62,5');
  assert.equal(localizedDecimalText('62.5', 'de-CH'), '62.5');
  assert.equal(localizedDecimalText('99999.99', 'de'), '99999,99', 'No grouping: "99.999,99" could not be read back');
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'])
    for (const text of ['0.00', '5.00', '5,00', '12345.60'])
      assert.equal(minor(localizedDecimalText(text, locale)), minor(text), `${text} in ${locale}`);
  for (const text of ['1.234,5', '7,5,0', 'abc', '7,', '']) assert.equal(localizedDecimalText(text, 'de'), text);
});

test('a shown price uses the same decimal separator as the formatted price beside it', () => {
  // The separator can depend on the region and on the currency.
  assert.equal(localizedDecimalText('62.5', 'en-NL'), '62,5');
  assert.equal(localizedDecimalText('5.00', 'en-NL', 'EUR'), '5.00');
  assert.equal(localizedDecimalText('5.00', 'en-DK', 'USD'), '5,00');
  for (const language of ['en', 'nl', 'de', 'fr', 'es', 'it'])
    for (const region of ['', ...'AT BE CH CZ DE DK ES FR GB HU IT MX NL NO PL PT RO SE UA US ZA'.split(' ')]) {
      const locale = region ? `${language}-${region}` : language;
      for (const currency of ['EUR', 'USD'])
        assert.ok(
          formatPrice(1234n, locale, currency).includes(localizedDecimalText('12.34', locale, currency)),
          `${currency} in ${locale}`,
        );
    }
});

test('percentage text a field showed means the exact fraction behind it; any other text is the typed number', () => {
  const shown = new Map<string, number>();
  rememberShownPercent(shown, 'chest', 0.43214);
  assert.equal(percentFraction(shown, 'chest', '43,2'), 0.43214);
  assert.equal(percentFraction(shown, 'chest', '43.2'), 0.43214);
  assert.equal(percentFraction(shown, 'chest', '62,5'), 0.625);
  assert.equal(percentFraction(shown, 'chest', '43.20'), 43.2 / 100, 'A typed zero asks for the rounded number');
  assert.equal(percentFraction(shown, 'sleeve', '43.2'), 43.2 / 100, 'Another field keeps its own texts');
  assert.equal(percentFraction(shown, 'chest', '43.2.1'), null);
});
