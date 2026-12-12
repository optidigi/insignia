// #656 O2: one aliased document per availability read. These tests pin the document cost, the per-field
// fail-closed checks, the follow-up documents and snapshot equality with the serial read.
import {
  type AvailabilityScope,
  activationDigest,
  isAvailabilityV3,
  type ProductAvailabilitySnapshotV3,
} from '@insignia/application';
import { expect, test, vi } from 'vitest';
import {
  AVAILABILITY_V3_ANCHORS_PER_DOCUMENT,
  availabilityV3ReadDocuments,
  createShopifyAvailabilityHoldV3Port,
} from '../src/availability-hold-v3.js';
import { graphqlRequest } from './fixture-assertions.js';

const scope: AvailabilityScope = {
  shopId: 'synthetic-shop',
  installationGeneration: '7',
  shopifyShopId: 'gid://shopify/Shop/101',
  appClientId: 'a'.repeat(32),
};
const productId = 'gid://shopify/Product/202';
const publication = (n: number) => `gid://shopify/Publication/${n}`;
const complete = { hasNextPage: false, hasPreviousPage: false };
const identity = {
  shop: { id: scope.shopifyShopId },
  currentAppInstallation: {
    app: { apiKey: scope.appClientId },
    accessScopes: ['read_products', 'write_products', 'read_publications'].map((handle) => ({ handle })),
  },
};
const credentials = {
  acquire: async () => ({
    kind: 'usable' as const,
    shopDomain: 'synthetic.myshopify.com',
    accessToken: 'synthetic-token',
    accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
  }),
};
const now = () => new Date('2026-10-07T12:00:00.000Z');

/** Requested cost of a document under Shopify's published defaults (shopify.dev, API rate limits):
 * scalars and enums 0, objects 1, a connection sized by `first` (2 plus `first` times one item's cost,
 * plus its pageInfo object), inline fragments their selection. A list of objects that is not a
 * connection (accessScopes) has no size argument and counts as one object. */
function requestedCost(document: string): number {
  const tokens = document.match(/\.\.\.|[{}():,!$]|[A-Za-z_][A-Za-z0-9_]*|[0-9]+|"[^"]*"/g) ?? [];
  let at = 0;
  const next = () => tokens[at++]!;
  const peek = () => tokens[at];
  const skipParens = () => {
    const args: Record<string, string> = {};
    if (peek() !== '(') return args;
    next();
    while (peek() !== ')') {
      const name = next();
      if (peek() === ':') {
        next();
        args[name] = next();
      }
      if (peek() === ',') next();
    }
    next();
    return args;
  };
  // The cost of one selection set, `{` to `}`.
  const selection = (): number => {
    expect(next()).toBe('{');
    let cost = 0;
    while (peek() !== '}') {
      if (peek() === '...') {
        next();
        expect(next()).toBe('on');
        next();
        cost += selection();
        continue;
      }
      next(); // the field, or its alias
      if (peek() === ':') {
        next();
        next();
      }
      const args = skipParens();
      if (peek() !== '{') continue; // scalar or enum
      if (args.first !== undefined) {
        // A connection: its items (`nodes`) are multiplied by `first`, pageInfo counts once.
        expect(next()).toBe('{');
        let connection = 2;
        while (peek() !== '}') {
          const child = next();
          const item = 1 + selection();
          connection += child === 'nodes' || child === 'edges' ? Number(args.first) * item : item;
        }
        next();
        cost += connection;
      } else cost += 1 + selection();
    }
    next();
    return cost;
  };
  expect(next()).toBe('query');
  next();
  skipParens();
  const cost = selection();
  expect(at).toBe(tokens.length);
  return cost;
}

test('every aliased document is static and stays well inside Shopify’s 1,000-point query limit', () => {
  const { product, anchors } = availabilityV3ReadDocuments();
  expect(product).toHaveLength(AVAILABILITY_V3_ANCHORS_PER_DOCUMENT + 1);
  expect(anchors).toHaveLength(AVAILABILITY_V3_ANCHORS_PER_DOCUMENT);
  // The serial product read cost 508; each direct anchor read adds 6.
  expect(requestedCost(product[0]!)).toBe(508);
  for (const [n, document] of product.entries()) expect(requestedCost(document)).toBe(508 + 6 * n);
  for (const [i, document] of anchors.entries()) expect(requestedCost(document)).toBe(4 + 6 * (i + 1));
  const largest = Math.max(...product.map(requestedCost), ...anchors.map(requestedCost));
  expect(largest).toBe(604);
  // Headroom for Shopify's right to set manual costs on fields.
  expect(largest).toBeLessThanOrEqual(700);
  // Static: no value is interpolated into a document; IDs travel only as variables.
  for (const document of [...product, ...anchors]) {
    expect(document).not.toMatch(/gid:|"/);
    expect(document.match(/\$a[0-9]+:ID!/g)?.length ?? 0).toBe(
      document.match(/publication\(id:\$a[0-9]+\)/g)?.length ?? 0,
    );
  }
});

type Channel = { id: string; isPublished: boolean; publishDate: string };
type Store = {
  status: string;
  updatedAt?: string;
  channels: Channel[];
  publishedAt: string | null;
  onlineStoreUrl: string | null;
  capability: (id: string) => { autoPublish: boolean; supportsFuturePublishing: boolean };
};
const productOf = (store: Store) => ({
  __typename: 'Product',
  id: productId,
  status: store.status,
  updatedAt: store.updatedAt ?? '2026-10-07T11:00:00Z',
  publishedAt: store.publishedAt,
  onlineStoreUrl: store.onlineStoreUrl,
  resourcePublications: {
    nodes: store.channels.map((c) => ({
      publication: { id: c.id },
      isPublished: c.isPublished,
      publishDate: c.publishDate,
    })),
    pageInfo: complete,
  },
});
const anchorOf = (store: Store, id: string) => ({
  __typename: 'Publication',
  id,
  ...store.capability(id),
  includedProducts: { nodes: [{ id: productId }], pageInfo: complete },
});
/** One Shopify state answering both the serial documents and the aliased ones, field by field. */
function shopify(store: Store, edit?: (data: Record<string, unknown>, document: number) => void) {
  const documents: { query: string; variables: Record<string, unknown> }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url: unknown, init?: RequestInit) => {
    const request = graphqlRequest(String(init?.body));
    expect(request.query).not.toMatch(/^mutation/);
    documents.push(request);
    const data: Record<string, unknown> = { ...structuredClone(identity) };
    if (request.query.includes('node(id:$productId)')) data.node = productOf(store);
    if (typeof request.variables.publicationId === 'string')
      data.publication = anchorOf(store, request.variables.publicationId);
    for (const [key, id] of Object.entries(request.variables))
      if (/^a[0-9]+$/.test(key)) data[key] = anchorOf(store, String(id));
    const body: Record<string, unknown> = { data };
    edit?.(body, documents.length);
    return Response.json(body);
  });
  return { fetchImpl, documents };
}
const portFor = (fetchImpl: typeof fetch, readMode?: 'serial') =>
  createShopifyAvailabilityHoldV3Port({
    credentials,
    isCurrent: async () => true,
    fetchImpl,
    now,
    timeoutMs: 10000,
    ...(readMode ? { readMode } : {}),
  });
const v3 = (value: unknown): ProductAvailabilitySnapshotV3 => {
  if (!isAvailabilityV3(value as never)) throw new Error('Expected v3 snapshot');
  return value as ProductAvailabilitySnapshotV3;
};
const channels = (count: number, from = 300, publishDate = '2026-10-07T10:00:00Z'): Channel[] =>
  Array.from({ length: count }, (_, i) => ({ id: publication(from + i), isPublished: true, publishDate }));
const store = (overrides: Partial<Store> = {}): Store => ({
  status: 'ACTIVE',
  channels: channels(4),
  publishedAt: null,
  onlineStoreUrl: null,
  capability: (id) => ({ autoPublish: id.endsWith('1'), supportsFuturePublishing: !id.endsWith('2') }),
  ...overrides,
});
const ids = (list: Channel[]) => list.map((c) => c.id).sort();

const scenarios: [string, Store, string[]][] = [
  ['active, four channels, no anchors required', store(), []],
  ['active, four channels, those anchors required', store(), ids(channels(4))],
  ['held DRAFT, original anchors required', store({ status: 'DRAFT', channels: [] }), ids(channels(4))],
  [
    'online store presence and a visible scheduled channel',
    store({
      publishedAt: '2026-10-07T09:00:00Z',
      onlineStoreUrl: 'https://synthetic.example/products/fixture',
      channels: [...channels(2), { id: publication(399), isPublished: false, publishDate: '2026-10-08T00:00:00Z' }],
    }),
    [],
  ],
  ['40 channels: anchor-only follow-up documents', store({ channels: channels(40) }), []],
  ['20 required of 40 channels: a follow-up page', store({ channels: channels(40) }), ids(channels(20))],
  ['64 channels, all required: four documents of anchors', store({ channels: channels(64) }), ids(channels(64))],
  [
    'a required anchor the product no longer lists',
    store({ status: 'DRAFT', channels: channels(1) }),
    ids(channels(3)),
  ],
];
test.each(scenarios)('serial and aliased reads give identical snapshots and digests: %s', async (_, state, anchors) => {
  const serial = shopify(state),
    aliased = shopify(state);
  const a = v3(await portFor(serial.fetchImpl, 'serial').snapshot(scope, productId, 'v3', anchors));
  const b = v3(await portFor(aliased.fetchImpl).snapshot(scope, productId, 'v3', anchors));
  expect(b).toEqual(a);
  expect(activationDigest(b)).toBe(activationDigest(a));
  expect(b.effectiveDigest).toBe(a.effectiveDigest);
  expect(b.anchorDigest).toBe(a.anchorDigest);
  // Every effective anchor was read directly, in either read.
  const expected = [...new Set([...anchors, ...a.effectiveVisibility.publishedPublicationIds])].sort();
  expect(b.effectiveAnchors.map((x) => x.publicationId)).toEqual(expected);
  expect(aliased.documents.length).toBeLessThan(serial.documents.length);
});

test.each([
  // [scenario, required anchors, channels, documents the aliased read sends, serial requests]
  ['first read of a product with four channels', [], 4, 2, 6],
  ['hold check of a held product (original anchors known)', ids(channels(4)), 0, 1, 6],
  ['readback of a restored product (original anchors known)', ids(channels(4)), 4, 1, 6],
  ['first read of a product without channels', [], 0, 1, 1],
  ['40 channels, none known: product, two anchor-only, readback', [], 40, 4, 42],
  ['20 of 40 known: product with 16, readback with the other 24 in two', ids(channels(20)), 40, 3, 42],
] as const)('round trips per read: %s', async (_, anchors, count, aliasedDocuments, serialRequests) => {
  const state = store({ channels: channels(count) });
  const serial = shopify(state),
    aliased = shopify(state);
  await portFor(serial.fetchImpl, 'serial').snapshot(scope, productId, 'v3', [...anchors]);
  await portFor(aliased.fetchImpl).snapshot(scope, productId, 'v3', [...anchors]);
  expect(serial.documents).toHaveLength(serialRequests);
  expect(aliased.documents).toHaveLength(aliasedDocuments);
});

test('follow-up anchor documents are bracketed by a product readback whose frame must match', async () => {
  const state = store({ channels: channels(4) });
  // The product gains a channel between the first document and the readback.
  const changed = shopify(state, (_body, document) => {
    if (document === 1) state.channels.push(...channels(1, 350));
  });
  await expect(portFor(changed.fetchImpl).snapshot(scope, productId)).rejects.toMatchObject({
    kind: 'readback_mismatch',
  });
  expect(changed.documents.map((d) => d.variables.productId)).toEqual([productId, productId]);
});

test('after follow-up documents the snapshot is the readback, as in the serial read', async () => {
  // Only the diagnostic updatedAt changes after the first document: the frames match and both reads
  // return the readback's product read.
  const snapshotAfterChange = async (readMode?: 'serial') => {
    const state = store();
    const reads = shopify(state, (_body, document) => {
      if (document === 1) state.updatedAt = '2026-10-07T11:30:00Z';
    });
    return v3(await portFor(reads.fetchImpl, readMode).snapshot(scope, productId));
  };
  const aliased = await snapshotAfterChange();
  expect(aliased.providerUpdatedAt).toBe('2026-10-07T11:30:00.000Z');
  expect(aliased).toEqual(await snapshotAfterChange('serial'));
});

type Edit = (data: Record<string, unknown>, body: Record<string, unknown>) => void;
// Each fault targets the second anchor (alias a1, Publication 301), the product or the store identity.
const failures: [string, 'anchor' | 'product' | 'identity', Edit, string][] = [
  ['a null alias', 'anchor', (data) => (data.a1 = null), 'owner_mismatch'],
  ['a missing alias', 'anchor', (data) => delete data.a1, 'owner_mismatch'],
  [
    'another Publication under the alias',
    'anchor',
    (data) => (data.a1 = { ...(data.a1 as object), id: publication(999) }),
    'owner_mismatch',
  ],
  [
    'another type under the alias',
    'anchor',
    (data) => (data.a1 = { ...(data.a1 as object), __typename: 'Catalog' }),
    'owner_mismatch',
  ],
  [
    'a duplicate included product',
    'anchor',
    (data) =>
      ((data.a1 as Record<string, unknown>).includedProducts = {
        nodes: [{ id: productId }, { id: productId }],
        pageInfo: complete,
      }),
    'owner_mismatch',
  ],
  [
    'the product not included',
    'anchor',
    (data) => ((data.a1 as Record<string, unknown>).includedProducts = { nodes: [], pageInfo: complete }),
    'owner_mismatch',
  ],
  [
    'missing pageInfo',
    'anchor',
    (data) => ((data.a1 as Record<string, unknown>).includedProducts = { nodes: [{ id: productId }] }),
    'provider_shape',
  ],
  [
    'a further page',
    'anchor',
    (data) =>
      ((data.a1 as Record<string, unknown>).includedProducts = {
        nodes: [{ id: productId }],
        pageInfo: { ...complete, hasNextPage: true },
      }),
    'provider_shape',
  ],
  [
    'another product included',
    'anchor',
    (data) =>
      ((data.a1 as Record<string, unknown>).includedProducts = {
        nodes: [{ id: 'gid://shopify/Product/909' }],
        pageInfo: complete,
      }),
    'owner_mismatch',
  ],
  [
    'a null capability',
    'anchor',
    (data) => ((data.a1 as Record<string, unknown>).autoPublish = null),
    'provider_shape',
  ],
  [
    'a missing capability',
    'anchor',
    (data) => delete (data.a1 as Record<string, unknown>).autoPublish,
    'provider_shape',
  ],
  [
    'a null future-publishing capability',
    'anchor',
    (data) => ((data.a1 as Record<string, unknown>).supportsFuturePublishing = null),
    'provider_shape',
  ],
  [
    'a missing future-publishing capability',
    'anchor',
    (data) => delete (data.a1 as Record<string, unknown>).supportsFuturePublishing,
    'provider_shape',
  ],
  [
    'a partial error naming one alias',
    'anchor',
    (data, body) => {
      data.a1 = null;
      body.errors = [{ message: 'Internal error', path: ['a1'], extensions: { code: 'INTERNAL_SERVER_ERROR' } }];
    },
    'graphql_error',
  ],
  [
    'a permission error on one alias',
    'anchor',
    (data, body) => {
      data.a1 = null;
      body.errors = [
        { message: 'Access denied for publication field.', path: ['a1'], extensions: { code: 'ACCESS_DENIED' } },
      ];
    },
    'forbidden',
  ],
  ['a null product', 'product', (data) => (data.node = null), 'provider_shape'],
  [
    'another product',
    'product',
    (data) => (data.node = { ...(data.node as object), id: 'gid://shopify/Product/909' }),
    'owner_mismatch',
  ],
  [
    'a duplicate product channel',
    'product',
    (data) => {
      const connection = (data.node as { resourcePublications: { nodes: unknown[] } }).resourcePublications;
      connection.nodes = [...connection.nodes, connection.nodes[0]];
    },
    'provider_shape',
  ],
  [
    'a further page of product channels',
    'product',
    (data) =>
      ((data.node as { resourcePublications: Record<string, unknown> }).resourcePublications.pageInfo = {
        ...complete,
        hasNextPage: true,
      }),
    'provider_shape',
  ],
  [
    'another shop',
    'identity',
    (data) => ((data.shop as Record<string, unknown>).id = 'gid://shopify/Shop/999'),
    'owner_mismatch',
  ],
];
test.each(failures)('one field fails the whole aliased read closed: %s', async (_, target, edit, kind) => {
  // The hold check of a product whose four original anchors are known: one document of the product and
  // four aliases, with one fault.
  const state = store();
  const aliasedFault = () => shopify(state, (body) => edit(body.data as Record<string, unknown>, body));
  const aliased = aliasedFault();
  await expect(portFor(aliased.fetchImpl).snapshot(scope, productId, 'v3', ids(channels(4)))).rejects.toMatchObject({
    kind,
  });
  expect(aliased.documents).toHaveLength(1);
  expect(Object.keys(aliased.documents[0]!.variables).filter((key) => /^a[0-9]+$/.test(key))).toHaveLength(4);
  // The serial read fails closed with the same kind when the same fault is in its own request.
  const serialFault = () =>
    shopify(state, (body) => {
      const data = body.data as Record<string, unknown>;
      if (target === 'identity' || (target === 'product' && 'node' in data)) edit(data, body);
      else if (target === 'anchor' && (data.publication as { id?: string } | undefined)?.id === publication(301)) {
        data.a1 = data.publication;
        edit(data, body);
        data.publication = data.a1;
        delete data.a1;
      }
    });
  await expect(
    portFor(serialFault().fetchImpl, 'serial').snapshot(scope, productId, 'v3', ids(channels(4))),
  ).rejects.toMatchObject({ kind });
  // A hold check that meets the fault observes a conflict in either read mode; it never throws past it.
  const before = v3(await portFor(shopify(state).fetchImpl).snapshot(scope, productId));
  const hold = { version: 'm5-availability-hold-v3' as const, operationId: 'operation-o2', before, held: null };
  await expect(portFor(aliasedFault().fetchImpl).observe(scope, hold)).resolves.toEqual({
    kind: 'CONFLICT',
    current: null,
  });
  await expect(portFor(serialFault().fetchImpl, 'serial').observe(scope, hold)).resolves.toEqual({
    kind: 'CONFLICT',
    current: null,
  });
});

const foreignIdentities: [string, (data: Record<string, unknown>) => void][] = [
  [
    'another shop',
    (data) => {
      (data.shop as Record<string, unknown>).id = 'gid://shopify/Shop/999';
    },
  ],
  [
    'another app',
    (data) => {
      (data.currentAppInstallation as { app: Record<string, unknown> }).app.apiKey = 'b'.repeat(32);
    },
  ],
];
test.each(foreignIdentities)('an anchor-only follow-up document is identity-checked too: %s', async (_, edit) => {
  // 40 channels, none known: the product document, two anchor-only documents, then the readback.
  const state = store({ channels: channels(40) });
  const aliased = shopify(state, (body, document) => {
    if (document === 2) edit(body.data as Record<string, unknown>);
  });
  await expect(portFor(aliased.fetchImpl).snapshot(scope, productId)).rejects.toMatchObject({ kind: 'owner_mismatch' });
  expect(aliased.documents[1]!.variables.productId).toBeUndefined();
});

test('a failure in a follow-up anchor document fails the read with nothing after it', async () => {
  const state = store({ channels: channels(40) });
  const aliased = shopify(state, (body, document) => {
    if (document === 2) (body.data as Record<string, unknown>).a3 = null;
  });
  await expect(portFor(aliased.fetchImpl).snapshot(scope, productId)).rejects.toMatchObject({ kind: 'owner_mismatch' });
  // The readback document carrying the last anchors never started.
  expect(aliased.documents.filter((d) => d.variables.productId !== undefined)).toHaveLength(1);
});
