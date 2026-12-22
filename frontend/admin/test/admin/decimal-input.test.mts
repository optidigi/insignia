import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import {
  canonicalPriceText,
  currencyPrefix,
  formatPrice,
  parsePrice,
  priceProblem,
  shownPriceText,
  typedPriceText,
} from '../../src/methods/method-workflow-prices.mts';
import { priceProblemText } from '../../src/methods/price-problem.ts';
import {
  canonicalDecimalText,
  localizedDecimalText,
  parseDecimalNumber,
  percentFraction,
  rememberShownPercent,
} from '../../src/shared/decimal-input.mts';

const minor = (text: string, currency = 'EUR') => {
  const result = parsePrice(text, currency);
  return result.kind === 'valid' ? result.minor : null;
};

test('a comma or a dot is the same decimal separator for prices, exactly in minor units', () => {
  assert.equal(minor('7,5'), 750n);
  assert.equal(minor('7.5'), 750n);
  assert.equal(minor('12,50'), 1250n);
  assert.equal(minor(' 12.05 '), 1205n);
  assert.equal(minor('0'), 0n);
  assert.equal(minor('999999999,99'), 99_999_999_999n);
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
    '1000000000',
    '1000000000,00',
  ])
    assert.equal(minor(text), null, text);
});

test('a price takes exactly the decimals its currency has, and a wrong number of them is never rounded', () => {
  assert.equal(minor('1500', 'JPY'), 1500n);
  assert.equal(minor('150000', 'IDR'), 15_000_000n);
  assert.equal(minor('1,5', 'KWD'), 1500n);
  assert.equal(minor('0.005', 'KWD'), 5n);
  for (const [text, currency] of [
    ['1500.00', 'JPY'],
    ['7,5', 'JPY'],
    ['1.505', 'EUR'],
    ['1.5005', 'KWD'],
    ['100000000000', 'JPY'],
    ['5', 'XXX'],
  ] as const)
    assert.equal(minor(text, currency), null, `${text} ${currency}`);
  assert.equal(canonicalPriceText('1500', 'JPY'), '1500');
  assert.equal(canonicalPriceText('1500.00', 'JPY'), '1500.00', 'A price of another currency is not reinterpreted');
  assert.equal(canonicalPriceText('1,5', 'KWD'), '1.500');
  assert.equal(formatPrice(1500n, 'en', 'JPY'), '¥1,500');
  assert.equal(formatPrice(1500n, 'de', 'KWD').replace(/\s/g, ' '), '1,500 KWD');
  assert.equal(formatPrice(1_500_000n, 'nl', 'IDR').replace(/\s/g, ' '), 'IDR 15.000,00');
  assert.equal(localizedDecimalText('15000.00', 'nl', 'IDR'), '15000,00');
  assert.equal(currencyPrefix('USD', 'en'), '$');
  assert.equal(currencyPrefix('GBP', 'nl'), '£');
  assert.equal(currencyPrefix('KWD', 'en'), 'KWD');
});

test('canonical price text is exact two-decimal dot text, and invalid text is left for the error to show', () => {
  assert.equal(canonicalPriceText('7,5', 'EUR'), '7.50');
  assert.equal(canonicalPriceText('7.5', 'EUR'), '7.50');
  assert.equal(canonicalPriceText('12,50', 'EUR'), '12.50');
  assert.equal(canonicalPriceText('0', 'EUR'), '0.00');
  assert.equal(canonicalPriceText('1.234,5', 'EUR'), '1.234,5');
  assert.equal(canonicalPriceText('', 'EUR'), '');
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

test('with three decimals, a price that can mean two amounts is refused in every admin language', () => {
  for (const [locale, own, other] of [
    ['en', '.', ','],
    ['nl', ',', '.'],
    ['de', ',', '.'],
    ['fr', ',', '.'],
    ['es', ',', '.'],
    ['it', ',', '.'],
  ] as const)
    for (const currency of ['IQD', 'KWD']) {
      const name = `${currency} in ${locale}`;
      const typed = (text: string) => typedPriceText(text, currency, locale);
      assert.equal(typed(`1${own}500`), '1.500', name);
      assert.equal(typed(`1${other}5`), '1.500', name);
      assert.equal(typed('1500'), '1500.000', name);

      const refused = typed(`1${other}500`);
      assert.equal(minor(refused, currency), null, name);
      assert.equal(canonicalPriceText(refused, currency), refused, 'Saving never turns it into a price');
      assert.equal(shownPriceText(refused, currency, locale), `1${other}500`, 'The field keeps the typed text');
      const problem = priceProblem(refused, currency, locale);
      assert.deepEqual(
        problem,
        { kind: 'two-meanings', enteredPrice: `1${other}500`, formattedWhole: '1500', formattedDecimal: `1${own}500` },
        name,
      );
      const words = priceProblemText(refused, currency, { ...createAdminTranslator(locale), formatLocale: locale });
      for (const amount of [`1${other}500`, '1500', `1${own}500`]) assert.ok(words?.includes(amount), words);
      assert.equal(minor(typed('1500'), currency), 1_500_000n);

      // With the app's own separator it has one meaning, but it can still be no price.
      for (const text of [`100000000${own}000`, `01${own}500`]) {
        assert.equal(minor(typed(text), currency), null, name);
        assert.equal(shownPriceText(typed(text), currency, locale), text, 'The field keeps the typed text');
      }

      // What the field shows for a stored price is never refused when it is typed again.
      for (const stored of ['0.005', '1.500', '1500.000'])
        assert.equal(typed(shownPriceText(stored, currency, locale)), stored, name);
    }
  assert.equal(typedPriceText('1,500', 'USD', 'en'), '1,500', 'Two decimals: too many digits, as before');
  assert.equal(priceProblem('1,500', 'USD', 'en')?.kind, 'range');
});

test('the highest price a message names can be typed as it is written', () => {
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'])
    for (const [currency, kind] of [
      ['EUR', 'range'],
      ['JPY', 'whole-range'],
      ['KWD', 'range'],
    ] as const) {
      const problem = priceProblem('abc', currency, locale);
      assert.ok(problem && problem.kind !== 'two-meanings');
      assert.equal(problem.kind, kind);
      const words = priceProblemText('abc', currency, { ...createAdminTranslator(locale), formatLocale: locale });
      assert.ok(words?.includes(problem.formattedMaximum), words);
      assert.equal(minor(typedPriceText(problem.formattedMaximum, currency, locale), currency), 99_999_999_999n);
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
