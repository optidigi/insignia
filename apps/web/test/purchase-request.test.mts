import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PurchaseView, PurchaseViewSchema } from '@insignia/contracts';
import { handlePurchaseRequest } from '../src/server/purchase/http.ts';
import { createPurchaseServices } from '../src/server/purchase/service.ts';
import { coreFixture, purchaseHttpFixture, purchaseRecord, required } from './http-fixtures.mts';

const id = 'd841ee12-2075-4101-b3bc-429ad31a4059';
const actor = {
  shop: 'synthetic.myshopify.com',
  shopId: 'gid://shopify/Shop/1',
  installationId: 'installed',
  tenantShopId: 'tenant',
  installationGeneration: '2',
  staffId: 'staff',
  sessionId: 'session',
  expiresAtMs: Date.now() + 60000,
  canRead: true,
  canEdit: true,
  isAccountOwner: true,
  canReadOrders: true,
  canReadArtwork: true,
  canUploadArtwork: true,
};
const view: PurchaseView = {
  version: 'm8-purchase-v1',
  isTest: true,
  purchaseId: id,
  orderId: 'gid://shopify/Order/1',
  orderCreatedAt: '2026-10-13T10:00:00Z',
  currency: 'USD',
  exponent: 2,
  originalTotalMinor: '100',
  firstPaidAt: null,
  financialStatus: 'PENDING',
  cancelledAt: null,
  exceptions: [],
  artworkVersion: 0,
  artworkState: 'PENDING_ARTWORK',
  refunds: [],
  lines: [],
  groups: [],
  artworkEvents: [],
};
test('a page from before the release that still asks to lock or check an order gets a plain 404', async () => {
  // Every service of this fixture throws, so nothing is read or written.
  const services = purchaseHttpFixture({ appOrigin: 'https://insignia.example', authenticate: async () => actor });
  for (const [route, method, body] of [
    ['lock', 'POST', { expectedVersion: 0 }],
    ['reconcile', 'POST', {}],
    ['reconcile', 'GET', undefined],
  ] as const) {
    const response = await handlePurchaseRequest(
      new Request(`https://insignia.example/api/purchases/v1/${id}/${route}`, {
        method,
        headers: {
          Authorization: 'Bearer synthetic',
          Origin: 'https://insignia.example',
          'Content-Type': 'application/json',
        },
        ...(body && { body: JSON.stringify(body) }),
      }),
      services,
      `${id}/${route}`,
    );
    assert.equal(response.status, 404, `${method} ${route}`);
    assert.equal((await response.json()).code, 'NOT_FOUND');
  }
});

test('retained order labels tolerate provider failure while expired or missing merchant access denies history', async () => {
  const record = purchaseRecord({ ...view, bindings: [], observations: [], artworkEvents: [] });
  let calls = 0;
  const services = createPurchaseServices({
    core: coreFixture({ purchases: { get: async () => record } }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderPresentation: async () => {
      calls++;
      return { orderName: '#1001', edited: false, editedAt: null, lines: [] };
    },
  });
  assert.equal(required(await services.get(actor, id)).orderName, '#1001');
  await assert.rejects(services.get({ ...actor, canReadOrders: false }, id), { code: 'MERCHANT_REQUIRED' });
  await assert.rejects(services.get({ ...actor, expiresAtMs: 0 }, id), { code: 'MERCHANT_REQUIRED' });
  assert.equal(calls, 1);
  const unavailable = createPurchaseServices({
    core: coreFixture({ purchases: { get: async () => record } }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderPresentation: async () => {
      throw Error('Provider unavailable');
    },
  });
  assert.equal(required(await unavailable.get(actor, id)).purchaseId, id);
  assert.equal(required(await unavailable.get(actor, id)).orderName, null);
});

test('only a production sheet gets the order note, and a note that could not be read is told apart from none', async () => {
  const record = purchaseRecord({ ...view, bindings: [], observations: [], artworkEvents: [] });
  const asked: unknown[] = [];
  let note: string | null | undefined = 'For Friday\nCall first';
  const services = createPurchaseServices({
    core: coreFixture({ purchases: { get: async () => record } }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderPresentation: async (_actor, target) => {
      asked.push(target.note);
      if (note === undefined) throw Error('Provider unavailable');
      return { orderName: '#1001', edited: false, editedAt: null, lines: [], ...(target.note && { note }) };
    },
  });
  const read = async (query = '') => {
    const response = await handlePurchaseRequest(
      new Request(`https://insignia.example/api/purchases/v1/${id}${query}`, {
        headers: { Authorization: 'Bearer synthetic' },
      }),
      services,
      id,
    );
    assert.equal(response.status, 200);
    return PurchaseViewSchema.parse(await response.json());
  };
  // A page from before the note refuses an answer with a field it doesn't know.
  assert.equal('orderNote' in (await read()), false);
  assert.equal((await read('?note=1')).orderNote, 'For Friday\nCall first');
  assert.deepEqual(asked, [undefined, true]);
  for (const [answer, expected] of [
    ['', ''],
    [null, null],
    [undefined, null],
  ] as const) {
    note = answer;
    assert.equal((await read('?note=1')).orderNote, expected);
  }
});

test('an order that a next read can still match says so in the detail and in the list', async () => {
  const read = async (beingMatched: boolean) => {
    const record = purchaseRecord({ purchaseId: id, beingMatched });
    const services = createPurchaseServices({
      core: coreFixture({
        purchases: { get: async () => record, listPage: async () => ({ purchases: [record], nextCursor: null }) },
      }),
      appOrigin: 'https://insignia.example',
      authenticate: async () => actor,
    });
    const list = await services.list(actor, { limit: 20, before: null });
    return [required(await services.get(actor, id)).beingMatched, list.items[0]?.beingMatched];
  };
  assert.deepEqual(await read(true), [true, true]);
  assert.deepEqual(await read(false), [undefined, undefined]);
});

test('order detail carries the shop time zone like the list, and still reads when the zone is unavailable', async () => {
  const record = purchaseRecord({ ...view, bindings: [], observations: [], artworkEvents: [] });
  const detail = (timeZone: () => Promise<string>) =>
    createPurchaseServices({
      core: coreFixture({ purchases: { get: async () => record } }),
      appOrigin: 'https://insignia.example',
      authenticate: async () => actor,
      timeZone,
    }).get(actor, id);
  const zoned = required(await detail(async () => 'America/New_York'));
  assert.equal(zoned.timeZone, 'America/New_York');
  assert.equal(PurchaseViewSchema.parse(zoned).timeZone, 'America/New_York');
  const unzoned = required(
    await detail(async () => {
      throw Error('Shop settings unavailable');
    }),
  );
  assert.equal(unzoned.purchaseId, id);
  assert.equal(unzoned.timeZone, undefined);
  assert.throws(() => PurchaseViewSchema.parse({ ...zoned, timeZone: 'not-a-zone' }));
});

test('purchase listing batches optional order names once and never performs per-purchase detail reads', async () => {
  const record = purchaseRecord({ ...view, bindings: [], observations: [], artworkEvents: [] });
  let batches = 0;
  const services = createPurchaseServices({
    core: coreFixture({ purchases: { listPage: async () => ({ purchases: [record, record], nextCursor: id }) } }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderSummaries: async (_actor, ids) => {
      batches++;
      assert.deepEqual(ids, [record.orderId, record.orderId]);
      const currentTotal = { minor: '250', currency: batches === 1 ? record.currency : 'XYZ' };
      return { [record.orderId]: { name: '#1001', fulfillmentStatus: 'PARTIALLY_FULFILLED' as const, currentTotal } };
    },
    orderPresentation: async () => {
      throw Error('No per-row lookup');
    },
  });
  const result = await services.list(actor, { limit: 10, before: null });
  assert.equal(result.nextCursor, id);
  assert.equal(batches, 1);
  assert.deepEqual(
    result.items.map((item) => [item.orderName, item.fulfillmentStatus]),
    [
      ['#1001', 'PARTIALLY_FULFILLED'],
      ['#1001', 'PARTIALLY_FULFILLED'],
    ],
  );
  // Shopify's total after an order edit, only in the currency the order was recorded in.
  const totals = (list: typeof result) => list.items.map((item) => [item.originalTotalMinor, item.currentTotalMinor]);
  assert.deepEqual(totals(result), [
    ['100', '250'],
    ['100', '250'],
  ]);
  assert.deepEqual(totals(await services.list(actor, { limit: 10, before: null }))[0], ['100', undefined]);
  // Shopify busy or no answer (#1306): the same list, without names, shipping statuses and current totals.
  const busy = createPurchaseServices({
    core: coreFixture({ purchases: { listPage: async () => ({ purchases: [record], nextCursor: null }) } }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderSummaries: async () => {
      throw Error('Shopify is busy');
    },
  });
  const [item] = (await busy.list(actor, { limit: 10, before: null })).items;
  assert.equal(required(item).orderName, null);
  assert.equal('fulfillmentStatus' in required(item), false);
  assert.equal('currentTotalMinor' in required(item), false);
});

test('expiry or installation/grant loss during optional label reads cannot return private purchase data', async () => {
  const record = purchaseRecord({ ...view, bindings: [], observations: [], artworkEvents: [] });
  for (const list of [false, true]) {
    for (const failure of ['expired', 'installation']) {
      const current = { ...actor, expiresAtMs: Date.now() + 60_000 };
      let active = true;
      const loseAccess = async () => {
        if (failure === 'expired') current.expiresAtMs = Date.now() - 1;
        else active = false;
        throw Error('Optional read failed');
      };
      const services = createPurchaseServices({
        core: coreFixture({
          purchases: { get: async () => record, listPage: async () => ({ purchases: [record], nextCursor: null }) },
        }),
        appOrigin: 'https://insignia.example',
        authenticate: async () => current,
        assertCurrentAccess: async () => {
          if (!active) throw Error('Current installation is inactive');
        },
        orderSummaries: loseAccess,
        orderPresentation: loseAccess,
      });
      const response = await handlePurchaseRequest(
        new Request(`https://insignia.example/api/purchases/v1/${list ? '' : id}`, {
          headers: { Authorization: 'Bearer synthetic' },
        }),
        services,
        list ? '' : id,
      );
      assert.equal(response.status, 403);
      const text = await response.text();
      assert.ok(!text.includes('originalTotalMinor') && !text.includes('purchaseId'));
    }
  }
});

test('empty retained order list does not query Shopify for labels', async () => {
  let calls = 0;
  const services = createPurchaseServices({
    core: coreFixture({ purchases: { listPage: async () => ({ purchases: [], nextCursor: null }) } }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderSummaries: async () => {
      calls++;
      return {};
    },
  });
  const list = await services.list(actor, { limit: 10, before: null });
  assert.deepEqual(list.items, []);
  assert.equal('lookingForOrders' in list, false);
  const installing = createPurchaseServices({
    core: coreFixture({
      purchases: {
        listPage: async () => ({ purchases: [], nextCursor: null }),
        firstOrderReadPending: async () => true,
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
  });
  assert.equal((await installing.list(actor, { limit: 10, before: null })).lookingForOrders, true);
  assert.equal(calls, 0);
});

test('whole-dataset order filters are validated and forwarded rather than silently ignored', async () => {
  let observed: unknown;
  const services = purchaseHttpFixture({
    authenticate: async () => actor,
    list: async (_actor, query) => {
      observed = query;
      return { version: 'm8-purchase-list-v1', items: [], nextCursor: null, timeZone: 'Europe/Amsterdam' };
    },
  });
  const read = (query: string) =>
    handlePurchaseRequest(
      new Request(`https://insignia.example/api/purchases/v1?${query}`, {
        headers: { Authorization: 'Bearer synthetic' },
      }),
      services,
    );
  assert.equal(
    (await read('q=%231001&artwork=needed&sort=date-asc&createdFrom=2026-10-01T00%3A00%3A00Z&limit=12')).status,
    200,
  );
  assert.deepEqual(observed, {
    before: null,
    limit: 12,
    q: '#1001',
    artwork: 'needed',
    sort: 'date-asc',
    createdFrom: '2026-10-01T00:00:00Z',
  });
  for (const query of [
    'sort=garbage',
    'artwork=garbage',
    'limit=100',
    'q=one&q=two',
    'ignored=true',
    'createdFrom=2026-11-02T00:00:00Z&createdBefore=2026-11-01T00:00:00Z',
  ])
    assert.equal((await read(query)).status, 400, query);
});

test('search reconciles one bounded label batch and refuses to claim complete results while labels remain unknown', async () => {
  const record = purchaseRecord({ ...view, bindings: [], observations: [], artworkEvents: [] });
  let missing = true,
    pages = 0;
  const services = createPurchaseServices({
    core: coreFixture({
      purchases: {
        missingOrderNames: async () => (missing ? [record.orderId] : []),
        rememberOrderNames: async (_scope, names) => {
          assert.equal(names[record.orderId], '#1001');
          missing = false;
        },
        listPage: async (_scope, query) => {
          pages++;
          if (!query) throw new Error('Expected full-dataset search query');
          assert.equal(query.q, '#1001');
          assert.equal(query.limit, 10);
          return { purchases: [record], nextCursor: null };
        },
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderSummaries: async () => ({ [record.orderId]: { name: '#1001' } }),
  });
  assert.equal((await services.list(actor, { limit: 10, before: null, q: '#1001' })).items.length, 1);
  assert.equal(pages, 1);
  const incomplete = createPurchaseServices({
    core: coreFixture({
      purchases: { missingOrderNames: async () => [record.orderId], rememberOrderNames: async () => {} },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    orderSummaries: async () => ({ [record.orderId]: { name: '#1001' } }),
  });
  await assert.rejects(() => incomplete.list(actor, { limit: 10, before: null, q: '#1001' }), /SEARCH_INCOMPLETE/);
});

test('needs-review follows the newest observation: an earlier exception a later clean observation cleared is not shown', async () => {
  const observation = (at: string, exception: string | null) => ({
    sourceUpdatedAt: at,
    observedAt: at,
    financialStatus: 'PAID',
    cancelledAt: null,
    exception,
  });
  const listed = async (observations: ReturnType<typeof observation>[]) => {
    const record = purchaseRecord({ ...view, bindings: [], observations: observations as never, artworkEvents: [] });
    const services = createPurchaseServices({
      core: coreFixture({ purchases: { listPage: async () => ({ purchases: [record], nextCursor: null }) } }),
      appOrigin: 'https://insignia.example',
      authenticate: async () => actor,
      orderSummaries: async () => ({}),
      orderPresentation: async () => {
        throw Error('No per-row lookup');
      },
    });
    return required((await services.list(actor, { limit: 10, before: null })).items[0]).exceptions;
  };
  // Newest first, as the repository returns them.
  assert.deepEqual(
    await listed([
      observation('2026-11-16T22:20:57Z', null),
      observation('2026-11-16T21:46:46Z', 'INVALID_PAYMENT_TIME'),
    ]),
    [],
  );
  assert.deepEqual(
    await listed([
      observation('2026-11-16T22:20:57Z', 'UNSUPPORTED_ORDER_EDIT'),
      observation('2026-11-16T21:46:46Z', null),
    ]),
    ['UNSUPPORTED_ORDER_EDIT'],
  );
  assert.deepEqual(await listed([]), []);
});
