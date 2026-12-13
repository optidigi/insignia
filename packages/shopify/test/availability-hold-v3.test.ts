import {
  type AnyAvailabilityRestoreResult,
  type AnyProductAvailabilitySnapshot,
  AvailabilityProviderUnavailableError,
  isAvailabilityV3,
  type ProductAvailabilitySnapshotV3,
} from '@insignia/application';
import { aliased } from './aliased-reads.js';
import { graphqlRequest, record, required, roundTripFixture, string } from './fixture-assertions.js';

function compensation(value: AnyAvailabilityRestoreResult) {
  return 'compensation' in value ? value.compensation : undefined;
}
function v3Snapshot(value: AnyProductAvailabilitySnapshot): ProductAvailabilitySnapshotV3 {
  if (!isAvailabilityV3(value)) throw new Error('Expected v3 snapshot');
  return value;
}

import type { AvailabilityScope } from '@insignia/application';
import { expect, test, vi } from 'vitest';
import {
  AVAILABILITY_READ_REUSE_MAX_AGE_MS,
  type AvailabilityCallKind,
  createShopifyAvailabilityHoldV3Port,
} from '../src/availability-hold-v3.js';

const scope: AvailabilityScope = {
  shopId: 'synthetic-shop',
  installationGeneration: '7',
  shopifyShopId: 'gid://shopify/Shop/101',
  appClientId: 'a'.repeat(32),
};
const productId = 'gid://shopify/Product/202',
  publicationId = 'gid://shopify/Publication/303';
const now = () => new Date('2026-10-07T12:00:00.000Z');
const complete = { hasNextPage: false, hasPreviousPage: false };
const identity = {
  shop: { id: scope.shopifyShopId },
  currentAppInstallation: {
    app: { apiKey: scope.appClientId },
    accessScopes: ['read_products', 'write_products', 'read_publications'].map((handle) => ({ handle })),
  },
};
const product = (status = 'ACTIVE') => ({
  __typename: 'Product',
  id: productId,
  status,
  updatedAt: '2026-10-07T11:00:00Z',
  publishedAt: null,
  onlineStoreUrl: null,
  resourcePublications: {
    nodes:
      status === 'ACTIVE'
        ? [{ publication: { id: publicationId }, isPublished: true, publishDate: '2026-10-07T10:00:00Z' }]
        : [],
    pageInfo: complete,
  },
});
const anchor = () => ({
  __typename: 'Publication',
  id: publicationId,
  autoPublish: true,
  supportsFuturePublishing: false,
  includedProducts: { nodes: [{ id: productId }], pageInfo: complete },
});
test('PR47 hidden effective Publication is qualified by direct anchor without generic discovery', async () => {
  const requests: { query: string; variables: Record<string, unknown> }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const request = graphqlRequest(String(init?.body));
    requests.push(request);
    const data = request.query.includes('nodes(ids:')
      ? { ...identity, nodes: [anchor()] }
      : request.query.includes('publication(id:')
        ? { ...identity, publication: anchor() }
        : { ...identity, node: product(), publications: { nodes: [], pageInfo: { ...complete, endCursor: null } } };
    return new Response(JSON.stringify({ data }), { status: 200 });
  });
  const port = createShopifyAvailabilityHoldV3Port({
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain: 'synthetic.myshopify.com',
        accessToken: 'synthetic-token',
        accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
      }),
    },
    isCurrent: async () => true,
    fetchImpl: aliased(fetchImpl),
    now,
    timeoutMs: 10000,
  });
  const before = v3Snapshot(await port.snapshot(scope, productId));
  expect(before).toMatchObject({
    version: 'm5-product-availability-snapshot-v3',
    state: 'available',
    effectiveVisibility: { publishedPublicationIds: [publicationId] },
    effectiveAnchors: [
      { publicationId, resolved: true, productIncluded: true, autoPublish: true, supportsFuturePublishing: false },
    ],
  });
  expect(before).not.toHaveProperty('configuredIntent');
  expect(requests.every((r) => !r.query.includes('publications(') && !r.query.includes('catalogs('))).toBe(true);
});

test('acquire preserves the hidden anchor and accepts distinct ACK/readback updatedAt diagnostics', async () => {
  let state = 'ACTIVE',
    writes = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const r = graphqlRequest(String(init?.body));
    if (r.query.startsWith('mutation')) {
      writes++;
      state = string(record(r.variables.product).status);
      return new Response(
        JSON.stringify({
          data: {
            productUpdate: {
              product: {
                ...product(state),
                updatedAt: '2026-10-07T11:00:01Z',
              },
              userErrors: [],
            },
          },
        }),
      );
    }
    return new Response(
      JSON.stringify({
        data: r.query.includes('publication(id:')
          ? { ...identity, publication: anchor() }
          : {
              ...identity,
              node: {
                ...product(state),
                updatedAt: state === 'DRAFT' ? '2026-10-07T11:00:02Z' : '2026-10-07T11:00:00Z',
              },
            },
      }),
    );
  });
  const port = createShopifyAvailabilityHoldV3Port({
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain: 'synthetic.myshopify.com',
        accessToken: 'synthetic-token',
        accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
      }),
    },
    isCurrent: async () => true,
    fetchImpl: aliased(fetchImpl),
    now,
    timeoutMs: 10000,
  });
  const before = v3Snapshot(await port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const result = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'operation-v3-1',
    before,
    held: null,
  });
  expect(result.kind).toBe('HELD');
  expect(writes).toBe(1);
  if (result.kind !== 'HELD' || result.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
  expect(result.hold.held?.effectiveAnchors).toEqual(before.effectiveAnchors);
  expect(result.hold.held?.effectiveVisibility.publishedPublicationIds).toEqual([]);
  expect(result.hold.acquisitionAcknowledgement?.providerUpdatedAt).toBe('2026-10-07T11:00:01.000Z');
  expect(result.hold.held?.providerUpdatedAt).toBe('2026-10-07T11:00:02.000Z');
});

/** #446: Shopify throttling during hold reads (two merchant sessions on a dev store). */
function throttledStore(throttle: (read: number, state: string) => boolean, code = 'THROTTLED') {
  let state = 'ACTIVE',
    reads = 0,
    writes = 0;
  const throttled = {
    errors: [{ message: 'Throttled', extensions: { code } }],
    extensions: { cost: { requestedQueryCost: 2, throttleStatus: { currentlyAvailable: 0, restoreRate: 100 } } },
  };
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const r = graphqlRequest(String(init?.body));
    if (r.query.startsWith('mutation')) {
      writes++;
      state = string(record(r.variables.product).status);
      return new Response(JSON.stringify({ data: { productUpdate: { product: product(state), userErrors: [] } } }));
    }
    reads++;
    if (throttle(reads, state)) return new Response(JSON.stringify(throttled));
    return new Response(
      JSON.stringify({
        data: r.query.includes('publication(id:')
          ? { ...identity, publication: anchor() }
          : { ...identity, node: product(state) },
      }),
    );
  });
  const port = () =>
    createShopifyAvailabilityHoldV3Port({
      credentials: {
        acquire: async () => ({
          kind: 'usable',
          shopDomain: 'synthetic.myshopify.com',
          accessToken: 'synthetic-token',
          accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
        }),
      },
      isCurrent: async () => true,
      fetchImpl: aliased(fetchImpl),
      now,
      timeoutMs: 10000,
    });
  return {
    port,
    get reads() {
      return reads;
    },
    get writes() {
      return writes;
    },
    set state(value: string) {
      state = value;
    },
  };
}

test('#446: a briefly throttled read after the hold mutation is retried and yields an owned held receipt', async () => {
  let throttledReads = 0;
  const store = throttledStore((_read, state) => state === 'DRAFT' && throttledReads++ < 1);
  const port = store.port();
  const before = v3Snapshot(await port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const result = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'op-446',
    before,
    held: null,
  });
  expect(result.kind).toBe('HELD');
  expect(store.writes).toBe(1);
});

test('#446: a still-throttled hold observation is a retryable failure, not a conflict', async () => {
  let throttling = false;
  const store = throttledStore(() => throttling);
  const port = store.port();
  const before = v3Snapshot(await port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const acquired = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'op-446',
    before,
    held: null,
  });
  if (acquired.kind !== 'HELD' || acquired.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
  throttling = true;
  // Before the fix this resolved { kind: 'CONFLICT', current: null } and activation recorded OPERATOR_HOLD.
  const failure = store.port().observe(scope, acquired.hold);
  await expect(failure).rejects.toBeInstanceOf(AvailabilityProviderUnavailableError);
  await expect(failure).rejects.toMatchObject({ kind: 'throttled', transient: true });
  throttling = false;
  await expect(store.port().observe(scope, acquired.hold)).resolves.toMatchObject({ kind: 'HELD' });
  expect(store.writes).toBe(1);
});

test('#466: a failed pre-write restore read is NOT_DISPATCHED with no current and leaves the write slot', async () => {
  let throttling = false;
  const store = throttledStore(() => throttling);
  const port = store.port();
  const before = v3Snapshot(await port.snapshot(scope, productId));
  const acquired = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'op-466',
    before,
    held: null,
  });
  if (acquired.kind !== 'HELD' || acquired.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
  const hold = {
    ...acquired.hold,
    restorationClaim: {
      version: 'm5-availability-restoration-claim-v3' as const,
      scope,
      operationId: 'op-466',
      productId,
      restoreReserved: true as const,
      compensationReserved: true as const,
    },
  };
  throttling = true;
  const restorer = store.port();
  expect(await restorer.restore(scope, hold, acquired.current, () => true)).toEqual({
    kind: 'NOT_DISPATCHED',
    current: null,
  });
  expect(store.writes).toBe(1);
  throttling = false;
  // The same port may still restore: nothing was dispatched and the budget did not expire.
  expect((await restorer.restore(scope, hold, acquired.current, () => true)).kind).toBe('RESTORED');
  expect(store.writes).toBe(2);
});

test('#446 review: MAX_COST_EXCEEDED is not retried and an observation reports a conflict', async () => {
  let failing = false;
  const store = throttledStore(() => failing, 'MAX_COST_EXCEEDED');
  const port = store.port();
  const before = v3Snapshot(await port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const acquired = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'op-446-cost',
    before,
    held: null,
  });
  if (acquired.kind !== 'HELD' || acquired.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
  failing = true;
  const reads = store.reads;
  await expect(store.port().observe(scope, acquired.hold)).resolves.toMatchObject({ kind: 'CONFLICT', current: null });
  expect(store.reads - reads).toBe(1);
});

test('#436 (serial read): sales-channel reads run at most eight at once and a failure drains every started read', async () => {
  const channels = Array.from({ length: 12 }, (_, index) => `gid://shopify/Publication/${400 + index}`);
  let inFlight = 0,
    peak = 0,
    started = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const request = graphqlRequest(String(init?.body));
    if (!request.query.includes('publication(id:'))
      return new Response(
        JSON.stringify({
          data: {
            ...identity,
            node: {
              ...product(),
              resourcePublications: {
                nodes: channels.map((id) => ({
                  publication: { id },
                  isPublished: true,
                  publishDate: '2026-10-07T10:00:00Z',
                })),
                pageInfo: complete,
              },
            },
          },
        }),
      );
    const id = string(request.variables.publicationId);
    started++;
    peak = Math.max(peak, ++inFlight);
    try {
      // The first channel answers at once with another Publication; the rest answer later.
      if (id !== channels[0]) await new Promise((resolve) => setTimeout(resolve, 40));
      return new Response(
        JSON.stringify({ data: { ...identity, publication: { ...anchor(), id: id === channels[0] ? 'other' : id } } }),
      );
    } finally {
      inFlight--;
    }
  });
  const port = createShopifyAvailabilityHoldV3Port({
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain: 'synthetic.myshopify.com',
        accessToken: 'synthetic-token',
        accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
      }),
    },
    isCurrent: async () => true,
    fetchImpl,
    now,
    timeoutMs: 10000,
    readMode: 'serial',
  });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'owner_mismatch' });
  // Rejected only after every started sibling read settled; none started after the failure.
  expect(inFlight).toBe(0);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(started).toBeLessThanOrEqual(8);
});

type Scenario = {
  beforeWrite?: () => boolean;
  ackNonEffective?: 'acquire' | 'restore' | 'compensate';
  ackTiming?: { phase: 'acquire' | 'restore' | 'compensate'; publishDate: string; isPublished: boolean };
  missingAfterRestore?: boolean;
  extraAfterRestore?: boolean;
  onlineAfterRestore?: boolean;
  unsupportedAfterRestore?: boolean;
  unsupportedBefore?: boolean;
  ambiguous?: 'acquire' | 'restore' | 'compensate';
  removedAfterAcquire?: boolean;
  futureCapable?: boolean;
  timeCall?: <T>(kind: AvailabilityCallKind, run: () => Promise<T>) => Promise<T>;
};
function lifecycle(options: Scenario = {}) {
  let clock = options.ackTiming ? new Date('2026-10-07T12:09:54.968Z') : now();
  let state = 'ACTIVE',
    capabilityDrift = false,
    effectWhileHeld = false;
  const writes: string[] = [],
    requests: { query: string; variables: Record<string, unknown> }[] = [];
  const other = 'gid://shopify/Publication/304';
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const r = graphqlRequest(String(init?.body));
    requests.push(r);
    if (r.query.startsWith('mutation')) {
      state = string(record(r.variables.product).status);
      writes.push(state);
      if (
        (writes.length === 1 && options.ambiguous === 'acquire') ||
        (writes.length === 2 && options.ambiguous === 'restore') ||
        (writes.length === 3 && options.ambiguous === 'compensate')
      )
        throw new Error('synthetic lost response');
      const timing = options.ackTiming;
      const timed = timing && writes.length === { acquire: 1, restore: 2, compensate: 3 }[timing.phase];
      if (timed) clock = new Date('2026-10-07T12:09:57.978Z');
      return new Response(
        JSON.stringify({
          data: {
            productUpdate: {
              product: {
                ...product(state),
                updatedAt: '2026-10-07T11:00:01Z',
                ...(timed
                  ? {
                      resourcePublications: {
                        nodes: [
                          ...product(state).resourcePublications.nodes,
                          {
                            publication: { id: other },
                            isPublished: timing.isPublished,
                            publishDate: timing.publishDate,
                          },
                        ],
                        pageInfo: complete,
                      },
                    }
                  : {}),
                ...((writes.length === 1 && options.ackNonEffective === 'acquire') ||
                (writes.length === 2 && options.ackNonEffective === 'restore') ||
                (writes.length === 3 && options.ackNonEffective === 'compensate')
                  ? {
                      resourcePublications: {
                        nodes: [
                          ...product(state).resourcePublications.nodes,
                          { publication: { id: other }, isPublished: false, publishDate: '2099-01-01T00:00:00Z' },
                        ],
                        pageInfo: complete,
                      },
                    }
                  : {}),
              },
              userErrors: [],
            },
          },
        }),
      );
    }
    const publication = {
      ...anchor(),
      id: r.variables.publicationId,
      autoPublish: !capabilityDrift,
      supportsFuturePublishing: options.futureCapable ?? false,
      // The anchor read answers for the product it asks about, so another product can be read too.
      ...(typeof r.variables.productQuery === 'string'
        ? {
            includedProducts: {
              nodes: [{ id: `gid://shopify/Product/${r.variables.productQuery.slice('id:'.length)}` }],
              pageInfo: complete,
            },
          }
        : {}),
      ...(options.removedAfterAcquire && writes.length ? { includedProducts: { nodes: [], pageInfo: complete } } : {}),
    };
    const projected = product(state);
    if (options.missingAfterRestore && writes.includes('ACTIVE') && state === 'ACTIVE')
      projected.resourcePublications.nodes = [];
    if (options.extraAfterRestore && writes.includes('ACTIVE') && state === 'ACTIVE')
      projected.resourcePublications.nodes.push({
        publication: { id: other },
        isPublished: true,
        publishDate: '2026-10-07T11:30:00Z',
      });
    if (
      (options.unsupportedAfterRestore && writes.includes('ACTIVE') && state === 'ACTIVE') ||
      (options.unsupportedBefore && state === 'ACTIVE')
    )
      projected.resourcePublications.nodes.push({
        publication: { id: other },
        isPublished: false,
        publishDate: '2026-10-08T11:30:00Z',
      });
    if (effectWhileHeld && state === 'DRAFT')
      projected.resourcePublications.nodes = [
        { publication: { id: publicationId }, isPublished: true, publishDate: '2026-10-07T11:30:00Z' },
      ];
    const node = {
      ...projected,
      ...(options.onlineAfterRestore && writes.includes('ACTIVE') && state === 'ACTIVE'
        ? { publishedAt: '2026-10-07T11:30:00Z', onlineStoreUrl: 'https://synthetic.example/products/fixture' }
        : {}),
      updatedAt: '2026-10-07T11:00:02Z',
      ...(typeof r.variables.productId === 'string' ? { id: r.variables.productId } : {}),
    };
    return new Response(
      JSON.stringify({
        data: r.query.includes('publication(id:') ? { ...identity, publication } : { ...identity, node },
      }),
    );
  });
  const config = {
    credentials: {
      acquire: async () => ({
        kind: 'usable' as const,
        shopDomain: 'synthetic.myshopify.com',
        accessToken: 'synthetic-token',
        accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
      }),
    },
    isCurrent: async () => true,
    fetchImpl: aliased(fetchImpl),
    now: () => clock,
    timeoutMs: 10000,
    beforeWrite: options.beforeWrite,
    timeCall: options.timeCall,
  };
  const port = createShopifyAvailabilityHoldV3Port(config);
  return {
    port,
    writes,
    requests,
    fresh: () => createShopifyAvailabilityHoldV3Port(config),
    advanceClock: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    driftCapabilities: () => {
      capabilityDrift = true;
    },
    appearEffective: () => {
      effectWhileHeld = true;
    },
  };
}
async function acquiredFixture(options: Scenario = {}) {
  const f = lifecycle(options),
    before = v3Snapshot(await f.port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const acquired = await f.port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'fixture-v3',
    before,
    held: null,
  });
  if (acquired.kind !== 'HELD' || acquired.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
  const hold = {
    ...acquired.hold,
    restorationClaim: {
      version: 'm5-availability-restoration-claim-v3' as const,
      scope,
      operationId: 'fixture-v3',
      productId,
      restoreReserved: true as const,
      compensationReserved: true as const,
    },
  };
  return { ...f, hold, current: v3Snapshot(acquired.current) };
}
test('a proved pre-fetch denial does not consume the physical restoration write budget', async () => {
  let allowed = true;
  const f = await acquiredFixture({ beforeWrite: () => allowed });
  allowed = false;
  const first = await f.port.restore(scope, f.hold, f.current, () => allowed);
  expect(first.kind).toBe('NOT_DISPATCHED');
  expect(f.writes).toEqual(['DRAFT']);
  allowed = true;
  const restored = await f.port.restore(scope, f.hold, f.current, () => allowed);
  expect(restored.kind).toBe('RESTORED');
  expect(f.writes).toEqual(['DRAFT', 'ACTIVE']);
});
test('restore returns exact original effective membership despite different diagnostic timestamps', async () => {
  const { port, writes } = lifecycle();
  const before = v3Snapshot(await port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const acquired = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'restore-1',
    before,
    held: null,
  });
  if (acquired.kind !== 'HELD' || acquired.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
  const hold = {
    ...acquired.hold,
    restorationClaim: {
      version: 'm5-availability-restoration-claim-v3' as const,
      scope,
      operationId: 'restore-1',
      productId,
      restoreReserved: true as const,
      compensationReserved: true as const,
    },
  };
  const restored = await port.restore(scope, hold, acquired.current, () => true);
  expect(restored.kind).toBe('RESTORED');
  expect(v3Snapshot(required(restored.current)).version).toBe('m5-product-availability-snapshot-v3');
  expect(writes).toEqual(['DRAFT', 'ACTIVE']);
});

test('settled active restore with missing membership is compensated once and never restored again', async () => {
  const { port, writes } = lifecycle({ missingAfterRestore: true });
  const before = v3Snapshot(await port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const acquired = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'compensate-1',
    before,
    held: null,
  });
  if (acquired.kind !== 'HELD' || acquired.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
  const hold = {
    ...acquired.hold,
    restorationClaim: {
      version: 'm5-availability-restoration-claim-v3' as const,
      scope,
      operationId: 'compensate-1',
      productId,
      restoreReserved: true as const,
      compensationReserved: true as const,
    },
  };
  const result = await port.restore(scope, hold, acquired.current, () => true);
  expect(result.kind).toBe('REHELD_CONFLICT');
  if (!isAvailabilityV3(result.current) || !('compensation' in result)) throw new Error('no audit');
  expect(result.current.state).toBe('unavailable');
  expect(compensation(result)?.mismatch).toContain('effective_publication_ids');
  expect(compensation(result)?.restored.state).toBe('available');
  expect(compensation(result)?.acknowledgement?.state).toBe('unavailable');
  expect(writes).toEqual(['DRAFT', 'ACTIVE', 'DRAFT']);
  await expect(port.restore(scope, hold, acquired.current, () => true)).rejects.toMatchObject({
    kind: 'ambiguous_write',
  });
  expect(writes).toEqual(['DRAFT', 'ACTIVE', 'DRAFT']);
});

test.each(['extraAfterRestore', 'onlineAfterRestore', 'unsupportedAfterRestore'] as const)(
  'settled %s mismatch reholds exactly once',
  async (scenario) => {
    const f = await acquiredFixture({ [scenario]: true });
    const result = await f.port.restore(scope, f.hold, f.current, () => true);
    expect(result.kind).toBe('REHELD_CONFLICT');
    expect(f.writes).toEqual(['DRAFT', 'ACTIVE', 'DRAFT']);
    expect(result.current?.state).toBe('unavailable');
  },
);
test('lost restore ACK never compensates or retries even when provider status became ACTIVE', async () => {
  const f = await acquiredFixture({ ambiguous: 'restore' });
  const result = await f.port.restore(scope, f.hold, f.current, () => true);
  expect(result.kind).toBe('RESTORATION_PENDING');
  expect(result.current).toBeNull();
  expect(f.writes).toEqual(['DRAFT', 'ACTIVE']);
  const count = f.requests.length;
  await expect(f.port.restore(scope, f.hold, f.current, () => true)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  expect(f.requests).toHaveLength(count);
});
test('lost compensation ACK preserves restore audit and returns pending without retry', async () => {
  const f = await acquiredFixture({ missingAfterRestore: true, ambiguous: 'compensate' });
  const result = await f.port.restore(scope, f.hold, f.current, () => true);
  expect(result.kind).toBe('RESTORATION_PENDING');
  expect(f.writes).toEqual(['DRAFT', 'ACTIVE', 'DRAFT']);
  if (!('compensation' in result)) throw new Error('missing compensation audit');
  expect(compensation(result)?.restoreAcknowledgement.state).toBe('available');
  expect(compensation(result)?.acknowledgement).toBeNull();
});
test('lost acquisition is unattributable and adapter is quarantined without another observation', async () => {
  const f = lifecycle({ ambiguous: 'acquire' }),
    before = v3Snapshot(await f.port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  const hold = { version: 'm5-availability-hold-v3' as const, operationId: 'lost-acquire', before, held: null };
  await expect(f.port.acquire(scope, hold)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  const count = f.requests.length;
  await expect(f.port.acquire(scope, hold)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  expect(f.requests).toHaveLength(count);
  expect(f.writes).toEqual(['DRAFT']);
});
test('unsupported legacy false prestate blocks acquire with zero status writes', async () => {
  const f = lifecycle({ unsupportedBefore: true }),
    before = v3Snapshot(await f.port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  expect(
    (await f.port.acquire(scope, { version: 'm5-availability-hold-v3', operationId: 'scheduled', before, held: null }))
      .kind,
  ).toBe('CONFLICT');
  expect(f.writes).toEqual([]);
});
test('removed original inclusion after ACK conflicts without another mutation', async () => {
  const f = lifecycle({ removedAfterAcquire: true }),
    before = v3Snapshot(await f.port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong snapshot');
  expect(
    (await f.port.acquire(scope, { version: 'm5-availability-hold-v3', operationId: 'removed', before, held: null }))
      .kind,
  ).toBe('CONFLICT');
  expect(f.writes).toEqual(['DRAFT']);
});
test.each(['capability', 'effective'] as const)('held %s drift is conflict and never restored', async (kind) => {
  const f = await acquiredFixture();
  if (kind === 'capability') f.driftCapabilities();
  else f.appearEffective();
  expect((await f.port.observe(scope, f.hold)).kind).toBe('CONFLICT');
  expect((await f.port.restore(scope, f.hold, f.current, () => true)).kind).toBe('CONFLICT');
  expect(f.writes).toEqual(['DRAFT']);
});
test('fresh process observes exact persisted hold and unscheduled future-capable anchors restore', async () => {
  const f = await acquiredFixture({ futureCapable: true });
  const fresh = f.fresh(),
    persisted = roundTripFixture(f.hold);
  const observed = await fresh.observe(scope, persisted);
  expect(observed.kind).toBe('HELD');
  if (observed.kind !== 'HELD') throw new Error('not held');
  expect((await fresh.restore(scope, persisted, observed.current, () => true)).kind).toBe('RESTORED');
  expect(f.writes).toEqual(['DRAFT', 'ACTIVE']);
});
test('missing durable restore claim or denied dispatch fence produces no restore mutation', async () => {
  const f = await acquiredFixture();
  const { restorationClaim: _, ...unclaimed } = f.hold;
  await expect(f.port.restore(scope, unclaimed, f.current, () => true)).rejects.toMatchObject({
    kind: 'invalid_request',
  });
  expect((await f.port.restore(scope, f.hold, f.current, () => false)).kind).toBe('NOT_DISPATCHED');
  expect(f.writes).toEqual(['DRAFT']);
});

test('held non-DRAFT intent without an acquisition ACK cannot be adopted after restart', async () => {
  const f = await acquiredFixture();
  const { acquisitionAcknowledgement: _, ...unattributed } = f.hold;
  const calls = f.requests.length;
  await expect(f.fresh().observe(scope, unattributed)).rejects.toMatchObject({ kind: 'invalid_request' });
  expect(f.requests).toHaveLength(calls);
});

const credentials = {
  acquire: async () => ({
    kind: 'usable' as const,
    shopDomain: 'synthetic.myshopify.com',
    accessToken: 'synthetic-token',
    accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
  }),
};
test('#656 O2: anchor-only documents run boundedly and a failure drains every started document', async () => {
  // 64 effective channels: the product read, then three anchor-only documents of 16 together, then the
  // last 16 with the product readback. One anchor in the first anchor-only document fails.
  const channels = Array.from({ length: 64 }, (_, index) => `gid://shopify/Publication/${400 + index}`);
  let inFlight = 0,
    peak = 0,
    productDocuments = 0,
    anchorDocuments = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const request = graphqlRequest(String(init?.body));
    const data: Record<string, unknown> = { ...identity };
    if (request.variables.productId !== undefined) {
      productDocuments++;
      data.node = {
        ...product(),
        resourcePublications: {
          nodes: channels.map((id) => ({
            publication: { id },
            isPublished: true,
            publishDate: '2026-10-07T10:00:00Z',
          })),
          pageInfo: complete,
        },
      };
    } else anchorDocuments++;
    const ids = Object.entries(request.variables).filter(([key]) => /^a[0-9]+$/.test(key));
    for (const [key, id] of ids) data[key] = { ...anchor(), id: id === channels[0] ? 'other' : id };
    if (!ids.length) return Response.json({ data });
    peak = Math.max(peak, ++inFlight);
    try {
      // The document holding the first channel answers at once; the others answer later.
      if (!ids.some(([, id]) => id === channels[0])) await new Promise((resolve) => setTimeout(resolve, 40));
      return Response.json({ data });
    } finally {
      inFlight--;
    }
  });
  const port = createShopifyAvailabilityHoldV3Port({ credentials, isCurrent: async () => true, fetchImpl, now });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'owner_mismatch' });
  // Rejected only after every started document settled; the readback document never started.
  expect(inFlight).toBe(0);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(3);
  expect(anchorDocuments).toBeLessThanOrEqual(3);
  expect(productDocuments).toBe(1);
});

test.each([
  null,
  { ...anchor(), id: 'gid://shopify/Publication/999' },
  { ...anchor(), includedProducts: { nodes: [], pageInfo: complete } },
  { ...anchor(), includedProducts: { nodes: [{ id: productId }, { id: productId }], pageInfo: complete } },
  { ...anchor(), includedProducts: { nodes: [{ id: productId }], pageInfo: { ...complete, hasNextPage: true } } },
  { ...anchor(), includedProducts: { nodes: [{ id: productId }], pageInfo: { ...complete, hasPreviousPage: true } } },
  { ...anchor(), autoPublish: 'true' },
  { ...anchor(), supportsFuturePublishing: null },
])('unqualified exact anchor fails closed before any mutation %#', async (publication) => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const r = graphqlRequest(String(init?.body));
    expect(r.query).not.toMatch(/^mutation/);
    return Response.json({
      data: r.query.includes('publication(id:') ? { ...identity, publication } : { ...identity, node: product() },
    });
  });
  const transport = aliased(fetchImpl);
  const port = createShopifyAvailabilityHoldV3Port({
    credentials,
    isCurrent: async () => true,
    fetchImpl: transport,
    now,
  });
  await expect(port.snapshot(scope, productId)).rejects.toBeInstanceOf(Error);
  // The product read, then the anchor read with the product readback in one document.
  expect(transport.documents).toHaveLength(2);
});
test('65 effective IDs exceed the engineering anchor guard before direct queries or mutation', async () => {
  const node = {
    ...product(),
    resourcePublications: {
      nodes: Array.from({ length: 65 }, (_, i) => ({
        publication: { id: `gid://shopify/Publication/${100 + i}` },
        isPublished: true,
        publishDate: '2026-10-07T10:00:00Z',
      })),
      pageInfo: complete,
    },
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: { ...identity, node } }));
  const port = createShopifyAvailabilityHoldV3Port({
    credentials,
    isCurrent: async () => true,
    fetchImpl: aliased(fetchImpl),
    now,
  });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'provider_shape' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
test.each(['shop', 'app', 'grants'] as const)(
  'wrong current %s identity rejects before direct resolution',
  async (change) => {
    const data = { ...structuredClone(identity), node: product() };
    if (change === 'shop') data.shop.id = 'gid://shopify/Shop/999';
    else if (change === 'app') data.currentAppInstallation.app.apiKey = 'b'.repeat(32);
    else data.currentAppInstallation.accessScopes = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data }));
    const port = createShopifyAvailabilityHoldV3Port({
      credentials,
      isCurrent: async () => true,
      fetchImpl: aliased(fetchImpl),
      now,
    });
    await expect(port.snapshot(scope, productId)).rejects.toMatchObject({
      kind: change === 'grants' ? 'forbidden' : 'owner_mismatch',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  },
);
test('one high-level deadline expires before a slow response and permanently quarantines the adapter', async () => {
  let outbound = 0;
  const port = createShopifyAvailabilityHoldV3Port({
    credentials,
    isCurrent: async () => true,
    now,
    timeoutMs: 100,
    fetchImpl: aliased(async () => {
      outbound++;
      await new Promise((r) => setTimeout(r, 150));
      return Response.json({ data: { ...identity, node: product() } });
    }),
  });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'network_or_timeout' });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  await new Promise((r) => setTimeout(r, 160));
  expect(outbound).toBe(1);
});
test('expired credential preparation never reaches the external transport even when it later resolves', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: { ...identity, node: product() } }));
  const port = createShopifyAvailabilityHoldV3Port({
    credentials: {
      acquire: async () => {
        await new Promise((r) => setTimeout(r, 150));
        return credentials.acquire();
      },
    },
    isCurrent: async () => true,
    now,
    timeoutMs: 100,
    fetchImpl: aliased(fetchImpl),
  });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'network_or_timeout' });
  await new Promise((r) => setTimeout(r, 160));
  expect(fetchImpl).not.toHaveBeenCalled();
});
test('oversized provider body fails closed under the same operation budget', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(' '.repeat(128 * 1024 + 1)));
  const port = createShopifyAvailabilityHoldV3Port({
    credentials,
    isCurrent: async () => true,
    now,
    fetchImpl: aliased(fetchImpl),
  });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'provider_shape' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
test('original exact DRAFT needs no acquire or restore mutation', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: { ...identity, node: product('DRAFT') } }));
  const port = createShopifyAvailabilityHoldV3Port({
    credentials,
    isCurrent: async () => true,
    now,
    fetchImpl: aliased(fetchImpl),
  });
  const before = v3Snapshot(await port.snapshot(scope, productId));
  if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong version');
  const result = await port.acquire(scope, {
    version: 'm5-availability-hold-v3',
    operationId: 'draft',
    before,
    held: null,
  });
  if (result.kind !== 'HELD') throw new Error('not held');
  expect((await port.restore(scope, result.hold, result.current)).kind).toBe('RESTORED');
  expect(fetchImpl.mock.calls.every((call) => !String(call[1]?.body).includes('mutation '))).toBe(true);
});

test('quiescent wall-clock deadline expiry also denies every later provider request', async () => {
  let clock = now();
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: { ...identity, node: product() } }));
  const port = createShopifyAvailabilityHoldV3Port({
    now: () => clock,
    timeoutMs: 1000,
    isCurrent: async () => true,
    fetchImpl: aliased(fetchImpl),
    credentials: {
      acquire: async () => {
        clock = new Date(clock.getTime() + 1001);
        return credentials.acquire();
      },
    },
  });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'network_or_timeout' });
  await expect(port.snapshot(scope, productId)).rejects.toMatchObject({ kind: 'ambiguous_write' });
  expect(fetchImpl).not.toHaveBeenCalled();
});

for (const phase of ['acquire', 'restore'] as const) {
  test(`ACK-only unsupported legacy false evidence during ${phase} blocks success while retaining the settled receipt`, async () => {
    const f = lifecycle({ ackNonEffective: phase });
    const before = v3Snapshot(await f.port.snapshot(scope, productId));
    if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong version');
    const acquired = await f.port.acquire(scope, {
      version: 'm5-availability-hold-v3',
      operationId: 'ack-schedule',
      before,
      held: null,
    });
    if (phase === 'acquire') {
      expect(acquired.kind).toBe('CONFLICT');
      if (acquired.kind !== 'CONFLICT') throw new Error('expected conflict');
      expect(acquired.acknowledgement?.effectiveVisibility.publicationEvidence.some((p) => !p.isPublished)).toBe(true);
      expect(f.writes).toEqual(['DRAFT']);
    } else {
      if (acquired.kind !== 'HELD' || acquired.hold.version !== 'm5-availability-hold-v3') throw new Error('not held');
      const hold = {
        ...acquired.hold,
        restorationClaim: {
          version: 'm5-availability-restoration-claim-v3' as const,
          operationId: 'ack-schedule',
          scope,
          productId,
          restoreReserved: true as const,
          compensationReserved: true as const,
        },
      };
      const restored = await f.port.restore(scope, hold, acquired.current, () => true);
      expect(restored.kind).toBe('CONFLICT');
      expect(restored.acknowledgement?.effectiveVisibility.publicationEvidence.some((p) => !p.isPublished)).toBe(true);
      expect(compensation(restored)).toBeUndefined();
      expect(f.writes).toEqual(['DRAFT', 'ACTIVE']);
    }
  });
}
test('ACK-only unsupported legacy false evidence during compensation retains pending audit rather than claiming qualified rehold', async () => {
  const f = await acquiredFixture({ missingAfterRestore: true, ackNonEffective: 'compensate' });
  const result = await f.port.restore(scope, f.hold, f.current, () => true);
  expect(result.kind).toBe('RESTORATION_PENDING');
  expect(
    compensation(result)?.acknowledgement?.effectiveVisibility.publicationEvidence.some((p) => !p.isPublished),
  ).toBe(true);
  expect(f.writes).toEqual(['DRAFT', 'ACTIVE', 'DRAFT']);
});

test('a persisted HELD record cannot adopt unsupported legacy false acquisition ACK evidence on a fresh adapter', async () => {
  const f = await acquiredFixture();
  const ack = f.hold.acquisitionAcknowledgement;
  if (!ack) throw new Error('missing acquisition ACK');
  const hold = {
    ...f.hold,
    acquisitionAcknowledgement: {
      ...ack,
      effectiveVisibility: {
        ...ack.effectiveVisibility,
        publicationEvidence: [
          ...ack.effectiveVisibility.publicationEvidence,
          {
            publicationId: 'gid://shopify/Publication/999',
            isPublished: false,
            publishDate: '2099-01-01T00:00:00.000Z',
          },
        ],
      },
    },
  };
  const requests = f.requests.length;
  await expect(f.fresh().observe(scope, hold)).rejects.toMatchObject({ kind: 'invalid_request' });
  await expect(f.fresh().restore(scope, hold, f.current, () => true)).rejects.toMatchObject({
    kind: 'invalid_request',
  });
  expect(f.requests).toHaveLength(requests);
  expect(f.writes).toEqual(['DRAFT']);
});

test('an unsupported legacy false original in persisted HELD state blocks fresh observe and restore before transport', async () => {
  const f = await acquiredFixture();
  const unsupported = {
    publicationId: 'gid://shopify/Publication/999',
    isPublished: false,
    publishDate: '2099-01-01T00:00:00.000Z',
  };
  const hold = {
    ...f.hold,
    before: {
      ...f.hold.before,
      effectiveVisibility: {
        ...f.hold.before.effectiveVisibility,
        publicationEvidence: [...f.hold.before.effectiveVisibility.publicationEvidence, unsupported],
      },
      visibleScheduledOrStaged: [unsupported],
    },
  };
  const requests = f.requests.length;
  await expect(f.fresh().observe(scope, hold)).rejects.toMatchObject({ kind: 'invalid_request' });
  await expect(f.fresh().restore(scope, hold, f.current, () => true)).rejects.toMatchObject({
    kind: 'invalid_request',
  });
  expect(f.requests).toHaveLength(requests);
  expect(f.writes).toEqual(['DRAFT']);
});

test('persisted original DRAFT must itself be held-safe before no-write restore can be attributed', async () => {
  const f = await acquiredFixture();
  const hold = { ...f.hold, before: { ...f.hold.before, state: 'unavailable' as const } };
  const requests = f.requests.length;
  await expect(f.fresh().observe(scope, hold)).rejects.toMatchObject({ kind: 'invalid_request' });
  await expect(f.fresh().restore(scope, hold, f.current, () => true)).rejects.toMatchObject({
    kind: 'invalid_request',
  });
  expect(f.requests).toHaveLength(requests);
  expect(f.writes).toEqual(['DRAFT']);
});

test('a retained acquisition ACK without an owned held receipt cannot recreate acquisition on a fresh port', async () => {
  const f = await acquiredFixture();
  const requests = f.requests.length;
  const result = await f.fresh().acquire(scope, { ...f.hold, held: null });
  expect(result).toEqual({ kind: 'CONFLICT', current: null, acknowledgement: f.hold.acquisitionAcknowledgement });
  expect(f.requests).toHaveLength(requests);
  expect(f.writes).toEqual(['DRAFT']);
});

for (const unsupportedAck of [false, true]) {
  test(`unheld original DRAFT with retained ${unsupportedAck ? 'unsupported legacy false' : 'qualified'} ACK cannot regain authority`, async () => {
    const f = await acquiredFixture();
    const ack = f.hold.acquisitionAcknowledgement;
    if (!ack) throw new Error('expected ACK');
    const hold = {
      ...f.hold,
      before: f.current,
      held: null,
      acquisitionAcknowledgement: unsupportedAck
        ? {
            ...ack,
            effectiveVisibility: {
              ...ack.effectiveVisibility,
              publicationEvidence: [
                {
                  publicationId: 'gid://shopify/Publication/999',
                  isPublished: false,
                  publishDate: '2099-01-01T00:00:00.000Z',
                },
              ],
            },
          }
        : ack,
    };
    const requests = f.requests.length;
    expect(await f.fresh().observe(scope, hold)).toEqual({
      kind: 'CONFLICT',
      current: null,
      acknowledgement: hold.acquisitionAcknowledgement,
    });
    expect(await f.fresh().restore(scope, hold, hold.before)).toEqual({
      kind: 'CONFLICT',
      current: null,
      acknowledgement: hold.acquisitionAcknowledgement,
    });
    expect(f.requests).toHaveLength(requests);
    expect(f.writes).toEqual(['DRAFT']);
  });
}

for (const [publishDate, blocking] of [
  ['2026-10-07T12:09:56.000Z', false],
  ['2026-10-07T12:09:57.978Z', false],
  ['2026-10-07T12:09:57.979Z', true],
] as const) {
  test(`production snapshot classifies publication ${publishDate} at completed receipt`, async () => {
    let clock = new Date('2026-10-07T12:09:54.968Z');
    const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
      const request = graphqlRequest(String(init?.body));
      const node = product();
      required(node.resourcePublications.nodes[0]).publishDate = publishDate;
      clock = new Date('2026-10-07T12:09:57.978Z');
      return Response.json({
        data: request.query.includes('publication(id:')
          ? { ...identity, publication: anchor() }
          : { ...identity, node },
      });
    });
    const port = createShopifyAvailabilityHoldV3Port({
      credentials,
      isCurrent: async () => true,
      fetchImpl: aliased(fetchImpl),
      now: () => clock,
    });
    const current = v3Snapshot(await port.snapshot(scope, productId));
    if (current.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong version');
    expect(current.observedAt).toBe('2026-10-07T12:09:54.968Z');
    expect(current.receivedAt).toBe('2026-10-07T12:09:57.978Z');
    expect(current.visibleScheduledOrStaged).toHaveLength(blocking ? 1 : 0);
    expect(fetchImpl.mock.calls.every((call) => !String(call[1]?.body).includes('mutation '))).toBe(true);
  });
}

for (const phase of ['acquire', 'restore', 'compensate'] as const) {
  for (const control of [
    { name: 'canonical interval', publishDate: '2026-10-07T12:09:56.000Z', isPublished: true, qualified: true },
    { name: 'exact completion equality', publishDate: '2026-10-07T12:09:57.978Z', isPublished: true, qualified: true },
    { name: 'genuine future', publishDate: '2026-10-07T12:09:57.979Z', isPublished: true, qualified: false },
    {
      name: 'legacy false unsupported non-effective record',
      publishDate: '2026-10-07T12:09:56.000Z',
      isPublished: false,
      qualified: false,
    },
  ]) {
    test(`${phase} ACK completed timing: ${control.name}`, async () => {
      const options = {
        ackTiming: { phase, publishDate: control.publishDate, isPublished: control.isPublished },
        missingAfterRestore: phase === 'compensate',
      };
      if (phase === 'acquire') {
        const f = lifecycle(options);
        const before = v3Snapshot(await f.port.snapshot(scope, productId));
        if (before.version !== 'm5-product-availability-snapshot-v3') throw new Error('wrong version');
        const acquired = await f.port.acquire(scope, {
          version: 'm5-availability-hold-v3',
          operationId: 'timed-acquire',
          before,
          held: null,
        });
        expect(acquired.kind).toBe(control.qualified ? 'HELD' : 'CONFLICT');
        expect(f.writes).toEqual(['DRAFT']);
      } else {
        const f = await acquiredFixture(options);
        const restored = await f.port.restore(scope, f.hold, f.current, () => true);
        expect(restored.kind).toBe(
          phase === 'restore'
            ? control.qualified
              ? 'RESTORED'
              : 'CONFLICT'
            : control.qualified
              ? 'REHELD_CONFLICT'
              : 'RESTORATION_PENDING',
        );
        expect(f.writes).toEqual(phase === 'restore' ? ['DRAFT', 'ACTIVE'] : ['DRAFT', 'ACTIVE', 'DRAFT']);
        if (phase === 'restore') expect(compensation(restored)).toBeUndefined();
      }
    });
  }
}

test('expired request authority denies acquisition at the actual provider dispatch boundary', async () => {
  let allowed = true;
  const f = lifecycle({ beforeWrite: () => allowed });
  const before = v3Snapshot(await f.port.snapshot(scope, productId));
  const hold = { version: 'm5-availability-hold-v3' as const, operationId: 'guarded-acquire', before, held: null };
  allowed = false;
  await expect(f.port.acquire(scope, hold)).rejects.toMatchObject({ kind: 'not_dispatched' });
  expect(f.writes).toEqual([]);
});

// #656: a caller may hand back the port's own read in place of an identical one, within one step.
// Since #656 O2 an observation reads the product once, in the same document as its anchors.
const productReads = (requests: { query: string }[]) =>
  requests.filter((r) => !r.query.startsWith('mutation') && !r.query.includes('publication(id:')).length;
test('#656: the hold check after acquisition reuses its held readback; without it, it reads again', async () => {
  const f = await acquiredFixture();
  const reads = productReads(f.requests);
  const reused = await f.port.observe(scope, f.hold, f.current);
  expect(reused).toMatchObject({ kind: 'HELD', current: f.current });
  expect(productReads(f.requests)).toBe(reads);
  expect((await f.port.observe(scope, f.hold)).kind).toBe('HELD');
  expect(productReads(f.requests)).toBe(reads + 1);
});
test('#656: any status write since the read ends its reuse, even one refused before dispatch', async () => {
  const refused = await acquiredFixture();
  const notSent = await refused.port.restore(scope, refused.hold, refused.current, () => false, refused.current);
  expect(notSent.kind).toBe('NOT_DISPATCHED');
  expect(refused.writes).toEqual(['DRAFT']);
  const reads = productReads(refused.requests);
  expect((await refused.port.observe(scope, refused.hold, refused.current)).kind).toBe('HELD');
  expect(productReads(refused.requests)).toBe(reads + 1);

  // After the restore's ACTIVE write the earlier held read is stale: observe reads the product again.
  const f = await acquiredFixture();
  const restored = await f.port.restore(scope, f.hold, f.current, () => true, f.current);
  expect(restored.kind).toBe('RESTORED');
  expect(f.writes).toEqual(['DRAFT', 'ACTIVE']);
  const after = productReads(f.requests);
  const observed = await f.port.observe(scope, f.hold, f.current);
  expect(observed.kind).toBe('CONFLICT');
  expect(observed.current?.state).toBe('available');
  expect(productReads(f.requests)).toBe(after + 1);
});
test('#656: a copy, a changed snapshot, a read of other anchors or another port read is read again', async () => {
  const f = await acquiredFixture();
  const unanchored = v3Snapshot(await f.port.snapshot(scope, productId));
  const supplied: [string, ProductAvailabilitySnapshotV3, ReturnType<typeof f.fresh>][] = [
    ['copy', structuredClone(f.current), f.port],
    ['other anchors', unanchored, f.port],
    ['another port', f.current, f.fresh()],
  ];
  for (const [label, reuse, port] of supplied) {
    const reads = productReads(f.requests);
    expect((await port.observe(scope, f.hold, reuse)).kind, label).toBe('HELD');
    expect(productReads(f.requests), label).toBe(reads + 1);
  }
  // The port's own read, edited after it was returned, no longer matches what was read.
  const own = v3Snapshot(await f.port.snapshot(scope, productId, 'v3', [publicationId]));
  Object.assign(own, { observedAt: '2026-10-07T11:59:59.000Z' });
  const reads = productReads(f.requests);
  expect((await f.port.observe(scope, f.hold, own)).kind).toBe('HELD');
  expect(productReads(f.requests)).toBe(reads + 1);
});
test('#656: a read of another product, store scope or installation is read again', async () => {
  const f = await acquiredFixture();
  const anchors = [publicationId];
  const otherProduct = 'gid://shopify/Product/909';
  const supplied: [string, AvailabilityScope, string][] = [
    ['other product', scope, otherProduct],
    ['other shop', { ...scope, shopId: 'synthetic-other-shop' }, productId],
    ['other installation', { ...scope, installationGeneration: '8' }, productId],
  ];
  for (const [label, readScope, readProduct] of supplied) {
    const reuse = v3Snapshot(await f.port.snapshot(readScope, readProduct, 'v3', anchors));
    expect(reuse.productId, label).toBe(readProduct);
    const reads = productReads(f.requests);
    const observed = await f.port.observe(scope, f.hold, reuse);
    expect(observed.kind, label).toBe('HELD');
    expect(observed.current, label).not.toBe(reuse);
    expect(productReads(f.requests), label).toBe(reads + 1);
  }
});
test('#656: the restore reuses the observation just before it; a product change after it still fails closed', async () => {
  // A sales channel is removed after the observation the restore reuses, before its ACTIVE write
  // lands: the exact original readback after the write catches it and the product is re-held.
  const f = await acquiredFixture({ missingAfterRestore: true });
  const observed = await f.port.observe(scope, f.hold);
  if (observed.kind !== 'HELD') throw new Error('not held');
  const reads = productReads(f.requests);
  const result = await f.port.restore(scope, f.hold, observed.current, () => true, observed.current);
  expect(result.kind).toBe('REHELD_CONFLICT');
  expect(compensation(result)?.mismatch).toContain('effective_publication_ids');
  expect(result.current?.state).toBe('unavailable');
  expect(f.writes).toEqual(['DRAFT', 'ACTIVE', 'DRAFT']);
  // No pre-write read: the readback after the restore and after the re-hold, one product read each.
  expect(productReads(f.requests)).toBe(reads + 2);
});
test('#656: a read older than the reuse bound on the port clock is read again', async () => {
  expect(AVAILABILITY_READ_REUSE_MAX_AGE_MS).toBeLessThanOrEqual(5000);
  const f = await acquiredFixture();
  // At the bound the read still stands in.
  f.advanceClock(AVAILABILITY_READ_REUSE_MAX_AGE_MS);
  let reads = productReads(f.requests);
  expect(await f.port.observe(scope, f.hold, f.current)).toMatchObject({ kind: 'HELD', current: f.current });
  expect(productReads(f.requests)).toBe(reads);
  // One millisecond past it, the port reads the product again.
  f.advanceClock(1);
  reads = productReads(f.requests);
  const observed = await f.port.observe(scope, f.hold, f.current);
  expect(observed.kind).toBe('HELD');
  expect(observed.current).not.toBe(f.current);
  expect(productReads(f.requests)).toBe(reads + 1);
});
test('#656: a historical-version status write also ends every earlier read reuse', async () => {
  const f = await acquiredFixture();
  const historical = { ...f.hold, version: 'm5-availability-hold-v2' } as unknown as Parameters<
    typeof f.port.restore
  >[1];
  // Refused or not, a historical restore counts as a started status write.
  await f.port.restore(scope, historical, f.current).catch(() => undefined);
  const reads = productReads(f.requests);
  expect((await f.port.observe(scope, f.hold, f.current)).kind).toBe('HELD');
  expect(productReads(f.requests)).toBe(reads + 1);
});

test('#656 O4: each Shopify request is timed once by kind; reads after a status write are readbacks', async () => {
  const calls: string[] = [];
  const f = await acquiredFixture({
    missingAfterRestore: true,
    timeCall: async (kind, run) => {
      calls.push(`start ${kind}`);
      try {
        return await run();
      } finally {
        calls.push(`end ${kind}`);
      }
    },
  });
  // The snapshot (product and anchor documents), then acquire: its pre-write read, the DRAFT write, its readback.
  const reads = (n: number) =>
    Array.from({ length: n }, () => ['start availability-read', 'end availability-read']).flat();
  const acquisition = calls.splice(0);
  expect(acquisition.slice(-6)).toEqual([
    'start availability-read',
    'end availability-read',
    'start status-write',
    'end status-write',
    'start availability-readback',
    'end availability-readback',
  ]);
  expect(acquisition.slice(0, -6)).toEqual(reads(acquisition.slice(0, -6).length / 2));
  expect(acquisition.length).toBeGreaterThan(6);
  // A later operation starts with reads again; the restore's re-hold readbacks follow its writes.
  const observed = await f.port.observe(scope, f.hold);
  if (observed.kind !== 'HELD') throw new Error('not held');
  expect(calls.splice(0)).toEqual(reads(1));
  expect((await f.port.restore(scope, f.hold, observed.current, () => true, observed.current)).kind).toBe(
    'REHELD_CONFLICT',
  );
  expect(calls).toEqual([
    'start status-write',
    'end status-write',
    'start availability-readback',
    'end availability-readback',
    'start status-write',
    'end status-write',
    'start availability-readback',
    'end availability-readback',
  ]);
});
test('#656 O4: a timed status write refused before dispatch still reports its own failure', async () => {
  const kinds: [string, string][] = [];
  const f = await acquiredFixture({
    timeCall: async (kind, run) => {
      try {
        const value = await run();
        kinds.push([kind, 'ok']);
        return value;
      } catch (error) {
        kinds.push([kind, 'failed']);
        throw error;
      }
    },
  });
  kinds.length = 0;
  expect((await f.port.restore(scope, f.hold, f.current, () => false, f.current)).kind).toBe('NOT_DISPATCHED');
  expect(kinds).toEqual([['status-write', 'failed']]);
  expect(f.writes).toEqual(['DRAFT']);
});
