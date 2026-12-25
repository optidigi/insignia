import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { type CustomizationGroup, type PublishedConfig, priceProposal } from '../../../packages/domain/dist/index.js';
import type { DesiredGroup, QuoteProposal } from '../src/buyer.ts';
import { cartLabel, keptLabel, labelledBuckets } from '../src/cart-label.ts';
import { LABEL, shownLabel } from '../src/cart-line.ts';
import { v3Carrier } from './support.mts';

const bytes = (label: string | undefined) => Buffer.byteLength(JSON.stringify(label)) - 2;

test('a label names the placements the shopper chose', () => {
  assert.equal(cartLabel('Customized', ['Front', 'Left chest']), 'Customized: Front, Left chest');
  assert.equal(cartLabel('Personnalisé', [' Manche\n gauche\u0000 ']), 'Personnalisé: Manche gauche');
  assert.equal(cartLabel('Customized', []), undefined);
  assert.equal(cartLabel('Customized', [' \u0007']), undefined);
  assert.equal(cartLabel(' ', ['Front']), undefined);
  assert.equal(cartLabel('x'.repeat(200), ['Front']), undefined);
});

test('a label never exceeds what Transform copies: later names are counted, one long name is cut', () => {
  const many = cartLabel(
    'Customized',
    Array.from({ length: 30 }, (_, index) => `Placement ${index + 1}`),
  );
  assert.match(many ?? '', /^Customized: Placement 1, .*Placement 7 and 23 more$/);
  for (const name of ['x'.repeat(256), '"'.repeat(256), '左胸'.repeat(100), '👕'.repeat(100)]) {
    const cut = cartLabel('Customized', [name, 'Back']);
    assert.match(cut ?? '', /^Customized: .+… and 1 more$/u);
    assert.ok(bytes(cut) <= 120 && bytes(cut) > 110, `${bytes(cut)}`);
    assert.doesNotMatch(cut ?? '', /\p{Cs}/u, 'no half character');
  }
  assert.match(cartLabel('Customized', ['👩‍🚀'.repeat(100)]) ?? '', /^Customized: (👩‍🚀)+…$/u, 'no half emoji');
});

test('in each language the count is in words, fits, and is shown by checkout', () => {
  for (const locale of ['en.default', 'nl', 'de', 'fr', 'es', 'it']) {
    const file = new URL(`../../../extensions/insignia-theme/locales/${locale}.json`, import.meta.url);
    const { line_label, line_more } = JSON.parse(readFileSync(file, 'utf8')).insignia.cart_review;
    const label = cartLabel(line_label, ['a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50)], line_more);
    assert.equal(label, `${line_label}: ${'a'.repeat(50)} ${line_more.replace('[count]', '2')}`);
    assert.equal(shownLabel({ properties: { [LABEL]: label } }), label);
  }
});

test('a label found in the cart is written again only when it is a short text', () => {
  assert.equal(keptLabel('Customized: Front'), 'Customized: Front');
  for (const odd of [undefined, null, 1, true, '', 'x'.repeat(121)]) assert.equal(keptLabel(odd), undefined);
});

test('the cart shows a label only when checkout would show it too', () => {
  const shown = (label: unknown) => shownLabel({ properties: { [LABEL]: label } });
  for (const label of [
    'Customized: Front, Left chest and 2 more',
    'Personnalisé: Manche gauche',
    'Customized: <b>Front</b>',
    'Customized: Front: large',
    cartLabel('Customized', ['👩‍🚀'.repeat(100)]),
  ])
    assert.equal(shown(label), label);
  // The same odd values as in crates/cart-transform/src/main.rs.
  for (const odd of [
    undefined,
    null,
    1,
    {},
    ['Customized: Front'],
    '',
    'Front',
    'Customized:Front',
    ': Front',
    ' : Front',
    'Customized:  ',
    '_insignia_ref_v3: AAAA',
    ' _hidden: Front',
    'Customized: Front\nBack',
    'Customized: Front\u0000',
    'Customized: Front\u0085',
    `K: ${'é'.repeat(59)}`,
    `K: ${'"'.repeat(59)}`,
    'x: y'.repeat(5000),
  ])
    assert.equal(shown(odd), undefined, JSON.stringify(odd)?.slice(0, 40));
  assert.equal(shownLabel({}), undefined);
});

const group = (productId: string, placements: string[], variants: string[]): DesiredGroup => ({
  productId,
  configRevisionId: 'revision',
  revisionContentHash: 'a'.repeat(64),
  design: {
    placements: placements.map((placementId) => ({
      placementId,
      methodId: 'print',
      stepId: 'small',
      artwork: { kind: 'deferred', intentId: placementId },
    })),
    options: [],
  },
  variants: variants.map((variantId) => ({ variantId, quantity: 1 })),
});
const proposal = (groups: (DesiredGroup | undefined)[]) =>
  ({ groups: groups.map((selection) => ({ productId: '11', selection })) }) as unknown as QuoteProposal;
const buckets = (...variants: string[]) =>
  variants.map((variantId, index) => ({
    variantId,
    quantity: 1,
    properties: { _insignia_line_v3: v3Carrier(variantId, index + 1) },
  }));
const names = new Map([
  [
    '11',
    [
      { id: 'front', label: 'Front' },
      { id: 'back', label: 'Back' },
    ],
  ],
  ['12', [{ id: 'front', label: 'Lid' }]],
]);
const labels = (result: { properties: Record<string, string> }[]) => result.map(({ properties }) => properties[LABEL]);

test('each signed line gets its own design placements, in the order the shopper sees them', () => {
  const quoted = proposal([group('11', ['back', 'front'], ['1', '2']), group('12', ['front'], ['3'])]);
  const signed = buckets('1', '2', '3');
  const result = labelledBuckets(signed, quoted, names, 'Customized');
  assert.deepEqual(labels(result), ['Customized: Front, Back', 'Customized: Front, Back', 'Customized: Lid']);
  assert.deepEqual(labels(signed), [undefined, undefined, undefined], 'the accepted answer itself is unchanged');
  // Two designs on one variant: the order decides.
  const same = proposal([group('11', ['front'], ['1']), group('11', ['back'], ['1'])]);
  assert.deepEqual(labels(labelledBuckets(buckets('1', '1'), same, names, 'Customized')), [
    'Customized: Front',
    'Customized: Back',
  ]);
});

/** What the server answers: the real pricing's groups as the proposal and its lines as the signed buckets. */
function priced(designs: { product: string; placement: string; variants: [string, number][] }[]) {
  const setup = { id: 'setup', role: 'setup', scope: { kind: 'general' } } as const;
  const configs = [...new Set(designs.map(({ product }) => product))].map(
    (productId): PublishedConfig => ({
      version: 'm2-published-config-v1',
      shopId: 'shop',
      productId,
      revisionId: 'revision',
      revisionContentHash: 'a'.repeat(64),
      shopCurrency: 'EUR',
      methods: [{ id: 'print' }],
      placements: ['front', 'back'].map((id) => ({
        id,
        allowedMethodIds: ['print'],
        allowedStepIds: ['small'],
        logoLaterAllowed: true,
      })),
      productionOptions: [],
      pricingRules: [{ ...setup, rate: { kind: 'fixed', amount: { shopDecimal: '5.00', presentmentOverrides: [] } } }],
    }),
  );
  const groups = designs.map(
    ({ product, placement, variants }): CustomizationGroup => ({
      ...group(product, [placement], []),
      version: 'm2-customization-group-v1',
      shopId: 'shop',
      variants: variants.map(([variantId, quantity]) => ({ variantId, quantity })),
    }),
  );
  const bases = new Map(
    groups.flatMap(({ productId, variants }) =>
      variants.map(({ variantId }) => [
        variantId,
        { shopId: 'shop', productId, variantId, currency: 'EUR', minor: '2000', contextId: 'market' },
      ]),
    ),
  );
  const economics = priceProposal({
    shopId: 'shop',
    groups,
    configs,
    bases: [...bases.values()],
    currency: { version: 'm2-currency-resolution-v1', presentmentCurrency: 'EUR', exponents: { EUR: 2 } },
    effectiveAt: '2026-12-22T12:00:00.000Z',
    marketContext: 'NL',
    roundingPolicy: 'm2-half-even-v1',
  });
  return {
    proposal: proposal(
      economics.groups.map(({ canonicalIdentity, productId, variants }) => {
        return {
          ...group(productId, [canonicalIdentity.includes('back') ? 'back' : 'front'], []),
          variants: variants.map(({ variantId, quantity }) => ({ variantId, quantity })),
        };
      }),
    ),
    signed: economics.lines.map(({ variantId, quantity }, index) => ({
      variantId,
      quantity,
      properties: { _insignia_line_v3: v3Carrier(variantId, index + 1) },
    })),
    /** The placement that pricing itself put on each line. */
    expected: economics.lines.map(({ canonicalIdentity, productId }) =>
      productId === '12' ? 'Customized: Lid' : `Customized: ${canonicalIdentity.includes('back') ? 'Back' : 'Front'}`,
    ),
    prices: economics.lines.map(({ quantity, unitPriceMinor }) => `${quantity} x ${unitPriceMinor}`),
  };
}

test('a variant that pricing splits over two lines is labelled on both', () => {
  const shirts = { product: '11', placement: 'front', variants: [['1', 3]] as [string, number][] };
  const one = priced([shirts]);
  assert.deepEqual(one.prices, ['2 x 2167', '1 x 2166']);
  assert.deepEqual(labels(labelledBuckets(one.signed, one.proposal, names, 'Customized')), [
    'Customized: Front',
    'Customized: Front',
  ]);

  const two = priced([shirts, { product: '12', placement: 'front', variants: [['3', 1]] }]);
  assert.equal(two.signed.length, 3);
  assert.deepEqual(labels(labelledBuckets(two.signed, two.proposal, names, 'Customized')), two.expected);
  assert.equal(new Set(two.expected).size, 2);

  // Quantities that don't add up name nothing, also not on the lines that did match.
  for (const quantity of [1, 2]) {
    const changed = one.signed.map((bucket) => ({ ...bucket, quantity }));
    assert.deepEqual(labelledBuckets(changed, one.proposal, names, 'Customized'), changed);
  }
});

test('one variant in two designs keeps each design with its own lines', () => {
  for (const [front, back] of [
    [3, 3],
    [3, 2],
    [1, 3],
    [7, 3],
  ] as const) {
    const both = priced([
      { product: '11', placement: 'front', variants: [['1', front]] },
      { product: '11', placement: 'back', variants: [['1', back]] },
    ]);
    assert.ok(both.signed.length > 2, 'at least one design is split');
    assert.deepEqual(labels(labelledBuckets(both.signed, both.proposal, names, 'Customized')), both.expected);
  }
});

test('lines that do not match the reviewed proposal, or have no known placement, stay unlabelled', () => {
  const one = group('11', ['front'], ['1']);
  for (const [signed, quoted] of [
    [buckets('1'), undefined],
    [buckets('1'), proposal([undefined])],
    [buckets('2'), proposal([one])],
    [buckets('1', '1'), proposal([one])],
    [buckets('1'), proposal([group('99', ['front'], ['1'])])],
    [buckets('1'), proposal([group('11', ['gone'], ['1'])])],
  ] as const)
    assert.deepEqual(labelledBuckets(signed, quoted, names, 'Customized'), signed);
});
