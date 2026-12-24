import assert from 'node:assert/strict';
import { test } from 'node:test';
import { homeProductsFromResponse } from '../../src/shared/merchant-home-source.ts';

const drafts = (...ids: string[]) => ({
  products: ids.map((id) => ({ id, title: 'Organic cotton T-shirt', imageUrl: null })),
  nextCursor: null,
});
test('Home only shows first-use onboarding when absence is established', () => {
  const catalog = (published?: boolean, storeHasProducts?: boolean) =>
    homeProductsFromResponse(drafts(), published, storeHasProducts).catalog;
  assert.equal(catalog(false, false), 'no-products');
  assert.equal(catalog(false, true), 'unconfigured');
  assert.equal(catalog(true), 'configured');
  assert.equal(catalog(undefined), 'unknown');
  assert.equal(catalog(false), 'unknown');
});

test('Home lists drafts, and says nothing about publication while that is unknown', () => {
  const result = homeProductsFromResponse(drafts('gid://shopify/Product/42'), undefined, undefined);
  assert.equal(result.catalog, 'configured');
  assert.equal(result.drafts[0]?.href, '/admin/products/42/config');
  assert.equal('hasPublishedProduct' in result, false);
  assert.equal(homeProductsFromResponse(drafts(), true, undefined).hasPublishedProduct, true);
  assert.throws(() => homeProductsFromResponse(drafts('other-shop-path'), false, false));
});

test('theme guidance asks to enable the one storefront embed and never treats unknown as absent', async () => {
  const { homeSetupFromTheme } = await import('../../src/shared/merchant-home-source.ts');
  assert.deepEqual(homeSetupFromTheme('available', true)?.tasks[0], {
    id: 'storefront',
    kind: 'storefront',
    reason: 'disabled',
    state: 'pending',
    action: { href: '/admin/settings/storefront' },
  });
  for (const status of ['unknown', 'unavailable'] as const)
    assert.deepEqual(homeSetupFromTheme(status, false)?.tasks[0], {
      id: 'storefront',
      kind: 'storefront',
      reason: 'check',
      state: 'unknown',
      action: { href: '/admin/settings/storefront' },
    });
  assert.equal(
    homeSetupFromTheme('active', true)?.tasks[0]?.kind,
    'test',
    'product preview is an invitation, never an automatically confirmed test',
  );
  assert.equal(homeSetupFromTheme('active', false), undefined);
});

test('retention loss stays recent history and never becomes an invented merchant task', async () => {
  const { homeOrdersFromResponse } = await import('../../src/shared/merchant-home-source.ts');
  const { createRichPurchasePreviewFixtures } = await import(
    '../../examples/admin/support/purchase-preview-fixtures.mts'
  );
  const { PurchaseListViewSchema } = await import('../../src/shared/purchase-presentation.ts');
  const list = PurchaseListViewSchema.parse(createRichPurchasePreviewFixtures()['/api/purchases/v1']);
  const now = Date.parse('2031-01-01T00:00:00Z');
  const result = homeOrdersFromResponse(list, now);
  assert.throws(
    () => homeOrdersFromResponse({ ...list, items: [], nextCursor: '10000000-0000-4000-8000-000000000101' }),
    'an empty incomplete page cannot establish absence',
  );
  assert.equal(result.items.length, 5);
  assert.equal(result.timeZone, list.timeZone ?? 'UTC');
  assert.equal(typeof result.items[0]?.itemCount, 'bigint');
  assert.equal(typeof result.items[0]?.orderCreatedAt, 'string');
  assert.equal('placedAt' in (result.items[0] ?? {}), false);
  assert.equal('label' in (result.items[0] ?? {}), false);
  assert.deepEqual(result.tasks, []);
  assert.ok(result.items.some((order) => order.status === 'expired'));
  assert.throws(
    () => homeOrdersFromResponse({ items: [], nextCursor: null }),
    'malformed response must not turn into empty orders',
  );
});

test('Home asks for no artwork for an order that was never matched to its design', async () => {
  const { homeOrdersFromResponse } = await import('../../src/shared/merchant-home-source.ts');
  const { createRichPurchasePreviewFixtures } = await import(
    '../../examples/admin/support/purchase-preview-fixtures.mts'
  );
  const { PurchaseListViewSchema } = await import('../../src/shared/purchase-presentation.ts');
  const list = PurchaseListViewSchema.parse(createRichPurchasePreviewFixtures()['/api/purchases/v1']);
  const unmatched = { ...list.items[0]!, cancelledAt: null, artworkState: 'PENDING_ARTWORK', lines: [], groups: [] };
  const status = (item: object) => homeOrdersFromResponse({ ...list, items: [item] }).items[0]?.status;
  assert.equal(status(unmatched), 'expired');
  assert.equal(status({ ...unmatched, beingMatched: true }), 'checking');
  const review = (item: object) => homeOrdersFromResponse({ ...list, items: [item] }).items[0]?.needsReview;
  const refused = { ...unmatched, exceptions: ['CHECKOUT_ENFORCEMENT_UNVERIFIED'] };
  assert.equal(review(refused), true);
  assert.equal(review({ ...refused, beingMatched: true }), undefined);
  assert.equal(review({ ...unmatched, exceptions: [] }), undefined);
});

test('Home names an order by the title its product was published with when the list has no line titles', async () => {
  const { homeOrdersFromResponse } = await import('../../src/shared/merchant-home-source.ts');
  const { createRichPurchasePreviewFixtures } = await import(
    '../../examples/admin/support/purchase-preview-fixtures.mts'
  );
  const { PurchaseListViewSchema } = await import('../../src/shared/purchase-presentation.ts');
  const list = PurchaseListViewSchema.parse(createRichPurchasePreviewFixtures()['/api/purchases/v1']);
  const order = list.items.find((item) => item.groups.length > 0);
  const group = order?.groups[0];
  const line = order?.lines.find((item) => item.productId === group?.productId);
  if (!order || !group || !line) throw new Error('Expected a fixture order with a design');
  const presentation = (title: string) => ({
    version: 'm5-presentation-v1' as const,
    labels: {},
    selectedSetup: {
      version: 'selected-product-setup-v1' as const,
      product: { id: group.productId, title, images: [], views: [], methods: [] },
      methodBindings: {},
    },
  });
  const titles = (change: Partial<typeof order>, title: string | null = null) =>
    homeOrdersFromResponse({ ...list, items: [{ ...order, lines: [{ ...line, title }], ...change }] }).items[0]
      ?.productTitles;
  const named = [{ ...group, presentation: presentation('Organic cotton T-shirt') }];
  assert.deepEqual(titles({ groups: named }), ['Organic cotton T-shirt']);
  assert.deepEqual(
    titles({ groups: [{ ...group, presentation: null }, ...named] }),
    ['Organic cotton T-shirt'],
    'an older design without a title does not hide the title of a later one',
  );
  assert.deepEqual(titles({ groups: named }, 'Shopify title'), ['Shopify title']);
  assert.deepEqual(
    titles({
      groups: named,
      lines: [
        { ...line, title: null },
        { ...line, title: null, productId: 'other' },
      ],
    }),
    ['Organic cotton T-shirt', null],
    'a product without a stored design never borrows another product title',
  );
  for (const groups of [
    [],
    [{ ...group, presentation: null }],
    [{ ...group, presentation: { version: 'm5-presentation-v1' as const, labels: {} } }],
    [{ ...group, presentation: presentation(' ') }],
  ])
    assert.deepEqual(titles({ groups }), [null], 'erased or missing data keeps the generic name');
});

test('Home uses exact whole-store aggregates and cannot present unavailable evidence as zero', async () => {
  const { homeStatisticsFromAggregate } = await import('../../src/shared/merchant-home-source.ts');
  const value = {
    version: 'purchase-statistics-v1',
    timeZone: 'Europe/Amsterdam',
    periodDays: 30,
    observedAt: '2026-11-05T12:00:00Z',
    available: true,
    series: [
      { day: '2026-11-05', orders: '3', items: '9007199254740993', productIds: ['a', 'b'] },
      { day: '2026-11-04', orders: '2', items: '7', productIds: ['a'] },
      { day: '2026-10-01', orders: '1', items: '5', productIds: ['c'] },
    ],
  };
  const result = homeStatisticsFromAggregate(value);
  assert.equal(result?.state, 'ready');
  if (result?.state !== 'ready') throw new Error('Expected complete aggregate');
  assert.equal(result.customizedOrders, 5);
  assert.equal(result.customizedItems, 9007199254741000n);
  assert.equal(result.productsOrdered, 2);
  assert.equal(result.previousPeriod?.customizedOrders, 1);
  assert.equal(result.series?.length, 30);
  assert.equal(homeStatisticsFromAggregate({ ...value, available: false }), undefined);
  assert.equal(
    homeStatisticsFromAggregate({ ...value, series: [{ ...value.series[0], orders: '9007199254740993' }] }),
    undefined,
  );
});

test('Home counts test orders and leaves out cancelled orders (owner, 18 November 2026)', async () => {
  const { homeStatisticsFromResponse } = await import('../../src/shared/merchant-home-source.ts');
  const { createRichPurchasePreviewFixtures } = await import(
    '../../examples/admin/support/purchase-preview-fixtures.mts'
  );
  const { PurchaseListViewSchema } = await import('../../src/shared/purchase-presentation.ts');
  const list = PurchaseListViewSchema.parse(createRichPurchasePreviewFixtures()['/api/purchases/v1']);
  const now = Date.parse('2026-11-18T12:00:00Z');
  const order = list.items[0];
  if (!order) throw new Error('Expected a fixture order');
  const at = (index: number, change: Partial<typeof order>) => ({
    ...order,
    purchaseId: `10000000-0000-4000-8000-00000000090${index}`,
    orderCreatedAt: '2026-11-17T12:00:00Z',
    cancelledAt: null,
    ...change,
  });
  const result = homeStatisticsFromResponse(
    {
      ...list,
      timeZone: 'UTC',
      nextCursor: null,
      items: [
        at(1, { isTest: false }),
        at(2, { isTest: true }),
        at(3, { isTest: null }),
        at(4, { cancelledAt: '2026-11-17T13:00:00Z' }),
      ],
    },
    now,
  );
  assert.equal(result?.state, 'ready');
  if (result?.state !== 'ready') throw new Error('Expected complete statistics');
  assert.equal(result.customizedOrders, 3, 'live, test and unknown-flag orders count; the cancelled one does not');
});

test('getting-started steps are observed from the published product, a fully connected theme and a recorded order', async () => {
  const { homeGuidanceWithObservedSteps, homeObservedGuidanceSteps } = await import(
    '../../src/shared/merchant-home-source.ts'
  );
  assert.deepEqual(homeObservedGuidanceSteps('active', true), ['product', 'storefront']);
  assert.deepEqual(homeObservedGuidanceSteps('active', false), ['storefront']);
  assert.deepEqual(homeObservedGuidanceSteps('available', true), ['product']);
  assert.deepEqual(homeObservedGuidanceSteps('unknown', false), []);
  // Owner decision, 18 November 2026: a recorded order (test orders included) proves the customization test.
  assert.deepEqual(homeObservedGuidanceSteps('active', true, true), ['product', 'storefront', 'test']);
  assert.deepEqual(homeObservedGuidanceSteps('unknown', false, true), ['test']);
  assert.deepEqual(homeGuidanceWithObservedSteps({ dismissed: false, completedSteps: ['test'] }, ['product']), {
    dismissed: false,
    completedSteps: ['product', 'test'],
    observedSteps: ['product'],
  });
});

test('the setup status is a strict database-only boolean', async () => {
  const { homeSetupStatusFromResponse } = await import('../../src/shared/merchant-home-source.ts');
  assert.deepEqual(
    homeSetupStatusFromResponse({ hasPublishedProduct: false, storePreparingUntil: '2026-12-13T17:14:27.000Z' }),
    { hasPublishedProduct: false, storePreparingUntil: '2026-12-13T17:14:27.000Z' },
  );
  for (const hasPublishedProduct of [true, false])
    assert.deepEqual(homeSetupStatusFromResponse({ hasPublishedProduct }), { hasPublishedProduct });
  const live = { hasPublishedProduct: true, firstPublishedAt: '2026-12-13T17:14:27.000Z' };
  assert.deepEqual(homeSetupStatusFromResponse(live), live);
  assert.throws(() => homeSetupStatusFromResponse({ hasPublishedProduct: 'yes' }));
  assert.throws(() => homeSetupStatusFromResponse({ hasPublishedProduct: true, extra: 1 }));
  for (const storePreparingUntil of [1, 'soon', '2026-12-13'])
    assert.throws(() => homeSetupStatusFromResponse({ hasPublishedProduct: false, storePreparingUntil }));
});

test('the first day is over 24 hours after the first product went live, never without that time', async () => {
  const { firstDayOver } = await import('../../src/shared/merchant-home-source.ts');
  const now = Date.parse('2026-12-24T12:00:00.000Z');
  assert.equal(firstDayOver('2026-12-23T11:00:00.000Z', now), true);
  assert.equal(firstDayOver('2026-12-23T12:00:00.000Z', now), false);
  assert.equal(firstDayOver('2026-12-24T11:00:00.000Z', now), false);
  assert.equal(firstDayOver(undefined, now), false);
});
