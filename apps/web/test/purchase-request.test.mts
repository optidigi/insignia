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
test('merchant reconciliation calls only existing worker schedule, without provider reads or fact writes', async () => {
  const calls: {
    scope: Parameters<ReturnType<typeof coreFixture>['purchases']['requestReconciliation']>[0];
    purchaseId: string;
  }[] = [];
  const services = createPurchaseServices({
    core: coreFixture({
      purchases: {
        requestReconciliation: async (scope, purchaseId) => {
          calls.push({ scope, purchaseId });
        },
        get: () => {
          throw Error('No synchronous read for scheduling');
        },
        getOffer: () => {
          throw Error('No worker history authority');
        },
        reconcile: () => {
          throw Error('No web economic writes');
        },
      },
    }),
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
  });
  await services.reconcile(actor, id);
  assert.deepEqual(calls, [
    { scope: { shopId: 'tenant', installationGeneration: '2', kind: 'merchant' }, purchaseId: id },
  ]);
});
test('authenticated known-purchase request responds202 with unchanged view; denied origins/permissions do not schedule', async () => {
  let calls = 0;
  const services = purchaseHttpFixture({
    appOrigin: 'https://insignia.example',
    authenticate: async () => actor,
    reconcile: async () => {
      calls++;
    },
    get: async () => view,
  });
  const request = (origin = 'https://insignia.example', body = {}) =>
    new Request(`https://insignia.example/api/purchases/v1/${id}/reconcile`, {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic', Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const response = await handlePurchaseRequest(request(), services, `${id}/reconcile`);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), view);
  assert.equal(calls, 1);
  assert.equal(
    (await handlePurchaseRequest(request('https://foreign.example'), services, `${id}/reconcile`)).status,
    403,
  );
  assert.equal(
    (await handlePurchaseRequest(request(undefined, { force: true }), services, `${id}/reconcile`)).status,
    400,
  );
  services.authenticate = async () => ({ ...actor, canUploadArtwork: false });
  assert.equal((await handlePurchaseRequest(request(), services, `${id}/reconcile`)).status, 403);
  assert.equal(calls, 1);
  services.reconciliationPending = async () => true;
  const progress = await handlePurchaseRequest(
    new Request(`https://insignia.example/api/purchases/v1/${id}/reconcile`, {
      headers: { Authorization: 'Bearer synthetic' },
    }),
    services,
    `${id}/reconcile`,
  );
  assert.deepEqual([progress.status, await progress.json()], [200, { pending: true }]);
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
      return { orderName: '#1001', lines: [] };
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
      return { [record.orderId]: { name: '#1001', fulfillmentStatus: 'PARTIALLY_FULFILLED' as const } };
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
  // Shopify busy or no answer (#1306): the same list, without names and shipping statuses.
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
