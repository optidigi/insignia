import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesiredGroup, QuoteProposal } from '../src/buyer.ts';
import { cartLabel, keptLabel, LABEL, labelledBuckets } from '../src/cart-label.ts';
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
  assert.match(many ?? '', /^Customized: Placement 1, .*Placement 8 \+22$/);
  for (const name of ['x'.repeat(256), '"'.repeat(256), '左胸'.repeat(100), '👕'.repeat(100)]) {
    const cut = cartLabel('Customized', [name, 'Back']);
    assert.match(cut ?? '', /^Customized: .+… \+1$/u);
    assert.ok(bytes(cut) <= 120 && bytes(cut) > 110, `${bytes(cut)}`);
    assert.doesNotMatch(cut ?? '', /\p{Cs}/u, 'no half character');
  }
});

test('a label found in the cart is written again only when it is a short text', () => {
  assert.equal(keptLabel('Customized: Front'), 'Customized: Front');
  for (const odd of [undefined, null, 1, true, '', 'x'.repeat(121)]) assert.equal(keptLabel(odd), undefined);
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
