import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MethodDraftBindingSchema,
  placementProductSchema,
  VersionedMethodConfigurationSchema,
} from '@insignia/contracts';
import {
  applyMethodImport,
  bindNewProductCells,
  currentProductMethodReviews,
  followableMethodPrice,
  overrideProductPrice,
  reviewProductMethod,
} from '../../src/islands/selected-product-bindings.ts';
import { createPlacementDraft, placementDraftReducer } from '../../src/placement/placement-draft.mts';

const methodId = '11111111-1111-4111-8111-111111111111';
const product = placementProductSchema.parse({ id: '111', title: 'T-shirt', images: [], views: [], methods: [] });
const record = VersionedMethodConfigurationSchema.parse({
  currency: 'EUR',
  version: '1',
  configuration: {
    id: methodId,
    name: 'Print',
    explanation: 'Full colour',
    pricing: 'fixed',
    amount: '3.50',
    assignment: 'manual',
    productIds: ['111'],
    tags: [],
    tagMatch: 'any',
  },
});
const change = { methodIds: [methodId], sizes: [{ id: 'small', name: 'Small', widthPercent: '100', prices: {} }] };
const linked = () =>
  MethodDraftBindingSchema.parse({
    catalogMethodId: methodId,
    observedVersion: '1',
    name: { source: 'catalog', value: 'Print' },
    explanation: { source: 'catalog', value: 'Full colour' },
    translations: {},
    prices: {},
    review: null,
  });
test('only explicit new catalogue import inherits defaults; an existing equal-valued independent method stays independent', () => {
  const args = {
    bindings: {},
    product,
    placementId: 'chest',
    change,
    choices: [{ id: methodId, name: 'Print', pricing: 'fixed' as const, amount: '3.50' }],
    editedIds: [],
    editedCells: [],
    followed: [],
    catalog: [record],
    currency: 'EUR',
  };
  const bindings = applyMethodImport(args);
  assert.equal(bindings[methodId]?.prices.default?.source, 'catalog');
  assert.equal(bindings[methodId]?.prices['["chest","small"]']?.source, 'catalog');
  assert.deepEqual(applyMethodImport({ ...args, product: { ...product, methods: args.choices } }), {});
  assert.throws(() => applyMethodImport({ ...args, currency: 'USD' }));
});
test('equal-valued explicit price overrides survive undo with their provenance, without changing visible values', () => {
  const binding = MethodDraftBindingSchema.parse({
    catalogMethodId: methodId,
    observedVersion: '1',
    name: { source: 'catalog', value: 'Print' },
    explanation: { source: 'catalog', value: '' },
    translations: {},
    prices: { '["chest","small"]': { source: 'catalog', value: '3.50' } },
    review: null,
  });
  const initial = { product, bindings: { [methodId]: binding } };
  const next = { product, bindings: overrideProductPrice(initial.bindings, 'chest', 'small', methodId, '3.50') };
  const edited = placementDraftReducer(createPlacementDraft(initial), { type: 'edited', next });
  assert.equal(edited.current, next, 'A changed origin alone is a change');
  assert.equal(next.bindings[methodId]?.prices['["chest","small"]']?.source, 'product');
  assert.deepEqual(placementDraftReducer(edited, { type: 'undone' }).current, initial);
  const pending = {
    ...binding,
    review: { reason: 'deleted' as const, catalogVersion: '2', decision: 'pending' as const },
  };
  assert.equal(
    reviewProductMethod(product, { [methodId]: pending }, methodId, 'keep').bindings[methodId]?.review?.decision,
    'keep',
  );
});

test('the method price is followable only through a link to a library price in the shop currency', () => {
  const link = { ...linked(), prices: { default: { source: 'product' as const, value: '9.00' } } };
  const setup: typeof product = {
    ...product,
    methods: [{ id: methodId, name: 'Print', pricing: 'fixed', amount: '9.00' }],
  };
  const price = (bindings: Record<string, typeof link>, catalog = [record], currency = 'EUR', of = setup) =>
    followableMethodPrice(methodId, bindings, of, catalog, currency);
  assert.equal(price({ [methodId]: link }), '3.50');
  assert.equal(price({}, [record], 'EUR', product), '3.50', 'a method that Done will import');
  assert.equal(price({}), null, 'an independent copy has no link');
  assert.equal(price({ [methodId]: link }, []), null);
  assert.equal(price({ [methodId]: link }, [record], 'USD'), null);
  const unpriced = { ...record, configuration: { ...record.configuration, pricing: 'product' as const, amount: '' } };
  assert.equal(price({ [methodId]: link }, [unpriced]), null);
  const kept = { reason: 'deleted' as const, catalogVersion: '1', decision: 'keep' as const };
  assert.equal(price({ [methodId]: { ...link, review: kept } }), null);
});

test('using the method price for the whole method leaves no own price behind, also where the method is off', () => {
  const own = { source: 'product' as const, value: '9.00' };
  const prices = { default: own, '["chest","small"]': own, '["back","small"]': own };
  const bindings = applyMethodImport({
    bindings: { [methodId]: { ...linked(), prices } },
    product,
    placementId: 'chest',
    change,
    choices: [{ id: methodId, name: 'Print', pricing: 'fixed', amount: '3.50' }],
    editedIds: [methodId],
    editedCells: [],
    followed: [{ methodId }],
    catalog: [record],
    currency: 'EUR',
  });
  const follows = { source: 'catalog', value: '3.50' };
  assert.deepEqual(bindings[methodId]?.prices, {
    default: follows,
    '["chest","small"]': follows,
    '["back","small"]': follows,
  });
});

test('only an own price that one shown price hides is dropped', () => {
  const placed = (pricing: 'fixed' | 'product') =>
    placementProductSchema.parse({
      ...product,
      methods: [{ id: methodId, name: 'Print', pricing, amount: pricing === 'fixed' ? '3.50' : '' }],
      views: [
        {
          id: 'front',
          name: 'Front',
          imageUrl: 'https://cdn.shopify.com/front.jpg',
          imageWidth: 100,
          imageHeight: 100,
          placements: [
            {
              id: 'chest',
              name: 'Chest',
              rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
              widthCm: '10',
              heightCm: '10',
              methodIds: [methodId],
              logoLaterAllowed: false,
              customPlacementAllowed: false,
              sizes: [{ id: 'small', name: 'Small', widthPercent: '100', prices: { [methodId]: '8.00' } }],
            },
          ],
        },
      ],
    });
  const cell = '["chest","small"]';
  const own = { source: 'product' as const, value: '8.00' };
  const bindings = (source: 'catalog' | 'product') => ({
    [methodId]: { ...linked(), prices: { default: { source, value: '3.50' }, [cell]: own } },
  });
  const inherited = bindings('catalog');
  const shownOnce = bindNewProductCells(placed('fixed'), inherited);
  assert.deepEqual(shownOnce.bindings[methodId]?.prices[cell], { source: 'catalog', value: '3.50' });
  assert.deepEqual(inherited[methodId]?.prices[cell], own, 'Undo keeps the state before');
  // A price per size is shown, and one own price for the whole method already decides alone.
  for (const [pricing, source] of [
    ['product', 'catalog'],
    ['fixed', 'product'],
  ] as const) {
    const before = bindings(source);
    assert.equal(bindNewProductCells(placed(pricing), before).bindings, before);
  }
});

test('library methods need no assignment review; only a deletion asks keep/remove before save', () => {
  const original = MethodDraftBindingSchema.parse({
    catalogMethodId: methodId,
    observedVersion: '1',
    name: { source: 'catalog', value: 'Print' },
    explanation: { source: 'catalog', value: 'Full colour' },
    translations: {},
    prices: { default: { source: 'catalog', value: '3.50' } },
    review: null,
  });
  // A legacy tag rule the product does not match no longer limits availability.
  const tagged = VersionedMethodConfigurationSchema.parse({
    ...record,
    configuration: { ...record.configuration, assignment: 'tags', productIds: [], tags: ['shirts'], tagMatch: 'any' },
  });
  const bindings = { [methodId]: original };
  assert.equal(currentProductMethodReviews(bindings, [tagged]), bindings);
  // A stored legacy unassigned review resolves without touching prices or text.
  const legacy = {
    ...original,
    review: { reason: 'unassigned' as const, catalogVersion: '1', decision: 'pending' as const },
  };
  const resolved = currentProductMethodReviews({ [methodId]: legacy }, [tagged]);
  assert.equal(resolved[methodId]?.review, null);
  assert.deepEqual(resolved[methodId]?.prices, original.prices);
  assert.equal(legacy.review.decision, 'pending');
  // Deleting the library method still asks keep/remove.
  const deleted = currentProductMethodReviews(bindings, []);
  assert.equal(deleted[methodId]?.review?.reason, 'deleted');
  assert.equal(deleted[methodId]?.review?.decision, 'pending');
  const kept = reviewProductMethod(product, deleted, methodId, 'keep').bindings;
  assert.equal(currentProductMethodReviews(kept, [])[methodId]?.review?.decision, 'keep');
});

test('every library method is offered on every product, whatever its legacy assignment values', async () => {
  const { availablePlacementMethods } = await import('../../src/islands/selected-method-choices.ts');
  const other = placementProductSchema.parse({
    id: 'gid://shopify/Product/222',
    title: 'Cap',
    images: [],
    views: [],
    methods: [],
  });
  const unassigned = { ...record.configuration, productIds: [] };
  const tagged = {
    ...record.configuration,
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Embroidery',
    assignment: 'tags' as const,
    productIds: [],
    tags: ['shirts'],
  };
  assert.deepEqual(
    availablePlacementMethods(other, { methods: [unassigned, tagged] }).map((method) => method.name),
    ['Print', 'Embroidery'],
  );
  // Existing product snapshots still win over a library method of the same name.
  const withSnapshot = {
    ...other,
    methods: [{ id: 'local', name: 'print', pricing: 'product' as const, amount: '' }],
  };
  assert.deepEqual(
    availablePlacementMethods(withSnapshot, { methods: [unassigned, tagged] }).map((method) => method.id),
    ['local', tagged.id],
  );
});

test('an edit that returns to its starting value leaves no undo step, so undo reaches the change before it', () => {
  let draft = createPlacementDraft({ scale: '50' });
  for (const [scale, step] of [
    ['43.21', 1],
    ['60', 2],
    ['43.21', 2],
  ] as const) {
    draft = placementDraftReducer(draft, { type: 'edited', next: { scale }, step });
    assert.equal(draft.current.scale, scale);
  }
  assert.deepEqual(placementDraftReducer(draft, { type: 'undone' }).current, { scale: '50' });
});
