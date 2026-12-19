import type { AvailabilityHoldV3, AvailabilityScope } from '@insignia/application';
import { expect, test, vi } from 'vitest';
import { createShopifyAvailabilityHoldV3Port } from '../src/availability-hold-v3.js';
import type { AdminCredentialAcquire } from '../src/contextual-pricing.js';
import { graphqlRequest, record, required, string } from './fixture-assertions.js';

// What the port refuses, and what it does with an unclear answer, at each request of a hold. The
// product has no sales channel, so every read is one request:
//   snapshot 1 · acquire 2 (read) 3 (DRAFT write) 4 (readback) · restore 5 (read) 6 (write) 7 (readback)
const scope: AvailabilityScope = {
  shopId: 'synthetic-shop',
  installationGeneration: '7',
  shopifyShopId: 'gid://shopify/Shop/101',
  appClientId: 'a'.repeat(32),
};
const productId = 'gid://shopify/Product/202';
const start = Date.parse('2026-10-07T12:00:00.000Z');
const complete = { hasNextPage: false, hasPreviousPage: false };
const product = (status = 'ACTIVE') => ({
  __typename: 'Product',
  id: productId,
  status,
  updatedAt: '2026-10-07T11:00:00Z',
  publishedAt: null,
  onlineStoreUrl: null,
  resourcePublications: { nodes: [] as unknown[], pageInfo: complete },
});
const usable = {
  kind: 'usable' as const,
  shopDomain: 'synthetic.myshopify.com',
  accessToken: 'synthetic-token',
  accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
};
const identity = (grants = ['read_products', 'write_products', 'read_publications']) => ({
  shop: { id: scope.shopifyShopId },
  currentAppInstallation: {
    app: { apiKey: scope.appClientId },
    accessScopes: grants.map((handle) => ({ handle })),
  },
});
type Answer = () => Response | Promise<Response>;
const json = (body: unknown) => () => Response.json(body);
const status = (code: number) => () => new Response('synthetic-private-detail', { status: code });
const graphqlError = (code: string) =>
  json({ errors: [{ message: 'synthetic-private-detail', extensions: { code } }] });
const lost = () => Promise.reject(new Error('synthetic lost response'));

/** The deadline, in real time, of the tests that wait for it to pass. */
const shortMs = 500;
/** A store whose `answers[n]` replaces the answer to the port's n-th request. */
function store(answers: Record<number, Answer> = {}, original = 'ACTIVE', timeoutMs = 2000) {
  const s = { status: original, at: start };
  const writes: string[] = [];
  let requests = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init): Promise<Response> => {
    requests++;
    const request = graphqlRequest(String(init?.body));
    const write = request.query.startsWith('mutation');
    if (write) {
      s.status = string(record(request.variables.product).status);
      writes.push(s.status);
    }
    const answer = answers[requests];
    if (answer) return answer();
    return Response.json({
      data: write
        ? { productUpdate: { product: product(s.status), userErrors: [] } }
        : { ...identity(), node: product(s.status) },
    });
  });
  const acquireCredential = vi.fn(async (): Promise<AdminCredentialAcquire> => usable);
  const isCurrent = vi.fn(async (_scope: AvailabilityScope) => true);
  const port = createShopifyAvailabilityHoldV3Port({
    credentials: { acquire: acquireCredential },
    isCurrent,
    fetchImpl,
    now: () => new Date(s.at),
    timeoutMs,
  });
  const hold = async (): Promise<AvailabilityHoldV3> => ({
    version: 'm5-availability-hold-v3',
    operationId: 'op-1',
    before: await port.snapshot(scope, productId),
    held: null,
  });
  /** A claimed hold of the product, ready to restore. */
  const held = async () => {
    const acquired = await port.acquire(scope, await hold());
    if (acquired.kind !== 'HELD') throw new Error('fixture did not acquire');
    return {
      ...acquired.hold,
      held: acquired.current,
      restorationClaim: {
        version: 'm5-availability-restoration-claim-v3' as const,
        scope,
        operationId: 'op-1',
        productId,
        restoreReserved: true as const,
        compensationReserved: true as const,
      },
    };
  };
  return { port, fetchImpl, acquireCredential, isCurrent, writes, hold, held, store: s };
}

const channel = {
  publication: { id: 'gid://shopify/Publication/303' },
  isPublished: true,
  publishDate: '2026-10-07T10:00:00Z',
};
const channels = (nodes: unknown[], pageInfo: unknown = complete) => ({
  ...product(),
  resourcePublications: { nodes, pageInfo },
});
const malformedProducts: readonly [string, unknown][] = [
  ['no product', null],
  ['an unknown status', { ...product(), status: 'SYNTHETIC' }],
  ['no updatedAt', { ...product(), updatedAt: undefined }],
  ['an impossible date', { ...product(), updatedAt: '2026-02-30T11:00:00Z' }],
  ['no publishedAt', { ...product(), publishedAt: undefined }],
  ['no onlineStoreUrl', { ...product(), onlineStoreUrl: undefined }],
  ['a URL with credentials', { ...product(), onlineStoreUrl: 'https://user:synthetic@synthetic.example/products/x' }],
  ['a URL with a query', { ...product(), onlineStoreUrl: 'https://synthetic.example/products/x?token=synthetic' }],
  ['a further page', channels([], { hasNextPage: true, hasPreviousPage: false })],
  ['an earlier page', channels([], { hasNextPage: false, hasPreviousPage: true })],
  ['no page information', channels([], null)],
  ['a duplicate channel', channels([channel, channel])],
  ['a channel of another type', channels([{ ...channel, publication: { id: productId } }])],
  ['an untyped visibility', channels([{ ...channel, isPublished: 'true' }])],
  ['no publish date', channels([{ ...channel, publishDate: null }])],
  [
    'more than 250 channels',
    channels(
      Array.from({ length: 251 }, (_, i) => ({
        ...channel,
        publication: { id: `gid://shopify/Publication/${i + 1}` },
      })),
    ),
  ],
];
const productRead = (node: unknown) => json({ data: { ...identity(), node } });
const acknowledged = (node: unknown) => json({ data: { productUpdate: { product: node, userErrors: [] } } });
test.each(malformedProducts)('%s is no evidence for a snapshot, an acquisition or an observation', async (_, bad) => {
  await expect(store({ 1: productRead(bad) }).port.snapshot(scope, productId)).rejects.toMatchObject({
    kind: 'provider_shape',
  });
  const acquiring = store({ 3: acknowledged(bad) });
  await expect(acquiring.port.acquire(scope, await acquiring.hold())).rejects.toMatchObject({
    kind: 'ambiguous_write',
  });
  expect(acquiring.writes).toEqual(['DRAFT']);
  const observing = store({ 5: productRead(bad) });
  expect(await observing.port.observe(scope, await observing.held())).toEqual({ kind: 'CONFLICT', current: null });
  expect(observing.writes).toEqual(['DRAFT']);
});

test.each([
  ['HTTP 401', status(401), 'unauthorized'],
  ['HTTP 403', status(403), 'forbidden'],
  ['HTTP 429', status(429), 'throttled'],
  ['HTTP 503', status(503), 'provider_unavailable'],
  ['HTTP 400', status(400), 'graphql_error'],
  ['a lost response', lost, 'network_or_timeout'],
  ['a body that is not JSON', () => new Response('{'), 'provider_shape'],
  ['a null body', json(null), 'provider_shape'],
  ['an empty error list', json({ errors: [] }), 'provider_shape'],
  ['an untyped error', json({ errors: [null] }), 'provider_shape'],
  ['GraphQL THROTTLED', graphqlError('THROTTLED'), 'throttled'],
  ['GraphQL MAX_COST_EXCEEDED', graphqlError('MAX_COST_EXCEEDED'), 'query_cost_exceeded'],
  ['GraphQL ACCESS_DENIED', graphqlError('ACCESS_DENIED'), 'forbidden'],
  ['another GraphQL error', graphqlError('OTHER'), 'graphql_error'],
  ['another product', productRead({ ...product(), id: 'gid://shopify/Product/999' }), 'owner_mismatch'],
  ['another type', productRead({ ...product(), __typename: 'ProductVariant' }), 'owner_mismatch'],
  [
    'no write grant',
    json({ data: { ...identity(['read_products', 'read_publications']), node: product() } }),
    'forbidden',
  ],
] as const)('%s at a read is one typed failure without private detail, and never a write', async (_, answer, kind) => {
  await expect(store({ 1: answer }).port.snapshot(scope, productId)).rejects.toMatchObject({
    kind,
    message: `Shopify availability hold failed: ${kind}`,
  });
  const acquiring = store({ 2: answer });
  await expect(acquiring.port.acquire(scope, await acquiring.hold())).rejects.toMatchObject({ kind });
  expect(acquiring.writes).toEqual([]);
  const restoring = store({ 5: answer });
  const hold = await restoring.held();
  expect(await restoring.port.restore(scope, hold, hold.held, () => true)).toEqual({
    kind: 'NOT_DISPATCHED',
    current: null,
  });
  expect(restoring.writes).toEqual(['DRAFT']);
});

test.each([
  ['HTTP 429', status(429)],
  ['HTTP 503', status(503)],
  ['a lost response', lost],
  ['no answer before the deadline', () => new Promise<Response>(() => {})],
  [
    'a user error',
    json({ data: { productUpdate: { product: null, userErrors: [{ field: ['status'], message: 'x' }] } } }),
  ],
  ['an untyped user error', json({ data: { productUpdate: { product: product('DRAFT'), userErrors: [null] } } })],
  ['no user errors field', json({ data: { productUpdate: { product: product('DRAFT') } } })],
  ['no mutation result', json({ data: {} })],
  ['another product', acknowledged({ ...product('DRAFT'), id: 'gid://shopify/Product/999' })],
  ['another status', acknowledged(product('ARCHIVED'))],
  ['a version from the future', acknowledged({ ...product('DRAFT'), updatedAt: '2026-10-07T13:00:00Z' })],
] as const)('%s to a status write is unclear: no readback, no second write, the port is closed', async (_, answer) => {
  const acquiring = store({ 3: answer }, 'ACTIVE', shortMs);
  const intent = await acquiring.hold();
  await expect(acquiring.port.acquire(scope, intent)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  await expect(acquiring.port.observe(scope, intent)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  expect(acquiring.fetchImpl).toHaveBeenCalledTimes(3);
  const restoring = store({ 6: answer }, 'ACTIVE', shortMs);
  const hold = await restoring.held();
  expect(await restoring.port.restore(scope, hold, hold.held, () => true)).toEqual({
    kind: 'RESTORATION_PENDING',
    current: null,
  });
  await expect(restoring.port.observe(scope, hold)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  expect(restoring.fetchImpl).toHaveBeenCalledTimes(6);
});

test('a lost readback keeps the settled acknowledgement and never repeats the write', async () => {
  const acquiring = store({ 4: lost });
  expect(await acquiring.port.acquire(scope, await acquiring.hold())).toMatchObject({
    kind: 'CONFLICT',
    current: null,
    acknowledgement: { state: 'unavailable' },
  });
  expect(acquiring.writes).toEqual(['DRAFT']);
  const restoring = store({ 7: lost });
  const hold = await restoring.held();
  expect(await restoring.port.restore(scope, hold, hold.held, () => true)).toMatchObject({
    kind: 'RESTORATION_PENDING',
    current: null,
    acknowledgement: { state: 'available' },
  });
  expect(restoring.writes).toEqual(['DRAFT', 'ACTIVE']);
});

test.each([
  ['missing', { kind: 'missing' }, 'credential_missing'],
  ['inactive', { kind: 'inactive' }, 'credential_inactive'],
  ['needing reauthorization', { kind: 'reauth_required' }, 'reauth_required'],
  ['temporarily unavailable', { kind: 'temporarily_unavailable' }, 'provider_unavailable'],
  ['for a host outside Shopify', { ...usable, shopDomain: 'outside.example' }, 'credential_inactive'],
  ['with an empty token', { ...usable, accessToken: '' }, 'credential_inactive'],
  ['with a header break in its token', { ...usable, accessToken: 'synthetic\nheader' }, 'credential_inactive'],
  ['with an oversized token', { ...usable, accessToken: 's'.repeat(8193) }, 'credential_inactive'],
  ['with an invalid expiry', { ...usable, accessExpiresAt: new Date('invalid') }, 'credential_inactive'],
  ['expiring in 30 seconds', { ...usable, accessExpiresAt: new Date(start + 30_000) }, 'credential_inactive'],
] as const)('a credential %s sends nothing', async (_, credential, kind) => {
  const f = store();
  f.acquireCredential.mockResolvedValue(credential);
  await expect(f.port.snapshot(scope, productId)).rejects.toMatchObject({ kind });
  expect(f.fetchImpl).not.toHaveBeenCalled();
});

test('an inactive or replaced installation sends nothing, and one revoked during a request gets no evidence', async () => {
  const inactive = store();
  inactive.isCurrent.mockResolvedValue(false);
  await expect(inactive.port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'credential_inactive' });
  expect(inactive.acquireCredential).not.toHaveBeenCalled();
  expect(inactive.fetchImpl).not.toHaveBeenCalled();
  const revoked = store();
  revoked.isCurrent.mockImplementation(async () => revoked.fetchImpl.mock.calls.length === 0);
  await expect(revoked.port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'credential_inactive' });
  const rotated = store();
  rotated.acquireCredential.mockImplementation(async () =>
    rotated.fetchImpl.mock.calls.length ? { ...usable, accessToken: 'synthetic-rotated-token' } : usable,
  );
  await expect(rotated.port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'credential_inactive' });
  // Revoked after the pre-write read (its two later checks pass): no write. During the write: no readback.
  const before = store();
  const intent = await before.hold();
  let checks = 0;
  before.isCurrent.mockImplementation(async () => before.fetchImpl.mock.calls.length < 2 || ++checks <= 2);
  await expect(before.port.acquire(scope, intent)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  expect(before.writes).toEqual([]);
  const during = store();
  const held = await during.hold();
  during.isCurrent.mockImplementation(async () => during.writes.length === 0);
  await expect(during.port.acquire(scope, held)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  expect(during.writes).toEqual(['DRAFT']);
  expect(during.fetchImpl).toHaveBeenCalledTimes(3);
});

test('a restoration whose credential source throws or is too late is known not dispatched', async () => {
  for (const failure of [() => Promise.reject(new Error('synthetic')), () => new Promise<never>(() => {})]) {
    const f = store({}, 'ACTIVE', shortMs);
    const hold = await f.held();
    let calls = 0;
    f.acquireCredential.mockImplementation(async () => (++calls === 3 ? failure() : usable));
    expect((await f.port.restore(scope, hold, hold.held, () => true)).kind).toBe('NOT_DISPATCHED');
    expect(f.writes).toEqual(['DRAFT']);
  }
});

test('the deadline covers the installation check, the credential source and a stalled body', async () => {
  const check = store({}, 'ACTIVE', shortMs);
  check.isCurrent.mockImplementation(() => new Promise(() => {}));
  const source = store({}, 'ACTIVE', shortMs);
  source.acquireCredential.mockImplementation(() => new Promise(() => {}));
  const stalled = () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }));
  const body = store({ 1: stalled }, 'ACTIVE', shortMs);
  await Promise.all(
    [check, source, body].map((f) =>
      expect(f.port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'network_or_timeout' }),
    ),
  );
  expect(check.fetchImpl).not.toHaveBeenCalled();
  expect(source.fetchImpl).not.toHaveBeenCalled();
});

test.each([
  ['ACTIVE', 'available'],
  ['ARCHIVED', 'archived'],
  ['UNLISTED', 'unlisted'],
])('an original %s product is held as DRAFT and returned to its own status', async (original, state) => {
  const f = store({}, original);
  const hold = await f.held();
  expect(await f.port.restore(scope, hold, hold.held, () => true)).toMatchObject({
    kind: 'RESTORED',
    current: { state },
  });
  expect(f.writes).toEqual(['DRAFT', original]);
});

test('a merchant status change while held is a conflict and is not overwritten', async () => {
  const f = store({}, 'UNLISTED');
  const hold = await f.held();
  f.store.status = 'ACTIVE';
  expect(await f.port.observe(scope, hold)).toMatchObject({ kind: 'CONFLICT', current: { state: 'available' } });
  expect(await f.port.restore(scope, hold, hold.held, () => true)).toMatchObject({ kind: 'CONFLICT' });
  expect(f.writes).toEqual(['DRAFT']);
});

test('a product changed since the snapshot is not held; a DRAFT without held evidence is not restored', async () => {
  const f = store();
  const intent = await f.hold();
  f.store.status = 'ARCHIVED';
  expect((await f.port.acquire(scope, intent)).kind).toBe('CONFLICT');
  f.store.status = 'DRAFT';
  const draft = await f.port.snapshot(scope, productId);
  expect((await f.port.observe(scope, intent)).kind).toBe('CONFLICT');
  expect((await f.port.restore(scope, intent, draft, () => true)).kind).toBe('CONFLICT');
  // The caller's expected state must be the held one too.
  const owned = store();
  const hold = await owned.held();
  expect((await owned.port.restore(scope, hold, hold.before, () => true)).kind).toBe('CONFLICT');
  expect([f.writes, owned.writes]).toEqual([[], ['DRAFT']]);
});

test('a provider version written during the request is accepted up to the receipt, never after it', async () => {
  const at = (updatedAt: string, elapsed: number) => {
    const f: ReturnType<typeof store> = store(
      {
        1: () => {
          f.store.at += elapsed;
          return productRead({ ...product(), updatedAt })();
        },
      },
      'ACTIVE',
      8000,
    );
    return f.port.snapshot(scope, productId);
  };
  expect(await at('2026-10-07T12:00:00.500Z', 1000)).toMatchObject({
    observedAt: '2026-10-07T12:00:00.000Z',
    receivedAt: '2026-10-07T12:00:01.000Z',
    providerUpdatedAt: '2026-10-07T12:00:00.500Z',
  });
  await expect(at('2026-10-07T12:00:01.001Z', 1000)).rejects.toMatchObject({ kind: 'provider_shape' });
  await expect(at('2026-10-07T11:00:00Z', -1)).rejects.toMatchObject({ kind: 'provider_shape' });
});

test('a request carries only the fenced credential to the pinned endpoint', async () => {
  const f = store();
  await f.port.snapshot(scope, productId);
  expect(f.acquireCredential).toHaveBeenCalledWith({ shopId: scope.shopId, installationGeneration: '7' });
  const [url, init] = required(f.fetchImpl.mock.calls[0]);
  expect(url).toBe('https://synthetic.myshopify.com/admin/api/2026-10/graphql.json');
  expect(init).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-shopify-access-token': 'synthetic-token' },
  });
});

test('an invalid configuration, scope, product or hold is refused before any credential or request', async () => {
  const f = store();
  const config = { credentials: { acquire: f.acquireCredential }, isCurrent: f.isCurrent };
  for (const bad of [
    ...[0, 99, 30_001, 100.5, Number.NaN].map((timeoutMs) => ({ ...config, timeoutMs })),
    { credentials: config.credentials },
    { isCurrent: f.isCurrent },
  ])
    expect(() => createShopifyAvailabilityHoldV3Port(bad as typeof config)).toThrowError(/invalid_request/);
  const refused = { kind: 'invalid_request' };
  const others = [
    { ...scope, installationGeneration: '8' },
    { ...scope, shopifyShopId: 'gid://shopify/Shop/999' },
    { ...scope, appClientId: 'b'.repeat(32) },
    { ...scope, shopId: 'other-shop' },
  ];
  for (const bad of [
    { ...scope, installationGeneration: '0' },
    { ...scope, shopifyShopId: productId },
    { ...scope, appClientId: '' },
    { ...scope, shopId: '' },
  ])
    await expect(f.port.snapshot(bad, productId)).rejects.toMatchObject(refused);
  await expect(f.port.snapshot(scope, 'not-a-product')).rejects.toMatchObject(refused);
  expect(f.acquireCredential).not.toHaveBeenCalled();
  const hold = await f.hold();
  const before = hold.before;
  const calls = [f.fetchImpl, f.acquireCredential, f.isCurrent].map((mock) => mock.mock.calls.length);
  const attempts: [AvailabilityScope, AvailabilityHoldV3][] = [
    ...others.map((other): [AvailabilityScope, AvailabilityHoldV3] => [other, hold]),
    ...(
      [
        { ...hold, operationId: '' },
        { ...hold, before: { ...before, productId: 'not-a-product' } },
        { ...hold, before: { ...before, effectiveDigest: 'f'.repeat(64) } },
        { ...hold, before: { ...before, receivedAt: 'not-a-date' } },
        { ...hold, before: { ...before, receivedAt: '2026-10-07T11:59:59.999Z' } },
        {
          ...hold,
          before: { ...before, observedAt: '2026-10-07T13:00:00.000Z', receivedAt: '2026-10-07T13:00:00.000Z' },
        },
        { ...hold, held: before },
        // No acknowledged DRAFT write: the held state cannot be attributed to this hold.
        { ...hold, held: { ...before, state: 'unavailable' } },
      ] as AvailabilityHoldV3[]
    ).map((bad): [AvailabilityScope, AvailabilityHoldV3] => [scope, bad]),
  ];
  for (const [target, bad] of attempts) {
    await expect(f.port.acquire(target, bad)).rejects.toMatchObject(refused);
    await expect(f.port.observe(target, bad)).rejects.toMatchObject(refused);
    await expect(f.port.restore(target, bad, before, () => true)).rejects.toMatchObject(refused);
  }
  expect([f.fetchImpl, f.acquireCredential, f.isCurrent].map((mock) => mock.mock.calls.length)).toEqual(calls);
});

test.each(['m5-availability-hold-v1', 'm5-availability-hold-v2'])(
  'a stored %s is refused by every operation without a credential, a check or a request',
  async (version) => {
    const f = store();
    const hold = await f.held();
    const retired = { ...hold, version } as unknown as AvailabilityHoldV3;
    const calls = () => [f.fetchImpl, f.acquireCredential, f.isCurrent].map((mock) => mock.mock.calls.length);
    const before = calls();
    const refused = { kind: 'invalid_request' };
    await expect(f.port.acquire(scope, retired)).rejects.toMatchObject(refused);
    await expect(f.port.observe(scope, retired)).rejects.toMatchObject(refused);
    await expect(f.port.restore(scope, retired, hold.held, () => true)).rejects.toMatchObject(refused);
    expect(calls()).toEqual(before);
    expect(f.writes).toEqual(['DRAFT']);
  },
);
