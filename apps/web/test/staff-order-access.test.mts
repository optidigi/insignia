import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAdminAuthenticationCache,
  createAdminAuthenticator,
  type OnlineAdminGrant,
} from '../src/server/admin/auth.ts';
import type { AdminActor } from '../src/server/admin/contracts.js';
import { type AdminRoute, handleAdminRequest } from '../src/server/admin/http.ts';
import { handleMerchantMediaRequest } from '../src/server/admin/merchant-media-http.ts';
import { handlePreferencesRequest } from '../src/server/admin/preferences-http.ts';
import { handleArtworkRequest } from '../src/server/artwork/http.ts';
import { handleMerchantArtworkLinkRequest } from '../src/server/customer-artwork/http.ts';
import { handlePurchaseRequest } from '../src/server/purchase/http.ts';
import { adminServices } from './admin/support/fixtures.mts';
import { artworkAdmission, artworkFixture, artworkStatus, purchaseHttpFixture } from './http-fixtures.mts';

/** #1287: the whole table "Who can do what", through the real authenticator and every route group. */
const PEOPLE = {
  owner: { accountOwner: true, userScopes: ['write_products', 'read_orders'] },
  full: { accountOwner: false, userScopes: ['write_products', 'read_orders'] },
  viewer: { accountOwner: false, userScopes: ['read_products', 'read_orders'] },
  packer: { accountOwner: false, userScopes: ['read_orders'] },
  designer: { accountOwner: false, userScopes: ['write_products'] },
};
type Person = keyof typeof PEOPLE;
const people = Object.keys(PEOPLE) as Person[];
const READERS: Person[] = ['owner', 'full', 'viewer', 'packer'];
const UPLOADERS: Person[] = ['owner', 'full'];
const PRODUCT_STAFF: Person[] = ['owner', 'full', 'viewer', 'designer'];

const origin = 'https://app.example';
const shop = 'alpha.myshopify.com';
const APP_SCOPES = ['write_products', 'read_orders'];
const id = 'd841ee12-2075-4101-b3bc-429ad31a4059';
const other = '9f959f81-f169-4848-a190-0b0059db8888';
const productId = 'gid://shopify/Product/7';
const url = 'https://private.example/logo.png';
const expiresAt = '2099-01-01T00:00:00Z';

/** One web process: staff members share its caches. Shopify's answer for each can change. */
function shopify(appScopes = APP_SCOPES, grantedScopes = APP_SCOPES) {
  const scopes = new Map<string, string[]>(people.map((person) => [person, PEOPLE[person].userScopes]));
  const authenticate = createAdminAuthenticator<OnlineAdminGrant>(
    {
      verifySessionToken: async (staffId) => ({
        shop,
        staffId,
        sessionId: `session-${staffId}`,
        expiresAtMs: Date.now() + 60000,
      }),
      exchangeOnlineGrant: async (staffId) => {
        const userScopes = scopes.get(staffId) ?? [];
        await new Promise((resolve) => setImmediate(resolve));
        return {
          shop,
          staffId,
          expiresAtMs: Date.now() + 86400000,
          appScopes,
          userScopes,
          accountOwner: PEOPLE[staffId as Person].accountOwner,
        };
      },
      readInstallation: async () => ({
        shop,
        shopId: 'gid://shopify/Shop/1',
        installationId: 'current',
        trustedInstallationId: 'current',
        tenantShopId: 'tenant',
        installationGeneration: '1',
        active: true,
        grantedScopes,
      }),
      confirmInstallation: async () => true,
    },
    Date.now,
    () => {},
    createAdminAuthenticationCache(),
  );
  return { scopes, authenticate };
}
type Authenticate = ReturnType<typeof shopify>['authenticate'];

function request(person: Person, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${person}`,
      ...(method === 'GET'
        ? {}
        : { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': 'staff-access-1' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function purchases(authenticate: Authenticate) {
  const view = (actor: AdminActor, purchaseId = id) => ({
    version: 'm8-purchase-v1' as const,
    isTest: true,
    purchaseId,
    orderId: 'gid://shopify/Order/1',
    orderCreatedAt: '2026-10-13T10:00:00Z',
    currency: 'USD',
    exponent: 2,
    originalTotalMinor: '100',
    firstPaidAt: null,
    // Says who the order was read for.
    financialStatus: actor.staffId,
    cancelledAt: null,
    exceptions: [],
    artworkVersion: 0,
    artworkState: 'PENDING_ARTWORK' as const,
    refunds: [],
    lines: [],
    groups: [],
    artworkEvents: [],
  });
  const services = purchaseHttpFixture({
    appOrigin: origin,
    authenticate,
    list: async (actor) => ({ version: 'm8-purchase-list-v1', items: [view(actor)], nextCursor: null }),
    get: async (actor, purchaseId) => view(actor, purchaseId),
    statistics: async () => ({
      version: 'purchase-statistics-v1',
      timeZone: 'UTC',
      periodDays: 30,
      observedAt: '2026-11-14T10:00:00Z',
      available: true,
      series: [],
    }),
    reconciliationPending: async () => false,
    preview: async () => ({ url, expiresAt, aspectRatio: 1 }) as never,
    download: async () => ({ url, expiresAt, sha256: 'a'.repeat(64), byteLength: 1, contentType: 'image/png' }),
    attach: async () => undefined as never,
    lock: async () => undefined as never,
    reconcile: async () => undefined as never,
    privacyRequests: async () => ({ items: [] }),
    privacyRequest: async () => ({}) as never,
    privacyOrder: async () => ({}) as never,
  });
  return (person: Person, route: string, body?: unknown) =>
    handlePurchaseRequest(request(person, `/api/purchases/v1/${route}`, body), services, route.split('?')[0]);
}
function artwork(authenticate: Authenticate) {
  const services = {
    appOrigin: origin,
    authenticate,
    ensureInspectionReady: async () => {},
    artwork: artworkFixture({
      begin: async () => artworkAdmission(),
      complete: async () => artworkStatus(),
      status: async () => artworkStatus(),
      preview: async () => ({ url, expiresAt }) as never,
      download: async () => ({ url, expiresAt }) as never,
    }),
  };
  return (person: Person, kind: 'begin' | 'complete' | 'status' | 'preview' | 'download') =>
    handleArtworkRequest(
      kind === 'begin'
        ? request(person, '/api/artwork', { contentType: 'image/png', byteLength: 108 })
        : request(person, `/api/artwork/${id}/${kind}`, undefined, kind === 'complete' ? 'POST' : 'GET'),
      services,
      kind === 'begin' ? { kind, audience: 'merchant' } : { kind, assetId: id, audience: 'merchant' },
    );
}
function uploadLink(authenticate: Authenticate) {
  return (person: Person) =>
    handleMerchantArtworkLinkRequest(
      request(person, `/api/admin/purchases/${id}/artwork-link`, { requestId: other }),
      {
        appOrigin: origin,
        authenticate,
        links: { issue: async () => ({ url: `${origin}/artwork-upload`, expiresAt }) } as never,
        artwork: undefined,
        ensureInspectionReady: async () => {},
      },
      id,
    );
}
const attachment = { expectedVersion: 0, groupIndex: 0, placementId: 'front', assetId: other };

/** Everyone in `allowed` gets the answer, everyone else a 403. */
async function only(allowed: Person[], name: string, status: number, call: (person: Person) => Promise<Response>) {
  for (const person of people)
    assert.equal((await call(person)).status, allowed.includes(person) ? status : 403, `${name}: ${person}`);
}

test('order access opens every order, artwork and sheet read; product access as well opens adding artwork', async () => {
  const { authenticate } = shopify();
  const orders = purchases(authenticate);
  for (const route of [
    '',
    '?q=1001',
    id,
    'statistics',
    `${id}/reconcile`,
    `${id}/artwork/${other}/preview`,
    `${id}/artwork/${other}/download`,
    `${id}/artwork/${other}/download?metadata=1`,
  ])
    await only(READERS, `orders ${route}`, 200, (person) => orders(person, route));
  await only(UPLOADERS, 'attach', 200, (person) => orders(person, `${id}/artwork`, attachment));

  const files = artwork(authenticate);
  for (const kind of ['status', 'preview', 'download'] as const)
    await only(READERS, `artwork ${kind}`, 200, (person) => files(person, kind));
  await only(UPLOADERS, 'artwork begin', 201, (person) => files(person, 'begin'));
  await only(UPLOADERS, 'artwork complete', 202, (person) => files(person, 'complete'));
  await only(UPLOADERS, 'upload link', 201, uploadLink(authenticate));
});

test('locking artwork, checking an order again, privacy requests and the Free product stay with the owner', async () => {
  const { authenticate } = shopify();
  const orders = purchases(authenticate);
  await only(['owner'], 'lock', 200, (person) => orders(person, `${id}/lock`, { expectedVersion: 0 }));
  await only(['owner'], 'check order updates', 202, (person) => orders(person, `${id}/reconcile`, {}));
  for (const route of [
    'privacy',
    `privacy/${other}`,
    `privacy/${other}/orders/${id}`,
    `privacy/${other}/orders/${id}/sets/${other}`,
  ])
    await only(['owner'], route, 200, (person) => orders(person, route));

  const services = adminServices({
    authenticate,
    catalog: { identity: async () => ({ product: { id: productId }, shopCurrency: 'USD' }), get: async () => product },
    includedProducts: { list: async () => ({ products: [], nextCursor: null }), choose: async () => 'chosen' },
  });
  const choose = (person: Person) =>
    handleAdminRequest(
      request(person, '/api/admin/included-products', { places: 1, productIds: ['7'], version: 'none' }),
      services,
      { kind: 'included-products' },
    );
  await only(['owner'], 'included products', 200, choose);
  assert.equal((await (await choose('full')).json()).code, 'STORE_OWNER_REQUIRED');
});

const product = { id: productId, title: 'Shirt', status: 'ACTIVE' as const, imageUrl: null, variants: [] };
test('order access alone opens no product, method, billing or settings route', async () => {
  const { authenticate } = shopify();
  // Whoever gets past the permission check reaches a service, which stops there on purpose.
  const reached: string[] = [];
  const stop = async (actor: AdminActor): Promise<never> => {
    reached.push(actor.staffId);
    throw new Error('Reached');
  };
  const services = adminServices({
    authenticate,
    catalog: { list: stop, get: stop, identity: stop },
    configs: { read: stop, create: stop, save: stop, publish: stop },
    methods: { list: stop, catalog: stop },
    billing: stop,
    setupStatus: stop,
    inspectReadiness: stop,
    preferences: { read: stop, save: stop },
    media: { read: stop } as never,
    signingOwner: { prepare: stop, start: stop, status: stop },
  });
  const reads: [string, (person: Person) => Promise<Response>][] = (
    [
      ['products', { kind: 'list' }],
      ['products/7/config', { kind: 'config', productId }],
      ['methods', { kind: 'methods' }],
      ['methods?view=catalog', { kind: 'methods' }],
      ['billing', { kind: 'billing' }],
      ['setup-status', { kind: 'setup-status' }],
      ['readiness', { kind: 'readiness' }],
    ] satisfies [string, AdminRoute][]
  ).map(([path, route]) => [
    path,
    (person) => handleAdminRequest(request(person, `/api/admin/${path}`), services, route),
  ]);
  reads.push(
    ['preferences', (person) => handlePreferencesRequest(request(person, '/api/admin/preferences'), services)],
    ['media', (person) => handleMerchantMediaRequest(request(person, '/media?ids=a'), services, productId)],
  );
  for (const [name, read] of reads) {
    reached.length = 0;
    for (const person of people) {
      const { status } = await read(person);
      assert.equal(status === 403, !PRODUCT_STAFF.includes(person), `${name}: ${person} got ${status}`);
    }
    assert.deepEqual([...new Set(reached)], PRODUCT_STAFF, `${name} reached its service`);
  }
  const commands: [string, AdminRoute, string][] = [
    ['methods', { kind: 'methods' }, 'POST'],
    [`methods/${id}`, { kind: 'method', methodId: id }, 'PUT'],
    [`methods/${id}`, { kind: 'method', methodId: id }, 'DELETE'],
    ['products/7/config', { kind: 'config', productId }, 'POST'],
    ['products/7/config', { kind: 'config', productId }, 'PUT'],
    ['products/7/config', { kind: 'config', productId }, 'DELETE'],
    ['setup-status', { kind: 'setup-status' }, 'POST'],
    ['signing', { kind: 'signing' }, 'POST'],
  ];
  reached.length = 0;
  for (const [path, route, method] of commands)
    assert.equal(
      (await handleAdminRequest(request('packer', `/api/admin/${path}`, {}, method), services, route)).status,
      403,
      `${method} ${path}`,
    );
  assert.equal((await handlePreferencesRequest(request('packer', '/api/admin/preferences', {}), services)).status, 403);
  assert.equal((await handleMerchantMediaRequest(request('packer', '/media', {}), services, productId)).status, 403);
  assert.deepEqual(reached, []);
});

test('without read_orders on the app or the installation nobody opens orders, the owner included', async () => {
  for (const { authenticate } of [shopify(['write_products']), shopify(APP_SCOPES, ['write_products'])]) {
    const orders = purchases(authenticate);
    for (const route of ['', id, 'statistics', `${id}/artwork/${other}/download`, 'privacy'])
      await only([], route, 200, (person) => orders(person, route));
    await only([], 'attach', 200, (person) => orders(person, `${id}/artwork`, attachment));
    await only([], 'preview', 200, (person) => artwork(authenticate)(person, 'preview'));
    await only([], 'upload link', 201, uploadLink(authenticate));
  }
});

test('staff who read 20 orders at the same time each keep their own rights', async () => {
  const { authenticate } = shopify();
  const orders = purchases(authenticate);
  const ids = Array.from({ length: 20 }, (_, index) => `${id.slice(0, -2)}${String(index).padStart(2, '0')}`);
  for (let round = 0; round < 2; round++)
    await Promise.all(
      ids.flatMap((purchaseId) =>
        people.map(async (person) => {
          const response = await orders(person, purchaseId);
          assert.equal(response.status, READERS.includes(person) ? 200 : 403, person);
          if (response.ok) assert.equal((await response.json()).financialStatus, person);
        }),
      ),
    );
});

test('order access taken away in Shopify stops artwork at once and other order reads within five minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const start = async () => {
    const { scopes, authenticate } = shopify();
    const orders = purchases(authenticate);
    assert.equal((await orders('full', id)).status, 200);
    scopes.set('full', ['write_products']);
    return { authenticate, orders };
  };
  const { orders } = await start();
  t.mock.timers.tick(5 * 60000 - 1);
  assert.equal((await orders('full', id)).status, 200);
  t.mock.timers.tick(1);
  assert.equal((await orders('full', id)).status, 403);

  for (const [name, call] of [
    ['order preview', ({ orders }) => orders('full', `${id}/artwork/${other}/preview`)],
    ['order download', ({ orders }) => orders('full', `${id}/artwork/${other}/download`)],
    ['attach', ({ orders }) => orders('full', `${id}/artwork`, attachment)],
    ['uploaded preview', ({ authenticate }) => artwork(authenticate)('full', 'preview')],
    ['uploaded download', ({ authenticate }) => artwork(authenticate)('full', 'download')],
    ['upload', ({ authenticate }) => artwork(authenticate)('full', 'begin')],
    ['upload link', ({ authenticate }) => uploadLink(authenticate)('full')],
  ] satisfies [string, (state: Awaited<ReturnType<typeof start>>) => Promise<Response>][])
    assert.equal((await call(await start())).status, 403, name);
});
