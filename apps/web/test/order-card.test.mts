import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PurchaseGroup, PurchaseView } from '@insignia/contracts';
import { OrderPresentationReadError } from '@insignia/shopify';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import { handlePurchaseRequest } from '../src/server/purchase/http.ts';
import { orderCard } from '../src/server/purchase/order-card.ts';
import { handleOrderCardRequest } from '../src/server/purchase/order-card-http.ts';
import { createPurchaseServices } from '../src/server/purchase/service.ts';
import { actorFixture, coreFixture, purchaseRecord } from './http-fixtures.mts';

const later = '2099-01-01T00:00:00.000Z';
const geometry: GeometryV1 = {
  version: 'm5-geometry-v1',
  steps: [],
  views: [
    {
      id: 'front',
      image: { revisionId: 'shared', width: 1000, height: 1000 },
      variantImages: [{ variantId: '12', image: { revisionId: 'navy', width: 1000, height: 1000 } }],
      placements: [
        { id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 }, variantOverrides: [] },
      ],
    },
  ],
};
function placement(id: string, asset: string | null): PurchaseGroup['placements'][number] {
  return {
    id,
    methodId: 'embroidery',
    stepId: 'large',
    originalArtwork: { kind: 'deferred', intentId: 'intent' },
    currentAssetId: asset,
    currentExpiresAt: asset && later,
    expired: false,
  };
}
function design(index: number, change: Partial<PurchaseGroup> = {}): PurchaseGroup {
  return {
    index,
    productId: 'shirt',
    configRevisionId: 'revision',
    variants: [
      { variantId: '12', quantity: 6 },
      { variantId: '13', quantity: 4 },
    ],
    placements: [placement('front', `logo${index}`)],
    geometry,
    presentation: {
      version: 'm5-presentation-v1',
      labels: {
        methods: { embroidery: 'Embroidery' },
        placements: { front: 'Front', sleeve: 'Sleeve' },
        steps: { large: 'Large (90 × 60 mm)' },
      },
    },
    imageUrls: { shared: 'https://files.example/shared.png', navy: 'https://files.example/navy.png' },
    payloadExpiresAt: later,
    ...change,
  };
}
function order(groups: PurchaseGroup[], change: Partial<PurchaseView> = {}): PurchaseView {
  return {
    version: 'm8-purchase-v1',
    purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
    orderId: 'gid://shopify/Order/1',
    orderCreatedAt: '2026-12-22T13:00:00.000Z',
    isTest: false,
    currency: 'EUR',
    exponent: 2,
    originalTotalMinor: '100',
    firstPaidAt: null,
    financialStatus: 'PAID',
    cancelledAt: null,
    exceptions: [],
    artworkVersion: 0,
    artworkState: 'READY',
    refunds: [],
    lines: [
      {
        orderLineId: 'l1',
        productId: 'shirt',
        variantId: '12',
        quantity: 10,
        unitPriceMinor: '1',
        title: 'Heavy T-shirt',
      },
    ],
    groups,
    artworkEvents: [],
    ...change,
  };
}
const read = (purchase: PurchaseView, locale = 'en') =>
  orderCard(purchase, locale, async (assetId) => `https://files.example/${assetId}.png`);

test('one design: the photo of the ordered color, how many to make, and each logo beside its place, method and size', async () => {
  assert.deepEqual(await read(order([design(0)])), {
    purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
    designs: [
      {
        title: '10 × Heavy T-shirt',
        photo: 'https://files.example/navy.png',
        placements: [
          { name: 'Front', detail: 'Embroidery · Large (90 × 60 mm)', logo: 'https://files.example/logo0.png' },
        ],
      },
    ],
  });
});

test('the first three designs show; the rest is counted', async () => {
  const designs = (count: number) => Array.from({ length: count }, (_, index) => design(index));
  const cards = await Promise.all([3, 4, 5].map((count) => read(order(designs(count)))));
  assert.deepEqual(
    cards.map((card) => [card.designs.length, card.more]),
    [
      [3, undefined],
      [3, '+1 more design in Insignia'],
      [3, '+2 more designs in Insignia'],
    ],
  );
  assert.deepEqual(
    await Promise.all(
      ['nl', 'de', 'fr', 'es', 'it'].map(async (locale) => (await read(order(designs(5)), locale)).more),
    ),
    [
      'Nog 2 ontwerpen in Insignia',
      '2 weitere Gestaltungen in Insignia',
      '2 autres personnalisations dans Insignia',
      '2 diseños más en Insignia',
      'Altre 2 personalizzazioni in Insignia',
    ],
  );
});

test('a missing logo says Artwork needed, and a logo that cannot be read leaves the rest of the card', async () => {
  const purchase = order([design(0, { placements: [placement('front', 'logo'), placement('sleeve', null)] })]);
  const card = await orderCard(purchase, 'en', () => Promise.reject(new Error('unavailable')));
  assert.deepEqual(card.designs[0]?.placements, [
    { name: 'Front', detail: 'Embroidery · Large (90 × 60 mm)' },
    { name: 'Sleeve', detail: 'Embroidery · Large (90 × 60 mm)', badge: 'Artwork needed' },
  ]);
});

test('a logo past its keeping time is unavailable, and two designs of one product are numbered, as on our order page', async () => {
  const old = '2020-01-01T00:00:00.000Z';
  const card = await read(
    order([
      design(0, { placements: [{ ...placement('front', 'logo'), currentExpiresAt: old }] }),
      design(1, { payloadExpiresAt: old }),
    ]),
  );
  assert.deepEqual(
    card.designs.map(({ title, placements }) => [title, placements[0]?.badge, placements[0]?.logo]),
    [
      ['10 × Heavy T-shirt · Design 1', 'Unavailable', undefined],
      ['10 × Heavy T-shirt · Design 2', 'Unavailable', undefined],
    ],
  );
});

test('refunded units come off, and nothing is shown of what has nothing left', async () => {
  const card = await read(
    order([
      design(0, { variants: [{ variantId: '12', quantity: 6, refundedQuantity: 4 }] }),
      design(1, {
        variants: [{ variantId: '12', quantity: 6, refundedQuantity: 6 }],
        placements: [placement('front', null)],
      }),
      design(2, {
        variants: [
          { variantId: '12', quantity: 6, refundedQuantity: 6 },
          { variantId: '13', quantity: 4 },
        ],
      }),
      design(3, {
        variants: [
          { variantId: '12', quantity: 0 },
          { variantId: '13', quantity: 4 },
        ],
      }),
    ]),
  );
  assert.deepEqual(
    card.designs.map(({ title, badge, photo }) => [title, badge, photo]),
    [
      ['2 × Heavy T-shirt · Design 1', undefined, 'https://files.example/navy.png'],
      ['4 × Heavy T-shirt · Design 3', undefined, 'https://files.example/shared.png'],
      ['4 × Heavy T-shirt · Design 4', undefined, 'https://files.example/shared.png'],
    ],
  );
  assert.equal(card.more, undefined, 'the refunded design is not counted as one more');
  const off = { variants: [{ variantId: '12', quantity: 6, refundedQuantity: 6 }] };
  const refunded = await read(order([design(0, off), design(1, { ...off, placements: [placement('front', null)] })]));
  assert.deepEqual(
    refunded.designs.map(({ title, badge, placements }) => [title, badge, placements[0]?.badge]),
    [
      ['Heavy T-shirt · Design 1', 'Refunded or removed: don’t make', undefined],
      ['Heavy T-shirt · Design 2', 'Refunded or removed: don’t make', undefined],
    ],
  );
  const edited = await read(order([design(0)], { orderEditedAt: null }));
  assert.equal(edited.designs[0]?.title, 'Heavy T-shirt');
  const unread = await read(order([design(0)], { quantitiesUnread: true }));
  assert.equal(unread.designs[0]?.title, 'Heavy T-shirt');
});

test('an order that needs review says so instead of quantities that can be wrong', async () => {
  const { designs, message } = await read(order([design(0)], { exceptions: ['UNSUPPORTED_ORDER_EDIT'] }));
  assert.deepEqual(designs, []);
  assert.equal(message, 'Order needs review. Check this order in Shopify before preparing artwork.');
});

test('an order without its labels and photo, as an old one can be, still says what is known', async () => {
  const bare = design(0, { geometry: null, presentation: null, imageUrls: {} });
  assert.deepEqual((await read(order([bare]))).designs, [
    {
      title: '10 × Heavy T-shirt',
      placements: [
        {
          name: 'Placement 1',
          detail: 'Method unavailable · Size unavailable',
          logo: 'https://files.example/logo0.png',
        },
      ],
    },
  ]);
});

test('a deleted design and an order that was never matched each show their text and no designs', async () => {
  const purchaseId = 'd841ee12-2075-4101-b3bc-429ad31a4059';
  assert.deepEqual(await read(order([], { artworkState: 'ERASED' })), {
    purchaseId,
    message: 'Customization details and original artwork are no longer available. Order amounts remain available.',
    designs: [],
  });
  assert.deepEqual(await read(order([], { lines: [] })), {
    purchaseId,
    message:
      'Insignia couldn’t match this order to its design. Check the order in Shopify and ask the customer for the artwork before you start production.',
    designs: [],
  });
});

const origin = 'https://insignia.example';
const cardOrigin = 'https://extensions.shopifycdn.com';
const actor = actorFixture({ tenantShopId: 'shop', canReadOrders: true, canReadArtwork: true, canUploadArtwork: true });
function services(customized: boolean | null, change: Partial<typeof actor> = {}) {
  const asked: { shopId: string; orderId: string }[] = [];
  const tracked: unknown[][] = [];
  return {
    asked,
    tracked,
    services: createPurchaseServices({
      core: coreFixture({
        purchases: {
          getByOrder: async ({ shopId }: { shopId: string }, orderId: string) => {
            asked.push({ shopId, orderId });
            return orderId === 'gid://shopify/Order/1' ? purchaseRecord({ shopId: 'shop' }) : null;
          },
        },
      }),
      appOrigin: origin,
      authenticate: async () => ({ ...actor, ...change }),
      orderCustomized: async () => customized,
      track: (...event) => void tracked.push(event),
    }),
  };
}
const request = (path: string, method = 'GET') =>
  new Request(`${origin}/api/purchases/v1/${path}`, {
    method,
    headers: { Origin: cardOrigin, ...(method === 'GET' && { Authorization: 'Bearer token' }) },
  });
const ask = (found: ReturnType<typeof services>, orderId = '2', locale = 'en') =>
  handleOrderCardRequest(request(`order-card/${orderId}?locale=${locale}`), async () => found.services, orderId);

test('an order is looked up by its Shopify number in the signed-in store', async () => {
  const found = services(null);
  const response = await ask(found, '1');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).purchaseId, purchaseRecord({}).purchaseId);
  assert.deepEqual(found.asked, [{ shopId: 'shop', orderId: 'gid://shopify/Order/1' }]);
  for (const wrong of ['', '0', 'one', '1/2']) assert.equal((await ask(found, wrong)).status, 404, wrong);
  assert.equal(found.asked.length, 1);
});

test('opening the card counts for its store once a day, and only with an order of ours', async () => {
  const found = services(null);
  await ask(found, '1');
  const day = new Date().toISOString().slice(0, 10);
  assert.deepEqual(found.tracked, [[{ shopId: 'shop' }, 'order_card_opened', {}, { once: day }]]);
  await ask(found, '2');
  assert.equal(found.tracked.length, 1);
});

test('a new order with customized items is not ready yet; without them it says so; another store’s order is a 404', async () => {
  for (const [customized, status, message] of [
    [true, 200, "This order isn't ready yet. Try again in a minute."],
    [false, 200, 'This order has no customized items.'],
    [null, 404, 'This order has no customized items.'],
  ] as const) {
    const response = await ask(services(customized));
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { message, designs: [] });
  }
  assert.equal(
    (await (await ask(services(true), '2', 'nl')).json()).message,
    'Deze bestelling is nog niet klaar. Probeer het over een minuut opnieuw.',
  );
});

test('a card whose grant another request replaced reads once more with the new one', async () => {
  let reads = 0;
  const found = createPurchaseServices({
    core: coreFixture({ purchases: { getByOrder: async () => null } }),
    appOrigin: origin,
    authenticate: async () => actor,
    orderCustomized: async () => {
      if (++reads === 1) throw new OrderPresentationReadError(401);
      return true;
    },
  });
  const response = await handleOrderCardRequest(request('order-card/2'), async () => found, '2');
  assert.equal(response.status, 200);
  assert.equal(reads, 2);
});

test('only this route answers the page that Shopify runs the card on, refusals included', async () => {
  const allowed = (response: Response) => response.headers.get('Access-Control-Allow-Origin');
  const found = services(true);
  const preflight = await handleOrderCardRequest(
    request('order-card/1', 'OPTIONS'),
    () => Promise.reject(new Error('A preflight reads nothing')),
    '1',
  );
  assert.equal(preflight.status, 204);
  assert.equal(allowed(preflight), cardOrigin);
  assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET');
  assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Authorization');
  assert.equal(allowed(await ask(found)), cardOrigin);
  const refused = await ask(services(true, { canReadOrders: false }));
  assert.equal(refused.status, 403);
  assert.equal(allowed(refused), cardOrigin);
  for (const route of ['statistics', purchaseRecord({}).purchaseId])
    assert.equal(allowed(await handlePurchaseRequest(request(route), found.services, route)), null, route);
});
