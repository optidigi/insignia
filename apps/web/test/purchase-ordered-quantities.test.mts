import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { AcceptedQuote, QuoteRequest } from '@insignia/application';
import { PurchaseViewSchema } from '@insignia/contracts';
import type { PurchaseRecord } from '@insignia/database';
import {
  type CustomizationGroup,
  normalizeCustomizationGroups,
  type PricingRule,
  type PublishedConfig,
  priceProposal,
} from '@insignia/domain';
import { handlePurchaseRequest } from '../src/server/purchase/http.ts';
import { createPurchaseServices } from '../src/server/purchase/service.ts';
import { actorFixture, coreFixture, purchaseRecord, required } from './http-fixtures.mts';

type Binding = PurchaseRecord['bindings'][number];
type StoredLine = Binding['lines'][number];

import { assertProductionSheetAvailable } from '../../../frontend/admin/src/shared/production-sheet.ts';

const actor = actorFixture({
  tenantShopId: 'shop',
  canReadOrders: true,
  canReadArtwork: true,
  canUploadArtwork: true,
});
const hash = 'a'.repeat(64);
const later = '2099-01-01T00:00:00.000Z';

/** The purchase repository keeps economics without artwork-linked identity digests. */
function stored(quote: Pick<AcceptedQuote, 'economics' | 'physicalGroups'>): unknown {
  const strip = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(strip)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([key]) => key !== 'canonicalIdentitySha256' && key !== 'revisionContentHash')
              .map(([key, entry]) => [key, strip(entry)]),
          )
        : value;
  return {
    version: 'm8-purchase-economics-v1',
    economics: strip(quote.economics),
    physicalGroups: quote.physicalGroups.map(({ productId, configRevisionId, variants }) => ({
      productId,
      configRevisionId,
      variants,
    })),
  };
}

function config(productId: string): PublishedConfig {
  const setup: PricingRule = {
    id: 'setup',
    role: 'setup',
    scope: { kind: 'general' },
    rate: { kind: 'fixed', amount: { shopDecimal: '10.00', presentmentOverrides: [] } },
  };
  return {
    version: 'm2-published-config-v1',
    shopId: 'shop',
    productId,
    revisionId: `${productId}-r1`,
    revisionContentHash: hash,
    shopCurrency: 'EUR',
    methods: [{ id: 'embroidery' }],
    placements: [
      { id: 'front', allowedMethodIds: ['embroidery'], allowedStepIds: ['small'], logoLaterAllowed: true },
      { id: 'back', allowedMethodIds: ['embroidery'], allowedStepIds: ['small'], logoLaterAllowed: true },
    ],
    productionOptions: [],
    pricingRules: [setup],
  };
}
function design(
  productId: string,
  placementId: string,
  artwork: string,
  variants: { variantId: string; quantity: number }[],
): CustomizationGroup {
  return {
    version: 'm2-customization-group-v1',
    shopId: 'shop',
    productId,
    configRevisionId: `${productId}-r1`,
    revisionContentHash: hash,
    design: {
      placements: [
        { placementId, methodId: 'embroidery', stepId: 'small', artwork: { kind: 'revision', revisionId: artwork } },
      ],
      options: [],
    },
    variants,
  };
}

/** Real pricing engine output for a representative multi-design v2 offer, stored as reconciliation stores it. */
function pricedBinding() {
  // Two different designs share product and variant, and setup remainders split variants into bucket lines.
  const groups = [
    design('shirt', 'front', '11111111-1111-4111-8111-111111111111', [
      { variantId: 'm', quantity: 3 },
      { variantId: 'l', quantity: 4 },
    ]),
    design('shirt', 'back', '22222222-2222-4222-8222-222222222222', [{ variantId: 'm', quantity: 6 }]),
    design('cap', 'front', '33333333-3333-4333-8333-333333333333', [{ variantId: 'one', quantity: 7 }]),
  ];
  const configs = [config('shirt'), config('cap')];
  const economics = priceProposal({
    shopId: 'shop',
    groups,
    configs,
    bases: groups
      .flatMap((group) =>
        group.variants.map((variant) => ({
          shopId: 'shop',
          productId: group.productId,
          variantId: variant.variantId,
          currency: 'EUR',
          minor: '2000',
          contextId: 'market',
        })),
      )
      .filter(
        (base, index, all) =>
          all.findIndex((other) => other.productId === base.productId && other.variantId === base.variantId) === index,
      ),
    currency: { version: 'm2-currency-resolution-v1', presentmentCurrency: 'EUR', exponents: { EUR: 2 } },
    effectiveAt: '2026-10-01T10:00:00.000Z',
    marketContext: 'DE',
    roundingPolicy: 'm2-half-even-v1',
  });
  const normalized = normalizeCustomizationGroups(groups, configs);
  const request: QuoteRequest = {
    shopId: 'shop',
    installationGeneration: '1',
    idempotencyKey: 'key',
    country: 'DE',
    marketId: '1',
    groups: normalized.map(({ canonicalIdentity: _identity, ...group }) => ({ group })),
    capacity: { ordinaryLineCount: 0, inputBytes: 1 },
  };
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const quote = {
    economics: {
      ...economics,
      version: 'm4-quote-economics-v1' as const,
      groups: economics.groups.map(({ canonicalIdentity, ...group }) => ({
        ...group,
        canonicalIdentitySha256: digest(canonicalIdentity),
      })),
      lines: economics.lines.map(({ canonicalIdentity, ...line }) => ({
        ...line,
        canonicalIdentitySha256: digest(canonicalIdentity),
      })),
    },
    physicalGroups: normalized.map((group) => ({
      productId: group.productId,
      configRevisionId: group.configRevisionId,
      revisionContentHash: group.revisionContentHash,
      canonicalIdentitySha256: digest(group.canonicalIdentity),
      variants: group.variants,
    })),
  };
  return { request, quote, revisionIds: configs.map((entry) => entry.revisionId) };
}

/** The committed real accepted-quote fixture: one design, one variant split into two signed bucket lines. */
function fixtureBinding() {
  const fixture = JSON.parse(
    readFileSync(
      new URL('../../../packages/cart-authorization/fixtures/accepted-quote-example.json', import.meta.url),
      'utf8',
    ),
  ) as { quote: AcceptedQuote };
  const quote = fixture.quote;
  const accepted = required(quote.physicalGroups[0]);
  const request: QuoteRequest = {
    shopId: quote.shopId,
    installationGeneration: quote.installationGeneration,
    idempotencyKey: 'key',
    country: quote.country,
    marketId: quote.marketId,
    groups: [
      {
        group: {
          version: 'm2-customization-group-v1',
          shopId: quote.shopId,
          productId: accepted.productId,
          configRevisionId: accepted.configRevisionId,
          revisionContentHash: accepted.revisionContentHash,
          design: {
            placements: [
              {
                placementId: 'front',
                methodId: 'embroidery',
                stepId: 'small',
                artwork: { kind: 'revision', revisionId: '44444444-4444-4444-8444-444444444444' },
              },
            ],
            options: [],
          },
          variants: [...accepted.variants],
        },
      },
    ],
    capacity: { ordinaryLineCount: 0, inputBytes: 1 },
  };
  return { request, quote, revisionIds: [accepted.configRevisionId] };
}

function binding(
  source: ReturnType<typeof pricedBinding> | ReturnType<typeof fixtureBinding>,
  lines: readonly StoredLine[],
): Binding {
  return {
    quoteId: 'quote',
    authorizationSetId: 'set',
    economics: stored(source.quote),
    lines,
    designPayload: {
      version: 'm8-purchase-design-v1',
      request: source.request,
      collectedAt: '2026-10-01T10:00:00.000Z',
      revisions: source.revisionIds.map((revisionId) => ({
        revisionId,
        published: null,
        geometry: null,
        presentation: null,
      })),
    },
    payloadCollectedAt: '2026-10-01T00:00:00Z',
    payloadExpiresAt: later,
    erasedAt: null,
    installationEndedAt: null,
    erasedForCustomer: false,
  };
}
/** A whole-set v2 order: exactly one order line per signed economics line, at the accepted quantity. */
function wholeSet(source: ReturnType<typeof pricedBinding> | ReturnType<typeof fixtureBinding>): StoredLine[] {
  return source.quote.economics.lines.map((line) => ({
    orderLineId: `gid://shopify/LineItem/${line.lineIndex + 1}`,
    lineIndex: line.lineIndex,
    productId: line.productId,
    variantId: line.variantId,
    quantity: line.quantity,
    unitPriceMinor: line.unitPriceMinor,
  }));
}
type Live = NonNullable<Parameters<typeof createPurchaseServices>[0]['orderPresentation']>;
/** `live` is Shopify's answer; without one the read failed. */
async function view(bindings: Binding[], overrides: Partial<PurchaseRecord> = {}, live?: Live) {
  const record = purchaseRecord({ shopId: 'shop', bindings, ...overrides });
  const services = createPurchaseServices({
    core: coreFixture({
      purchases: {
        get: async () => record,
        // Artwork authorization is outside this projection; the current asset ID is still reported.
        getAuthorizedArtwork: async () => null,
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    ...(live && { orderPresentation: live }),
  });
  return required(await services.get(actor, record.purchaseId));
}

test('only a page that asks gets the pixels of each current file, and a vector file has none', async () => {
  const source = pricedBinding();
  const record = purchaseRecord({ shopId: 'shop', bindings: [binding(source, wholeSet(source))] });
  const manifests: Record<string, object> = {
    '11111111-1111-4111-8111-111111111111': { mimeType: 'image/png', width: 180, height: 120 },
    '22222222-2222-4222-8222-222222222222': { mimeType: 'image/svg+xml', width: 180, height: 120 },
    // A record from before the size was kept.
    '33333333-3333-4333-8333-333333333333': { mimeType: 'image/jpeg' },
  };
  const services = createPurchaseServices({
    core: coreFixture({
      purchases: {
        get: async () => record,
        getAuthorizedArtwork: async (_scope, { assetId }) =>
          ({ expiresAt: new Date(later), manifest: manifests[assetId] }) as never,
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
  });
  const read = async (query: string) => {
    const response = await handlePurchaseRequest(
      new Request(`https://insignia.example/api/purchases/v1/${record.purchaseId}${query}`, {
        headers: { Authorization: 'Bearer token' },
      }),
      services,
      record.purchaseId,
    );
    assert.equal(response.status, 200);
    const order = PurchaseViewSchema.parse(await response.json());
    return order.groups.flatMap(({ placements }) => placements);
  };
  // Pages from before this refuse an answer with a field they don't know.
  for (const query of ['', '?note=1'])
    assert.ok(
      (await read(query)).every((placement) => !('pixels' in placement)),
      query,
    );
  for (const query of ['?pixels=1', '?note=1&pixels=1'])
    assert.deepEqual(
      Object.fromEntries((await read(query)).map(({ currentAssetId, pixels }) => [currentAssetId?.[0], pixels])),
      { 1: { width: 180, height: 120 }, 2: undefined, 3: undefined },
    );
});
test('the order says what stands between its items and its total, only when Shopify’s amounts add up to it', async () => {
  const source = pricedBinding();
  const bindings = [binding(source, wholeSet(source))];
  const { currency } = purchaseRecord({ shopId: 'shop', bindings });
  const charged = {
    currency,
    lines: [
      { unitPrice: '30.0', quantity: 3 },
      { unitPrice: '2.5', quantity: 1 },
    ],
    discount: '10.0',
    shipping: '5.95',
    tax: '18.06' as string | null,
  };
  const read = async (originalTotalMinor: string, changed: Partial<typeof charged> = {}) =>
    (
      await view(bindings, { originalTotalMinor }, async () => ({
        orderName: '#1001',
        edited: false,
        editedAt: null,
        lines: [],
        charged: { ...charged, ...changed },
      }))
    ).charged;
  const amounts = { itemsMinor: '9250', discountMinor: '1000', shippingMinor: '595' };
  assert.deepEqual(await read('10651'), { ...amounts, taxMinor: '1806' });
  assert.deepEqual(await read('8845', { tax: null }), amounts);
  // A tip, duties or rounding: Shopify's total is then another one.
  assert.equal(await read('10650'), undefined);
  assert.equal(await read('10651', { currency: 'XXX' }), undefined);
});
/** What the merchant view showed before ordered lines became the source: every accepted design and vector. */
function acceptedProjection(request: QuoteRequest) {
  return request.groups.map(({ group }, index) => ({
    index,
    productId: group.productId,
    configRevisionId: group.configRevisionId,
    variants: group.variants,
  }));
}
const projection = (groups: Awaited<ReturnType<typeof view>>['groups']) =>
  groups.map(({ index, productId, configRevisionId, variants }) => ({ index, productId, configRevisionId, variants }));

test('whole-set v2 orders show exactly the accepted designs and quantities', async () => {
  for (const source of [pricedBinding(), fixtureBinding()]) {
    const lines = wholeSet(source);
    assert.ok(
      lines.length > source.request.groups.reduce((sum, { group }) => sum + group.variants.length, 0),
      'fixture must include setup-remainder bucket lines',
    );
    const result = await view([binding(source, lines)]);
    assert.deepEqual(projection(result.groups), acceptedProjection(source.request));
    assert.deepEqual(
      result.lines.map((line) => line.orderLineId),
      lines.map((line) => line.orderLineId),
    );
  }
});

test('ordered quantities, not accepted quantities, drive design vectors and omit unordered designs', async () => {
  const source = pricedBinding();
  const all = wholeSet(source);
  const economics = source.quote.economics.lines;
  // Order one shirt/m line at a different quantity and the cap at quantity 1 per line; the other shirt design
  // (same product and variant) is absent.
  const firstShirtM = required(economics.find((line) => line.productId === 'shirt' && line.variantId === 'm'));
  const cap = economics.filter((line) => line.productId === 'cap');
  const lines = [
    { ...required(all[firstShirtM.lineIndex]), quantity: 9 },
    ...cap.map((line) => ({ ...required(all[line.lineIndex]), quantity: 1 })),
  ];
  const positions = source.request.groups.map(({ group }) => group.productId);
  const capIndex = positions.indexOf('cap');
  // Designs are priced in stored request order, so the first shirt/m economics line belongs to the first shirt design.
  const orderedShirt = positions.indexOf('shirt');
  const unorderedShirt = positions.lastIndexOf('shirt');
  assert.notEqual(orderedShirt, unorderedShirt);
  const deferredEvent = {
    eventId: 'event',
    version: 1,
    kind: 'ATTACH' as const,
    groupIndex: capIndex,
    placementId: 'front',
    assetId: '55555555-5555-4555-8555-555555555555',
    expiresAt: later,
    erasedAt: null,
  };
  const result = await view([binding(source, lines)], { artworkEvents: [deferredEvent], artworkVersion: 1 });
  const accepted = acceptedProjection(source.request);
  assert.deepEqual(
    projection(result.groups),
    [
      { ...required(accepted[orderedShirt]), variants: [{ variantId: 'm', quantity: 9 }] },
      { ...required(accepted[capIndex]), variants: [{ variantId: 'one', quantity: cap.length }] },
    ].sort((a, b) => a.index - b.index),
  );
  assert.equal(
    result.groups.some((group) => group.index === unorderedShirt),
    false,
  );
  const shownCap = required(result.groups.find((group) => group.index === capIndex));
  // Group indices remain the signed design positions that artwork events key on.
  assert.equal(required(shownCap.placements[0]).currentAssetId, deferredEvent.assetId);
  // Production completeness: design vectors now equal the order lines product/variant totals.
  const total = (entries: { variantId: string; quantity: number }[]) =>
    entries.reduce((sum, entry) => sum + entry.quantity, 0);
  assert.equal(total(result.groups.flatMap((group) => group.variants)), total(result.lines));
});

test('a bucket-split variant ordered partially sums its ordered lines', async () => {
  const source = fixtureBinding();
  const [first] = wholeSet(source);
  const result = await view([binding(source, [{ ...required(first), quantity: 5 }])]);
  assert.deepEqual(
    projection(result.groups).map((group) => group.variants),
    [[{ variantId: required(required(source.request.groups[0]).group.variants[0]).variantId, quantity: 5 }]],
  );
});

test('refunds and order lines remain the observed Shopify facts while design vectors follow ordered lines', async () => {
  const source = pricedBinding();
  const lines = wholeSet(source);
  const refunds = [
    {
      refundId: 'gid://shopify/Refund/1',
      occurredAt: '2026-10-02T10:00:00.000Z',
      currency: 'EUR',
      amountMinor: '100',
      lines: [{ lineId: required(lines[0]).orderLineId, quantity: 1, amountMinor: '100' }],
    },
  ];
  const result = await view([binding(source, lines)], { refunds, currency: 'EUR' });
  assert.deepEqual(result.refunds, refunds);
  assert.deepEqual(
    result.lines.map(({ quantity }) => quantity),
    lines.map(({ quantity }) => quantity),
  );
  const ordered = result.groups.map((group) => ({
    ...group,
    variants: group.variants.map(({ variantId, quantity }) => ({ variantId, quantity })),
  }));
  assert.deepEqual(projection(ordered), acceptedProjection(source.request));
});

test('each line and the design it belongs to say how many refunds took off, never more than were ordered', async () => {
  const source = pricedBinding();
  const lines = wholeSet(source);
  const first = required(lines[0]);
  const last = required(lines.at(-1));
  const refund = (refundId: string, refunded: [StoredLine, number][]) => ({
    refundId,
    occurredAt: '2026-10-02T10:00:00.000Z',
    currency: 'EUR',
    amountMinor: '100',
    lines: refunded.map(([line, quantity]) => ({ lineId: line.orderLineId, quantity, amountMinor: '0' })),
  });
  const result = await view([binding(source, lines)], {
    currency: 'EUR',
    refunds: [
      // An amount-only refund counts no item.
      refund('gid://shopify/Refund/1', [
        [first, 1],
        [required(lines[1]), 0],
      ]),
      refund('gid://shopify/Refund/2', [[last, last.quantity + 5]]),
    ],
  });
  assert.deepEqual(
    result.lines.flatMap(({ orderLineId, refundedQuantity }) =>
      refundedQuantity === undefined ? [] : [[orderLineId, refundedQuantity]],
    ),
    [
      [first.orderLineId, 1],
      [last.orderLineId, last.quantity],
    ],
  );
  // The same shirt variant is in two designs; only the one that owns the refunded line counts it.
  assert.deepEqual(
    result.groups.flatMap(({ index, variants }) =>
      variants.flatMap(({ variantId, refundedQuantity }) =>
        refundedQuantity === undefined ? [] : [[index, variantId, refundedQuantity]],
      ),
    ),
    [
      [0, first.variantId, 1],
      [result.groups.length - 1, last.variantId, last.quantity],
    ],
  );
});

test('the orders list counts refunds as the order page does, and an order that no longer matches what was recorded has no counts', async () => {
  const source = pricedBinding();
  const lines = wholeSet(source);
  const observation = (exception: string | null) => ({
    sourceUpdatedAt: '2026-10-02T10:00:00.000Z',
    observedAt: '2026-10-02T10:00:00.000Z',
    financialStatus: 'PARTIALLY_REFUNDED',
    cancelledAt: null,
    exception,
  });
  const order = (exception: string | null): Partial<PurchaseRecord> => ({
    currency: 'EUR',
    observations: [observation(exception)] as never,
    refunds: [
      {
        refundId: 'gid://shopify/Refund/1',
        occurredAt: '2026-10-02T10:00:00.000Z',
        currency: 'EUR',
        amountMinor: '100',
        lines: [{ lineId: required(lines[0]).orderLineId, quantity: 1, amountMinor: '100' }],
      },
    ],
  });
  const counted = (result: unknown) => JSON.stringify(result).includes('refundedQuantity');
  assert.equal(counted(await view([binding(source, lines)], order(null))), true);
  assert.equal(counted(await view([binding(source, lines)], order('UNSUPPORTED_ORDER_EDIT'))), false);

  const record = purchaseRecord({ shopId: 'shop', bindings: [binding(source, lines)], ...order(null) });
  const services = createPurchaseServices({
    core: coreFixture({
      purchases: {
        listPage: async () => ({ purchases: [record], nextCursor: null }),
        getAuthorizedArtworkExpirations: async () => new Map(),
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
  });
  const { items } = await services.list(actor, { limit: 10, before: null });
  assert.equal(items.length, 1);
  assert.equal(counted(items), true);
});

const at = (day: number) => `2026-10-${day}T10:00:00.000Z`;
const observed = (exception: string | null, day: number, currentQuantities?: Record<string, number>) =>
  ({
    sourceUpdatedAt: at(day),
    observedAt: at(day),
    financialStatus: 'PAID',
    cancelledAt: null,
    exception,
    ...(currentQuantities && { currentQuantities }),
  }) as const;
const answer =
  (editedAt: string | null, counts: Record<string, number | null>, edited = true): Live =>
  async () => ({
    orderName: '#1045',
    edited,
    editedAt,
    lines: Object.entries(counts).map(([orderLineId, currentQuantity]) => ({
      orderLineId,
      title: 'Mug',
      variantTitle: 'White',
      currentQuantity,
    })),
  });

test('an edited order shows the counts Shopify has now, once each, and only when every one of them is certain', async () => {
  const source = pricedBinding();
  const lines = wholeSet(source);
  const [first, second] = [required(lines[0]), required(lines[1])];
  const now = <T extends number | null = number>(changes: Record<string, T> = {}): Record<string, number | T> => ({
    ...Object.fromEntries(lines.map((line) => [line.orderLineId, line.quantity])),
    ...changes,
  });
  const quantities = (result: Awaited<ReturnType<typeof view>>) =>
    Object.fromEntries(result.lines.map((line) => [line.orderLineId, line.quantity]));
  const total = (entries: { quantity: number }[]) => entries.reduce((sum, { quantity }) => sum + quantity, 0);
  const edited = (live?: Live, change: Partial<PurchaseRecord> = {}) =>
    view(
      [binding(source, lines)],
      { currency: 'EUR', observations: [observed('ORDER_EDITED', 21, now({ [first.orderLineId]: 3 }))], ...change },
      live,
    );

  for (const count of [6, 12, 0]) {
    const counts = now({ [first.orderLineId]: count });
    const result = await edited(answer(at(21), counts));
    assert.deepEqual(result.exceptions, []);
    assert.equal(result.orderEditedAt, at(21));
    assert.equal(result.quantitiesUnread, undefined);
    assert.deepEqual(quantities(result), counts);
    assert.equal(total(result.groups.flatMap(({ variants }) => variants)), total(result.lines));
    assert.doesNotThrow(() => assertProductionSheetAvailable(result, Date.parse(at(22))));
  }

  // Shopify's counts leave refunded units out already.
  const refunds = [
    {
      refundId: 'gid://shopify/Refund/1',
      occurredAt: at(20),
      currency: 'EUR',
      amountMinor: '100',
      lines: [{ lineId: first.orderLineId, quantity: 1, amountMinor: '100' }],
    },
  ];
  const both = await edited(answer(at(21), now({ [first.orderLineId]: 5 })), { refunds });
  assert.equal(required(both.lines[0]).quantity, 5);
  assert.equal(JSON.stringify(both).includes('refundedQuantity'), false);

  // A removed design stays, so that the sheet can say not to make it.
  const cap = lines.filter(({ productId }) => productId === 'cap');
  const none = await edited(answer(at(21), now(Object.fromEntries(cap.map((line) => [line.orderLineId, 0])))));
  const removed = required(none.groups.find(({ productId }) => productId === 'cap'));
  assert.deepEqual(removed.variants, [{ variantId: 'one', quantity: 0 }]);

  // The worker checks the lines after every edit; a second edit counts once it did.
  const twice = answer(at(23), now({ [first.orderLineId]: 4 }));
  const checked = await edited(twice, {
    observations: [observed('ORDER_EDITED', 23, now()), observed('ORDER_EDITED', 21, now())],
  });
  assert.deepEqual([checked.orderEditedAt, required(checked.lines[0]).quantity], [at(23), 4]);

  const { [second.orderLineId]: _gone, ...missing } = now();
  const uncertain: Record<string, Live | undefined> = {
    'the read failed': undefined,
    'no answer': async () => null,
    'no permission': async () => {
      throw new Error('denied');
    },
    'no date': answer(null, now()),
    'a line is gone': answer(at(21), missing),
    'a count is unreadable': answer(at(21), now({ [second.orderLineId]: null })),
    'a newer edit was not checked': twice,
  };
  for (const [reason, live] of Object.entries(uncertain)) {
    const result = await edited(live);
    assert.equal(result.orderEditedAt, null, reason);
    assert.throws(
      () => assertProductionSheetAvailable(result, Date.parse(at(22))),
      { message: 'Couldn’t read this order from Shopify. Try again.' },
      reason,
    );
  }
});

test('an order without a stored edit gets a sheet only when Shopify confirms its counts', async () => {
  const source = pricedBinding();
  const lines = wholeSet(source);
  const first = required(lines[0]);
  const counts = Object.fromEntries(lines.map((line) => [line.orderLineId, line.quantity]));
  const read = (live?: Live, exception: string | null = null) =>
    view([binding(source, lines)], { currency: 'EUR', observations: [observed(exception, 20)] }, live);

  const same = await read(answer(null, counts, false));
  assert.deepEqual([same.orderEditedAt, same.quantitiesUnread], [undefined, undefined]);
  // A refund that Insignia did not store yet: the sheet leaves its unit out, and never prints more than Shopify has.
  const refunded = await read(answer(null, { ...counts, [first.orderLineId]: first.quantity - 1 }, false));
  assert.equal(required(refunded.lines[0]).refundedQuantity, 1);

  // Shopify knows of an edit that was not checked yet.
  const unchecked = await read(answer(at(21), { ...counts, [first.orderLineId]: 1 }));
  assert.deepEqual([unchecked.orderEditedAt, unchecked.quantitiesUnread], [null, true]);
  const failed = await read();
  assert.deepEqual([failed.orderEditedAt, failed.quantitiesUnread], [undefined, true]);
  for (const result of [unchecked, failed])
    assert.throws(() => assertProductionSheetAvailable(result, Date.parse(at(22))), /Couldn’t read this order/);

  // Shopify answered, but no longer returns this order (older than 60 days): the stored counts stay, and a known edit
  // still needs Shopify's.
  const old = await read(async () => null);
  assert.deepEqual([old.orderEditedAt, old.quantitiesUnread], [undefined, undefined]);
  assertProductionSheetAvailable(old, Date.parse(at(22)));
  assert.equal((await read(async () => null, 'ORDER_EDITED')).quantitiesUnread, true);

  const review = await read(answer(at(21), counts), 'UNSUPPORTED_ORDER_EDIT');
  assert.deepEqual(review.exceptions, ['UNSUPPORTED_ORDER_EDIT']);
  assert.throws(() => assertProductionSheetAvailable(review, Date.parse(at(22))), /need verification/);
});

test('the orders list shows the stored counts of an edited order without a mark', async () => {
  const source = pricedBinding();
  const lines = wholeSet(source);
  const stored = Object.fromEntries(lines.map((line, index) => [line.orderLineId, index ? line.quantity : 1]));
  const record = purchaseRecord({
    shopId: 'shop',
    bindings: [binding(source, lines)],
    currency: 'EUR',
    observations: [observed('ORDER_EDITED', 21, stored)],
  });
  const services = createPurchaseServices({
    core: coreFixture({
      purchases: {
        listPage: async () => ({ purchases: [record], nextCursor: null }),
        getAuthorizedArtworkExpirations: async () => new Map(),
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
  });
  const item = required((await services.list(actor, { limit: 10, before: null })).items[0]);
  assert.deepEqual(item.exceptions, []);
  assert.deepEqual([item.orderEditedAt, item.quantitiesUnread], [undefined, undefined]);
  assert.deepEqual(Object.fromEntries(item.lines.map((line) => [line.orderLineId, line.quantity])), stored);
});

/** A shirt in 12 colours and 8 sizes, with a photo and a position of its own per colour, as the editor publishes it. */
function shirtWith96Variants() {
  const option = 'gid://shopify/ProductOption/1';
  const colors = Array.from({ length: 12 }, (_, color) => `Colour ${color}`);
  const rect = { centerX: 0.5123456789012345, centerY: 0.4123456789012345, width: 0.2123456789012345, height: 0.2 };
  const photo = (id: string) => ({
    id,
    url: `https://cdn.shopify.com/s/files/1/0912/3456/7890/files/organic-cotton-shirt-front-view-${id}.jpg?v=1766480000`,
    width: 2048,
    height: 2048,
    alt: `Organic cotton shirt, front view, ${id}`,
  });
  const variants = colors.flatMap((color, index) =>
    Array.from({ length: 8 }, (_, size) => ({ id: `512345678901${10 + index * 8 + size}`, color, index })),
  );
  const image = (id: string) => ({ revisionId: id, width: 2048, height: 2048 });
  const placement = (id: string) => ({ id, rect });
  const overrides = variants.map(({ id, index }) => ({
    variantId: `variant_${id}`,
    rect: { ...rect, centerX: rect.centerX + index / 1000 },
  }));
  return {
    ordered: [required(variants[0]).id, required(variants[95]).id] as const,
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front-view',
          image: image('shared'),
          variantImages: variants.map(({ id, index }) => ({
            variantId: `variant_${id}`,
            image: image(`photo_${index}`),
          })),
          placements: ['front', 'back'].map((id) => ({ ...placement(id), variantOverrides: overrides })),
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 100 } }],
    },
    presentation: {
      version: 'm5-presentation-v1',
      labels: {
        methods: { embroidery: 'Embroidery' },
        placements: { front: 'Front', back: 'Back' },
        steps: { small: 'Small' },
        views: { 'front-view': 'Front view' },
      },
      selectedSetup: {
        version: 'selected-product-setup-v1',
        methodBindings: {},
        product: {
          id: 'gid://shopify/Product/9123456789012',
          title: 'Organic shirt',
          images: ['shared', ...colors.map((_, index) => `photo_${index}`)].map(photo),
          methods: [],
          views: [
            {
              id: 'front-view',
              name: 'Front view',
              imageUrl: photo('shared').url,
              imageWidth: 2048,
              imageHeight: 2048,
              placements: [],
            },
          ],
          variantPhotos: {
            options: [{ id: option, name: 'Colour', values: colors.map((id) => ({ id, label: id })) }],
            variants: variants.map(({ id, color }) => ({
              id: `gid://shopify/ProductVariant/${id}`,
              label: color,
              optionValues: { [option]: color },
            })),
            groupingOptionIds: [option],
            assignments: colors.map((color, index) => ({
              groupKey: JSON.stringify([[option, color]]),
              viewId: 'front-view',
              imageId: `photo_${index}`,
            })),
          },
        },
      },
    },
  };
}

test('an order carries only the photos and positions of its own variants, so a full page of orders for a product with 96 variants is answered', async () => {
  const shirt = shirtWith96Variants();
  const source = pricedBinding();
  const [first, last] = shirt.ordered;
  // The order holds the first and the last variant of the shirt.
  const [group] = source.request.groups;
  const ordered = binding(source, []);
  const payload = required(ordered.designPayload);
  const record = purchaseRecord({
    shopId: 'shop',
    currency: 'EUR',
    bindings: [
      {
        ...ordered,
        economics: null,
        designPayload: {
          ...payload,
          request: {
            ...source.request,
            groups: [
              {
                group: {
                  ...required(group).group,
                  variants: [
                    { variantId: first, quantity: 3 },
                    { variantId: last, quantity: 1 },
                  ],
                },
              },
            ],
          },
          revisions: [
            {
              revisionId: required(group).group.configRevisionId,
              published: null,
              geometry: shirt.geometry,
              presentation: shirt.presentation,
            },
          ],
        },
      },
    ],
  });
  const services = createPurchaseServices({
    core: coreFixture({
      purchases: {
        get: async () => record,
        getAuthorizedArtwork: async () => null,
        listPage: async () => ({ purchases: Array.from({ length: 20 }, () => record), nextCursor: null }),
        firstOrderReadPending: async () => false,
        getAuthorizedArtworkExpirations: async () => new Map(),
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    previewImages: async (_scope, { geometry }) =>
      Object.fromEntries(
        geometry.views
          .flatMap((view) => [required(view.image), ...view.variantImages.map(({ image }) => image)])
          .map(({ revisionId }) => [revisionId, `https://photos.example/${revisionId}.png?${'signature'.repeat(45)}`]),
      ),
  });

  const response = await handlePurchaseRequest(
    new Request('https://insignia.example/api/purchases/v1?limit=20', { headers: { Authorization: 'Bearer token' } }),
    services,
  );
  assert.equal(response.status, 200, 'The page of orders is answered');

  const design = required(required(await services.get(actor, record.purchaseId)).groups[0]);
  const [view] = (design.geometry as typeof shirt.geometry).views;
  assert.deepEqual(
    required(view).variantImages.map(({ variantId, image }) => [variantId, image.revisionId]),
    [
      [first, 'photo_0'],
      [last, 'photo_11'],
    ],
  );
  for (const placement of required(view).placements)
    assert.deepEqual(
      placement.variantOverrides.map(({ variantId, rect }) => [variantId, rect.centerX]),
      [
        [first, 0.5123456789012345],
        [last, 0.5123456789012345 + 11 / 1000],
      ],
    );
  assert.deepEqual(Object.keys(design.imageUrls).sort(), ['photo_0', 'photo_11', 'shared']);
  // The labels, and the title Home names the order by.
  assert.deepEqual(design.presentation?.labels, shirt.presentation.labels);
  assert.equal(design.presentation?.selectedSetup?.product.title, 'Organic shirt');
});

test('unverifiable line mapping keeps the accepted vectors rather than inventing a production quantity', async () => {
  const source = pricedBinding();
  const lines = wholeSet(source);
  const malformed = [
    // Stored line index outside the signed economics.
    [...lines, { ...required(lines[0]), orderLineId: 'gid://shopify/LineItem/99', lineIndex: 31 }],
    // Stored variant disagrees with the signed economics line.
    [{ ...required(lines[0]), variantId: 'other' }, ...lines.slice(1)],
  ];
  for (const entries of malformed) {
    const result = await view([binding(source, entries)]);
    assert.deepEqual(projection(result.groups), acceptedProjection(source.request));
  }
  const missingEconomics = { ...binding(source, lines), economics: null };
  assert.deepEqual(projection((await view([missingEconomics])).groups), acceptedProjection(source.request));
});
