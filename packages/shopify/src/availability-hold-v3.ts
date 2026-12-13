import {
  AVAILABILITY_V3_ANCHOR_LIMIT,
  type AvailabilityCompensationReceiptV3,
  type AvailabilityHoldV3,
  type AvailabilityMutationAcknowledgementV3,
  type AvailabilityObservationV3,
  AvailabilityProviderUnavailableError,
  type AvailabilityRestoreResultV3,
  type AvailabilityScope,
  activationDigest,
  availabilityV3AcknowledgementQualified,
  availabilityV3HeldSafe,
  availabilityV3OwnedHeld,
  availabilityV3Qualified,
  canonicalPublicationIdsV3,
  effectiveSemanticsV3,
  isAvailabilityV3,
  type ProductAvailabilityHoldV3Port,
  type ProductAvailabilitySnapshotV3,
  sameAvailabilityV3,
  validAvailabilityAcknowledgementV3,
  validAvailabilityV3,
  visibleSchedulesV3,
} from '@insignia/application';
import {
  AVAILABILITY_ADMIN_API_VERSION,
  type createShopifyAvailabilityHoldPort,
  ShopifyAvailabilityHoldError,
} from './availability-hold.js';
import { createShopifyAvailabilityHoldV2Port } from './availability-hold-v2.js';

/** Read failures that observed nothing and may succeed later. */
const TRANSIENT_READ_FAILURES = new Set<ShopifyAvailabilityHoldError['kind']>([
  'throttled',
  'network_or_timeout',
  'provider_unavailable',
]);
/** Budget kept for the rest of an operation (and its readback) when waiting out throttling. */
const THROTTLE_RETRY_RESERVE_MS = 3000;
// Direct sales-channel reads in flight at once within one availability observation (#436).
// Each read also takes admin database connections (pool max 10), so keep the fan-out small.
const ANCHOR_READ_CONCURRENCY = 4;
/** #656 read reuse: the oldest snapshot, by its `receivedAt` on the port's clock, that may stand in for
 * a new read. Reuse spans no Shopify call, so a few milliseconds is typical; this bound is far under the
 * 30-second freshness rule and keeps a long-lived port from handing back an old read. */
export const AVAILABILITY_READ_REUSE_MAX_AGE_MS = 5000;
const fail = (kind: ConstructorParameters<typeof ShopifyAvailabilityHoldError>[0]): never => {
  throw new ShopifyAvailabilityHoldError(kind);
};
const record = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const gid = (kind: string, v: unknown) =>
  typeof v === 'string' && new RegExp(`^gid://shopify/${kind}/[1-9][0-9]{0,30}$`).test(v);
function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}
function timestamp(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    return fail('provider_shape');
  const normalized = new Date(value).toISOString();
  if (normalized.slice(0, 19) !== value.slice(0, 19)) return fail('provider_shape');
  return normalized;
}
function assertScope(scope: AvailabilityScope, productId: string): void {
  if (
    !scope ||
    typeof scope.shopId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(scope.shopId) ||
    typeof scope.installationGeneration !== 'string' ||
    !/^[1-9][0-9]{0,19}$/.test(scope.installationGeneration) ||
    !gid('Shop', scope.shopifyShopId) ||
    typeof scope.appClientId !== 'string' ||
    !/^[a-f0-9]{32}$/.test(scope.appClientId) ||
    !gid('Product', productId)
  )
    fail('invalid_request');
}
function sameScope(a: AvailabilityScope, b: AvailabilityScope): boolean {
  return (
    a.shopId === b.shopId &&
    a.installationGeneration === b.installationGeneration &&
    a.shopifyShopId === b.shopifyShopId &&
    a.appClientId === b.appClientId
  );
}
function connection(raw: unknown): Record<string, unknown>[] {
  const value = record(raw),
    page = record(value?.pageInfo);
  if (
    !value ||
    !Array.isArray(value.nodes) ||
    value.nodes.length > 250 ||
    page?.hasNextPage !== false ||
    page.hasPreviousPage !== false
  )
    return fail('provider_shape');
  return value.nodes.map((node: unknown) => record(node) ?? fail('provider_shape'));
}
function unwrap(status: number, raw: unknown): Record<string, unknown> {
  if (status === 401) return fail('unauthorized');
  if (status === 403) return fail('forbidden');
  if (status === 429) return fail('throttled');
  if (status >= 500) return fail('provider_unavailable');
  if (status !== 200) return fail('graphql_error');
  const body = record(raw);
  if (!body) return fail('provider_shape');
  if (body.errors !== undefined) {
    if (!Array.isArray(body.errors) || !body.errors.length) return fail('provider_shape');
    if (!body.errors.every((e: unknown) => typeof record(e)?.message === 'string')) return fail('provider_shape');
    const codes = body.errors.map((e: unknown) => record(record(e)?.extensions)?.code);
    if (codes.includes('THROTTLED')) {
      const error = new ShopifyAvailabilityHoldError('throttled');
      const cost = record(record(body.extensions)?.cost);
      const throttle = record(cost?.throttleStatus);
      const requested = Number(cost?.requestedQueryCost),
        available = Number(throttle?.currentlyAvailable),
        rate = Number(throttle?.restoreRate);
      if ([requested, available, rate].every(Number.isFinite) && rate > 0)
        Object.assign(error, { retryAfterMs: Math.ceil((Math.max(0, requested - available) / rate) * 1000) });
      throw error;
    }
    if (codes.includes('MAX_COST_EXCEEDED')) return fail('query_cost_exceeded');
    if (codes.includes('ACCESS_DENIED')) return fail('forbidden');
    return fail('graphql_error');
  }
  return record(body.data) ?? fail('provider_shape');
}
// Stable exact-ID documents; no generic Publication/Catalog discovery is authority.
// nodes(ids:) was not qualified from pinned schema documentation, so use bounded serial exact resolution.
const IDENTITY = `shop { id } currentAppInstallation { app { apiKey } accessScopes { handle } }`;
const PRODUCT_FIELDS = `__typename id status updatedAt publishedAt onlineStoreUrl
 resourcePublications(first:250, onlyPublished:false) { nodes { isPublished publishDate publication { id } } pageInfo { hasNextPage hasPreviousPage } }`;
const READ = `query InsigniaAvailabilityV3Product($productId:ID!) { ${IDENTITY} node(id:$productId) { ... on Product { ${PRODUCT_FIELDS} } } }`;
const ANCHOR_FIELDS = `__typename id autoPublish supportsFuturePublishing
 includedProducts(first:2, query:$productQuery) { nodes { id } pageInfo { hasNextPage hasPreviousPage } }`;
const ANCHOR = `query InsigniaAvailabilityV3Anchor($publicationId:ID!, $productQuery:String!) { ${IDENTITY}
 publication(id:$publicationId) { ${ANCHOR_FIELDS} } }`;
/** #656 O2: the most direct anchor reads one aliased document carries. With the product read, a document's
 * requested cost is at most 604 of Shopify's 1,000 points per query (the test computes it from the text). */
export const AVAILABILITY_V3_ANCHORS_PER_DOCUMENT = 16;
const alias = (index: number) => `a${index}`;
/** The exact-ID reads as one static document per anchor count: the product read (when `product`) and
 * `count` direct anchor reads under the aliases a0, a1, ... with matching variables. */
function aliasedDocument(product: boolean, count: number): string {
  const variables = [
    ...(product ? ['$productId:ID!'] : []),
    ...(count ? ['$productQuery:String!'] : []),
    ...Array.from({ length: count }, (_, i) => `$${alias(i)}:ID!`),
  ];
  const anchors = Array.from(
    { length: count },
    (_, i) => ` ${alias(i)}: publication(id:$${alias(i)}) { ${ANCHOR_FIELDS} }`,
  );
  return `query ${product ? 'InsigniaAvailabilityV3Product' : 'InsigniaAvailabilityV3Anchors'}(${variables.join(', ')}) { ${IDENTITY}${
    product ? ` node(id:$productId) { ... on Product { ${PRODUCT_FIELDS} } }` : ''
  }${anchors.join('')} }`;
}
const PRODUCT_DOCUMENTS = Array.from({ length: AVAILABILITY_V3_ANCHORS_PER_DOCUMENT + 1 }, (_, n) =>
  aliasedDocument(true, n),
);
const ANCHOR_DOCUMENTS = Array.from({ length: AVAILABILITY_V3_ANCHORS_PER_DOCUMENT + 1 }, (_, n) =>
  aliasedDocument(false, n),
);
/** The documents an aliased read may send, for tests (cost and shape). */
export const availabilityV3ReadDocuments = (): { product: readonly string[]; anchors: readonly string[] } => ({
  product: PRODUCT_DOCUMENTS,
  anchors: ANCHOR_DOCUMENTS.slice(1),
});
const UPDATE = `mutation InsigniaAvailabilityV3Status($product:ProductUpdateInput!) { productUpdate(product:$product) { product { ${PRODUCT_FIELDS} } userErrors { field message } } }`;
function productProjection(raw: unknown, productId: string) {
  const p = record(raw);
  if (!p) return fail('provider_shape');
  if (p.__typename !== 'Product' || p.id !== productId) return fail('owner_mismatch');
  const states = { ACTIVE: 'available', DRAFT: 'unavailable', ARCHIVED: 'archived', UNLISTED: 'unlisted' } as const;
  if (typeof p.status !== 'string' || !Object.hasOwn(states, p.status)) return fail('provider_shape');
  const nodes = connection(p.resourcePublications)
    .map((n) => {
      const id = record(n.publication)?.id;
      if (!gid('Publication', id) || typeof n.isPublished !== 'boolean') return fail('provider_shape');
      return { publicationId: id as string, isPublished: n.isPublished, publishDate: timestamp(n.publishDate) };
    })
    .sort((a, b) => (a.publicationId < b.publicationId ? -1 : a.publicationId > b.publicationId ? 1 : 0));
  if (new Set(nodes.map((p) => p.publicationId)).size !== nodes.length) return fail('provider_shape');
  const publishedAt = p.publishedAt === null ? null : timestamp(p.publishedAt);
  const url = p.onlineStoreUrl;
  if (url !== null) {
    if (typeof url !== 'string' || url.length > 2048) return fail('provider_shape');
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash)
        return fail('provider_shape');
    } catch {
      return fail('provider_shape');
    }
  }
  const effectiveVisibility = {
    publishedPublicationIds: nodes.filter((n) => n.isPublished).map((n) => n.publicationId),
    onlineStore: { publishedAtPresent: publishedAt !== null, urlPresent: url !== null },
    publicationEvidence: nodes,
    publishedAt,
    onlineStoreUrl: url as string | null,
  };
  return {
    state: states[p.status as keyof typeof states],
    providerUpdatedAt: timestamp(p.updatedAt),
    effectiveVisibility,
  };
}
/** #656 O4: what one Shopify request of the V3 port is. A readback is a read after a status write in the
 * same port operation (acquire, restore or its compensation). */
export type AvailabilityCallKind = 'availability-read' | 'availability-readback' | 'status-write';
export function createShopifyAvailabilityHoldV3Port(
  config: Parameters<typeof createShopifyAvailabilityHoldPort>[0] & {
    beforeWrite?: () => boolean;
    /** #656 O4: wraps each Shopify request of a V3 operation (each throttled attempt too), for timing. It must
     * run `run` once and return or throw what it does; it learns only the call's kind. */
    timeCall?: <T>(kind: AvailabilityCallKind, run: () => Promise<T>) => Promise<T>;
    /** 'serial' is the read before #656 O2 (one Shopify request per product read and per anchor). It is kept
     * for the recorded production replay and the equivalence test; production uses the aliased default. */
    readMode?: 'aliased' | 'serial';
  },
): ProductAvailabilityHoldV3Port {
  const legacy = createShopifyAvailabilityHoldV2Port(config);
  const now = config.now ?? (() => new Date());
  const time = () => {
    const date = now();
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return fail('invalid_request');
    return date.toISOString();
  };
  let busy = false,
    quarantined = false,
    // Whether the operation in progress has started a status write: its later reads are readbacks.
    operationWrote = false;
  function timed<T>(kind: AvailabilityCallKind, run: () => Promise<T>): Promise<T> {
    return config.timeCall ? config.timeCall(kind, run) : run();
  }
  const acquisitionAttempts = new Set<string>(),
    restorationAttempts = new Set<string>(),
    compensationAttempts = new Set<string>();
  const attemptKey = (scope: AvailabilityScope, hold: AvailabilityHoldV3) =>
    activationDigest({ scope, operationId: hold.operationId, productId: hold.before.productId });
  // #656: each snapshot this port read, with what it read (scope, product, anchors), how many status
  // writes the port had started by then, its digest and when it was received. Operations never overlap
  // (`busy`), so no write runs during a read. A caller's `reuse` stands in for an identical read only
  // while the first three still match and it is at most AVAILABILITY_READ_REUSE_MAX_AGE_MS old; any
  // status write, even one refused before dispatch or a historical-version write, ends every earlier
  // read's reuse.
  let statusWrites = 0;
  const reads = new WeakMap<object, { request: string; writes: number; digest: string; receivedAt: number }>();
  const readRequest = (scope: AvailabilityScope, productId: string, required: readonly string[]) =>
    activationDigest({
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      shopifyShopId: scope.shopifyShopId,
      appClientId: scope.appClientId,
      productId,
      required: [...required],
    });
  function reusable(
    reuse: unknown,
    scope: AvailabilityScope,
    productId: string,
    required: readonly string[],
  ): ProductAvailabilitySnapshotV3 | null {
    const entry = reuse !== null && typeof reuse === 'object' ? reads.get(reuse) : undefined;
    if (!entry || entry.writes !== statusWrites || entry.request !== readRequest(scope, productId, required))
      return null;
    const age = Date.parse(time()) - entry.receivedAt;
    if (!(age >= 0 && age <= AVAILABILITY_READ_REUSE_MAX_AGE_MS)) return null;
    try {
      return activationDigest(reuse) === entry.digest ? (reuse as ProductAvailabilitySnapshotV3) : null;
    } catch {
      return null;
    }
  }
  type Budget = { expires: number; clockExpires: number; expired: boolean };
  const check = (budget: Budget) => {
    if (budget.expired || performance.now() >= budget.expires || Date.parse(time()) >= budget.clockExpires) {
      budget.expired = true;
      return fail('network_or_timeout');
    }
  };
  async function operation<T>(action: (budget: Budget) => Promise<T>): Promise<T> {
    if (busy || quarantined) return fail('ambiguous_write');
    const ms = config.timeoutMs ?? 8000;
    if (!Number.isFinite(ms) || ms <= 0 || ms > 30000) return fail('invalid_request');
    busy = true;
    operationWrote = false;
    const budget = { expires: performance.now() + ms, clockExpires: Date.parse(time()) + ms, expired: false };
    try {
      return await action(budget);
    } finally {
      if (budget.expired) quarantined = true;
      busy = false;
    }
  }
  async function historical<T>(action: () => Promise<T>): Promise<T> {
    if (busy || quarantined) return fail('ambiguous_write');
    busy = true;
    try {
      return await action();
    } finally {
      busy = false;
    }
  }
  const credential = async (scope: AvailabilityScope, budget: Budget) => {
    check(budget);
    if ((await config.isCurrent(scope)) !== true) return fail('credential_inactive');
    check(budget);
    const token = await config.credentials.acquire({
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
    });
    check(budget);
    if (token.kind !== 'usable')
      return fail(
        token.kind === 'missing'
          ? 'credential_missing'
          : token.kind === 'reauth_required'
            ? 'reauth_required'
            : token.kind === 'inactive'
              ? 'credential_inactive'
              : 'provider_unavailable',
      );
    if (
      typeof token.shopDomain !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/.test(token.shopDomain) ||
      typeof token.accessToken !== 'string' ||
      !token.accessToken ||
      token.accessToken.length > 8192 ||
      hasControlCharacters(token.accessToken) ||
      !(token.accessExpiresAt instanceof Date) ||
      !Number.isFinite(token.accessExpiresAt.getTime()) ||
      token.accessExpiresAt.getTime() <= Date.parse(time()) + 30000
    )
      return fail('credential_inactive');
    if ((await config.isCurrent(scope)) !== true) return fail('credential_inactive');
    check(budget);
    return token;
  };
  /** Reads only (never the status mutation): a THROTTLED reply is retried at most twice,
   * after Shopify's advertised restore time, while enough of the operation budget remains. */
  async function executeRead(
    scope: AvailabilityScope,
    budget: Budget,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await timed(operationWrote ? 'availability-readback' : 'availability-read', () =>
          execute(scope, budget, query, variables),
        );
      } catch (error) {
        if (!(error instanceof ShopifyAvailabilityHoldError) || error.kind !== 'throttled' || attempt >= 3) throw error;
        const hinted = (error as { retryAfterMs?: unknown }).retryAfterMs;
        const delay = Math.min(1000, Math.max(100, typeof hinted === 'number' ? hinted : 250 * attempt));
        if (budget.expires - performance.now() < delay + THROTTLE_RETRY_RESERVE_MS) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
        check(budget);
      }
    }
  }
  async function execute(
    scope: AvailabilityScope,
    budget: Budget,
    query: string,
    variables: Record<string, unknown>,
    beforeSend?: () => boolean,
  ) {
    check(budget);
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let sent = false,
      settled = false;
    const preFailure = () =>
      query === UPDATE && !sent ? ('not_dispatched' as const) : ('network_or_timeout' as const);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          budget.expired = true;
          controller.abort();
          void reader?.cancel().catch(() => {});
          reject(new ShopifyAvailabilityHoldError(preFailure()));
        },
        Math.max(1, Math.min(budget.expires - performance.now(), budget.clockExpires - Date.parse(time()))),
      );
    });
    const request = (async () => {
      const token = await credential(scope, budget);
      check(budget);
      const body = JSON.stringify({ query, variables });
      if (query === UPDATE && beforeSend) {
        let approved = false;
        try {
          approved = beforeSend() === true;
        } catch {}
        if (!approved) return fail('not_dispatched');
      }
      check(budget);
      sent = true;
      // Only a status write that is actually sent makes the operation's later reads readbacks.
      if (query === UPDATE) operationWrote = true;
      const response = await (config.fetchImpl ?? fetch)(
        `https://${token.shopDomain}/admin/api/${AVAILABILITY_ADMIN_API_VERSION}/graphql.json`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-shopify-access-token': token.accessToken },
          body,
          redirect: 'error',
          signal: controller.signal,
        },
      );
      if (budget.expired) {
        await response.body?.cancel();
        return fail('network_or_timeout');
      }
      let raw: unknown = null;
      if (response.status === 200) {
        if (!response.body) return fail('provider_shape');
        reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            const next = await reader.read();
            check(budget);
            if (next.done) break;
            length += next.value.byteLength;
            if (length > 128 * 1024) {
              await reader.cancel();
              return fail('provider_shape');
            }
            chunks.push(next.value);
          }
        } finally {
          reader.releaseLock();
          reader = null;
        }
        try {
          raw = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
        } catch {
          return fail('provider_shape');
        }
      } else await response.body?.cancel();
      const current = await credential(scope, budget);
      if (current.shopDomain !== token.shopDomain || current.accessToken !== token.accessToken)
        return fail('credential_inactive');
      check(budget);
      return unwrap(response.status, raw);
    })().finally(() => {
      settled = true;
    });
    try {
      return await Promise.race([request, deadline]);
    } catch (error) {
      if (error instanceof ShopifyAvailabilityHoldError) throw error;
      return fail(preFailure());
    } finally {
      if (timer) clearTimeout(timer);
      if (!settled) quarantined = true;
    }
  }

  function identity(data: Record<string, unknown>, scope: AvailabilityScope) {
    if (
      record(data.shop)?.id !== scope.shopifyShopId ||
      record(record(data.currentAppInstallation)?.app)?.apiKey !== scope.appClientId
    )
      return fail('owner_mismatch');
    const scopes = record(data.currentAppInstallation)?.accessScopes;
    if (
      !Array.isArray(scopes) ||
      scopes.length > 256 ||
      !scopes.every(
        (s) => typeof record(s)?.handle === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(record(s)!.handle as string),
      ) ||
      new Set(scopes.map((s) => record(s)!.handle)).size !== scopes.length
    )
      return fail('provider_shape');
    if (
      !['read_products', 'write_products', 'read_publications'].every((h) =>
        scopes.some((s) => record(s)?.handle === h),
      )
    )
      return fail('forbidden');
  }
  const frame = (p: ReturnType<typeof productProjection>, at: string) => ({
    state: p.state,
    effective: effectiveSemanticsV3(p.effectiveVisibility),
    blockers: visibleSchedulesV3(p.effectiveVisibility, at).map((s) => ({
      publicationId: s.publicationId,
      isPublished: s.isPublished,
    })),
  });
  function anchorProjection(raw: unknown, publicationId: string, productId: string) {
    const pub = record(raw);
    if (!pub || pub.__typename !== 'Publication' || pub.id !== publicationId) return fail('owner_mismatch');
    if (typeof pub.autoPublish !== 'boolean' || typeof pub.supportsFuturePublishing !== 'boolean')
      return fail('provider_shape');
    const included = connection(pub.includedProducts);
    if (included.length !== 1 || included[0]!.id !== productId) return fail('owner_mismatch');
    return {
      publicationId,
      resolved: true as const,
      productIncluded: true as const,
      autoPublish: pub.autoPublish,
      supportsFuturePublishing: pub.supportsFuturePublishing,
    };
  }
  type Anchor = ProductAvailabilitySnapshotV3['effectiveAnchors'][number];
  /** Runs `tasks` with at most ANCHOR_READ_CONCURRENCY in flight. After a failure no further task starts,
   * every started task is drained before the first failure is rethrown, and results keep the task order. */
  async function bounded<T>(tasks: readonly (() => Promise<T>)[]): Promise<T[]> {
    const results: T[] = [];
    let failure: { reason: unknown } | null = null;
    let next = 0;
    await Promise.allSettled(
      Array.from({ length: Math.min(ANCHOR_READ_CONCURRENCY, tasks.length) }, async () => {
        while (!failure && next < tasks.length) {
          const index = next++;
          try {
            results[index] = await tasks[index]!();
          } catch (reason) {
            failure ??= { reason };
          }
        }
      }),
    );
    if (failure) throw (failure as { reason: unknown }).reason;
    return results;
  }
  function snapshotOf(
    scope: AvailabilityScope,
    productId: string,
    required: readonly string[],
    projection: ReturnType<typeof productProjection>,
    anchors: Anchor[],
    observedAt: string,
    receivedAt: string,
  ): ProductAvailabilitySnapshotV3 {
    const snapshot: ProductAvailabilitySnapshotV3 = {
      version: 'm5-product-availability-snapshot-v3',
      scope: { ...scope },
      productId,
      ...projection,
      effectiveAnchors: anchors,
      visibleScheduledOrStaged: visibleSchedulesV3(projection.effectiveVisibility, receivedAt),
      effectiveDigest: activationDigest(effectiveSemanticsV3(projection.effectiveVisibility)),
      anchorDigest: activationDigest(anchors),
      observedAt,
      receivedAt,
    };
    if (!validAvailabilityV3(snapshot)) return fail('provider_shape');
    reads.set(snapshot, {
      request: readRequest(scope, productId, required),
      writes: statusWrites,
      digest: activationDigest(snapshot),
      receivedAt: Date.parse(receivedAt),
    });
    return snapshot;
  }
  const effectiveIds = (required: readonly string[], projection: ReturnType<typeof productProjection>) => {
    const ids = [...new Set([...required, ...projection.effectiveVisibility.publishedPublicationIds])].sort();
    return ids.length > AVAILABILITY_V3_ANCHOR_LIMIT ? fail('provider_shape') : ids;
  };
  const read = (scope: AvailabilityScope, productId: string, budget: Budget, required: readonly string[] = []) =>
    config.readMode === 'serial'
      ? readSerial(scope, productId, budget, required)
      : readAliased(scope, productId, budget, required);
  /** The read before #656 O2: one product read, the direct anchor reads, then a product readback. */
  async function readSerial(
    scope: AvailabilityScope,
    productId: string,
    budget: Budget,
    required: readonly string[],
  ): Promise<ProductAvailabilitySnapshotV3> {
    assertScope(scope, productId);
    if (!canonicalPublicationIdsV3(required)) return fail('invalid_request');
    const observedAt = time();
    const first = await executeRead(scope, budget, READ, { productId });
    identity(first, scope);
    let projection = productProjection(first.node, productId);
    const ids = effectiveIds(required, projection);
    // The direct anchor reads are independent of each other and bracketed by the two product
    // reads, so up to ANCHOR_READ_CONCURRENCY run at once (#436).
    const anchors = await bounded(
      ids.map((publicationId) => async () => {
        const data = await executeRead(scope, budget, ANCHOR, {
          publicationId,
          productQuery: `id:${productId.split('/').at(-1)}`,
        });
        identity(data, scope);
        return anchorProjection(data.publication, publicationId, productId);
      }),
    );
    let receivedAt = time();
    if (ids.length) {
      const final = await executeRead(scope, budget, READ, { productId });
      identity(final, scope);
      const after = productProjection(final.node, productId);
      receivedAt = time();
      if (activationDigest(frame(projection, receivedAt)) !== activationDigest(frame(after, receivedAt)))
        return fail('readback_mismatch');
      projection = after;
    }
    return snapshotOf(scope, productId, required, projection, anchors, observedAt, receivedAt);
  }
  /** #656 O2: one aliased document per read when every effective anchor is known up front. */
  async function readAliased(
    scope: AvailabilityScope,
    productId: string,
    budget: Budget,
    required: readonly string[],
  ): Promise<ProductAvailabilitySnapshotV3> {
    assertScope(scope, productId);
    if (!canonicalPublicationIdsV3(required)) return fail('invalid_request');
    const productQuery = `id:${productId.split('/').at(-1)}`;
    const found = new Map<string, Anchor>();
    // One document: the product read (when `product`) and the direct reads of `ids`, under one identity
    // check. Each requested field is then checked exactly as its separate read checks it, and any GraphQL
    // error, even a partial one naming a single alias, fails the whole document (unwrap).
    const send = async (product: boolean, ids: readonly string[]) => {
      const variables: Record<string, unknown> = {
        ...(product ? { productId } : {}),
        ...(ids.length ? { productQuery } : {}),
      };
      ids.forEach((id, i) => {
        variables[alias(i)] = id;
      });
      const data = await executeRead(
        scope,
        budget,
        (product ? PRODUCT_DOCUMENTS : ANCHOR_DOCUMENTS)[ids.length]!,
        variables,
      );
      identity(data, scope);
      return data;
    };
    // A missing or null field fails exactly as in its separate read (provider_shape for the product,
    // owner_mismatch for an anchor), so both reads fail closed with the same kind.
    const takeProduct = (data: Record<string, unknown>) => productProjection(data.node, productId);
    const takeAnchors = (data: Record<string, unknown>, ids: readonly string[]) =>
      ids.forEach((id, i) => {
        found.set(id, anchorProjection(data[alias(i)], id, productId));
      });
    const chunks = (ids: readonly string[]) =>
      Array.from({ length: Math.ceil(ids.length / AVAILABILITY_V3_ANCHORS_PER_DOCUMENT) }, (_, i) =>
        ids.slice(i * AVAILABILITY_V3_ANCHORS_PER_DOCUMENT, (i + 1) * AVAILABILITY_V3_ANCHORS_PER_DOCUMENT),
      );
    const observedAt = time();
    // The anchors the caller requires are known before the product is read, so (up to a document's
    // worth) they ride with it. As in the serial read, the anchor guard is checked before any anchor is
    // accepted. Shopify does not document the aliases of one document as one atomic read, and this
    // relies on no such guarantee: every held or visible fact (status, resourcePublications and their
    // isPublished, publishedAt, onlineStoreUrl) comes from the single product `node` field. An anchor
    // alias can only add a failure (its included product must be exactly this product) or report
    // capabilities, which are compared against `before`. So these anchors need no product readback. A
    // change after the observation is the existing platform residual, covered by the next hold check and
    // the readback after each write.
    const known = required.slice(0, AVAILABILITY_V3_ANCHORS_PER_DOCUMENT);
    const first = await send(true, known);
    let projection = takeProduct(first);
    const ids = effectiveIds(required, projection);
    takeAnchors(first, known);
    let receivedAt = time();
    const remaining = ids.filter((id) => !found.has(id));
    if (remaining.length) {
      // Anchors read in another document than the product are bracketed, as in the serial read, by a
      // product readback whose frame must match. Anchor-only documents run first (bounded); the last
      // chunk rides with the readback.
      const later = chunks(remaining);
      const last = later.pop()!;
      await bounded(later.map((chunk) => async () => takeAnchors(await send(false, chunk), chunk)));
      const final = await send(true, last);
      takeAnchors(final, last);
      const after = takeProduct(final);
      receivedAt = time();
      if (activationDigest(frame(projection, receivedAt)) !== activationDigest(frame(after, receivedAt)))
        return fail('readback_mismatch');
      projection = after;
    }
    const anchors = ids.map((id) => found.get(id) ?? fail('provider_shape'));
    return snapshotOf(scope, productId, required, projection, anchors, observedAt, receivedAt);
  }
  function validate(scope: AvailabilityScope, hold: AvailabilityHoldV3) {
    assertScope(scope, hold?.before?.productId);
    if (
      hold.version !== 'm5-availability-hold-v3' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(hold.operationId) ||
      !validAvailabilityV3(hold.before) ||
      !sameScope(scope, hold.before.scope) ||
      hold.before.receivedAt > time()
    )
      return fail('invalid_request');
    if (
      hold.held &&
      (!availabilityV3HeldSafe(hold.held, hold.before) ||
        hold.held.observedAt < hold.before.observedAt ||
        hold.held.receivedAt > time())
    )
      return fail('invalid_request');
    if (hold.held && !availabilityV3OwnedHeld(hold)) return fail('invalid_request');
    const ack = hold.acquisitionAcknowledgement;
    if (
      ack &&
      (!validAvailabilityAcknowledgementV3(ack) ||
        !sameScope(scope, ack.scope) ||
        ack.productId !== hold.before.productId ||
        ack.state !== 'unavailable')
    )
      return fail('invalid_request');
  }
  const originalAnchors = (hold: AvailabilityHoldV3) => hold.before.effectiveAnchors.map((a) => a.publicationId);
  async function observe(
    scope: AvailabilityScope,
    hold: AvailabilityHoldV3,
    budget: Budget,
    reuse?: unknown,
  ): Promise<AvailabilityObservationV3> {
    validate(scope, hold);
    if (!hold.held && hold.acquisitionAcknowledgement)
      return { kind: 'CONFLICT', current: null, acknowledgement: hold.acquisitionAcknowledgement };
    let current: ProductAvailabilitySnapshotV3;
    try {
      current =
        reusable(reuse, scope, hold.before.productId, originalAnchors(hold)) ??
        (await read(scope, hold.before.productId, budget, originalAnchors(hold)));
    } catch (error) {
      // Throttling or an outage observed nothing: it is retryable, not evidence of a conflict.
      if (error instanceof ShopifyAvailabilityHoldError && TRANSIENT_READ_FAILURES.has(error.kind))
        throw new AvailabilityProviderUnavailableError(error.kind as AvailabilityProviderUnavailableError['kind']);
      if (error instanceof ShopifyAvailabilityHoldError) return { kind: 'CONFLICT', current: null };
      throw error;
    }
    const owned = hold.held ?? (hold.before.state === 'unavailable' ? hold.before : null);
    if (owned && sameAvailabilityV3(owned, current) && availabilityV3HeldSafe(current, hold.before))
      return { kind: 'HELD', hold: { ...hold, held: hold.held ?? current }, current };
    return { kind: !owned && sameAvailabilityV3(hold.before, current) ? 'NOT_HELD' : 'CONFLICT', current };
  }
  async function mutate(
    scope: AvailabilityScope,
    hold: AvailabilityHoldV3,
    budget: Budget,
    state: ProductAvailabilitySnapshotV3['state'],
    beforeSend?: () => boolean,
  ): Promise<AvailabilityMutationAcknowledgementV3> {
    const status = { available: 'ACTIVE', unavailable: 'DRAFT', archived: 'ARCHIVED', unlisted: 'UNLISTED' }[state];
    statusWrites++;
    const observedAt = time();
    const data = await timed('status-write', () =>
      execute(scope, budget, UPDATE, { product: { id: hold.before.productId, status } }, beforeSend),
    );
    const reply = record(data.productUpdate);
    if (!reply || !Array.isArray(reply.userErrors)) return fail('provider_shape');
    if (reply.userErrors.length) {
      if (
        !reply.userErrors.every(
          (e) =>
            typeof record(e)?.message === 'string' &&
            (record(e)?.field === null ||
              (Array.isArray(record(e)?.field) && (record(e)!.field as unknown[]).every((f) => typeof f === 'string'))),
        )
      )
        return fail('provider_shape');
      return fail('user_error');
    }
    const ack: AvailabilityMutationAcknowledgementV3 = {
      version: 'm5-availability-mutation-ack-v3',
      scope: { ...scope },
      productId: hold.before.productId,
      ...productProjection(reply.product, hold.before.productId),
      observedAt,
      receivedAt: time(),
    };
    if (ack.state !== state || !validAvailabilityAcknowledgementV3(ack)) return fail('readback_mismatch');
    return ack;
  }
  async function acquire(
    scope: AvailabilityScope,
    hold: AvailabilityHoldV3,
    budget: Budget,
  ): Promise<AvailabilityObservationV3> {
    validate(scope, hold);
    if (hold.held) return observe(scope, hold, budget);
    if (hold.acquisitionAcknowledgement)
      return { kind: 'CONFLICT', current: null, acknowledgement: hold.acquisitionAcknowledgement }; // A prior settled attempt is never reacquired without an owned held receipt.
    const key = attemptKey(scope, hold);
    if (acquisitionAttempts.has(key)) return fail('ambiguous_write');
    const before = await read(scope, hold.before.productId, budget, originalAnchors(hold));
    if (!sameAvailabilityV3(before, hold.before) || !availabilityV3Qualified(before))
      return { kind: 'CONFLICT', current: before };
    if (before.state === 'unavailable')
      return availabilityV3HeldSafe(before, hold.before)
        ? { kind: 'HELD', hold: { ...hold, held: before }, current: before }
        : { kind: 'CONFLICT', current: before };
    let ack: AvailabilityMutationAcknowledgementV3;
    acquisitionAttempts.add(key);
    try {
      ack = await mutate(scope, hold, budget, 'unavailable', config.beforeWrite);
    } catch (error) {
      if (error instanceof ShopifyAvailabilityHoldError && error.kind === 'not_dispatched') throw error;
      // An ACK that cannot be qualified cannot be attributed by a later status read.
      quarantined = true;
      return fail('ambiguous_write');
    }
    if (!availabilityV3AcknowledgementQualified(ack)) return { kind: 'CONFLICT', current: null, acknowledgement: ack };
    let current: ProductAvailabilitySnapshotV3;
    try {
      current = await read(scope, hold.before.productId, budget, originalAnchors(hold));
    } catch (error) {
      if (error instanceof ShopifyAvailabilityHoldError)
        return { kind: 'CONFLICT', current: null, acknowledgement: ack };
      throw error;
    }
    if (!availabilityV3HeldSafe(current, hold.before)) return { kind: 'CONFLICT', current, acknowledgement: ack };
    return { kind: 'HELD', hold: { ...hold, held: current, acquisitionAcknowledgement: ack }, current };
  }
  async function restore(
    scope: AvailabilityScope,
    hold: AvailabilityHoldV3,
    expected: unknown,
    beforeSend: (() => boolean) | undefined,
    budget: Budget,
    reuse?: unknown,
  ): Promise<AvailabilityRestoreResultV3> {
    validate(scope, hold);
    if (!hold.held && hold.acquisitionAcknowledgement)
      return { kind: 'CONFLICT', current: null, acknowledgement: hold.acquisitionAcknowledgement };
    const key = attemptKey(scope, hold);
    if (restorationAttempts.has(key)) return fail('ambiguous_write');
    if (!isAvailabilityV3(expected) || !validAvailabilityV3(expected)) return fail('invalid_request');
    const owned = hold.held ?? (hold.before.state === 'unavailable' ? hold.before : null);
    let current: ProductAvailabilitySnapshotV3;
    try {
      // The exact-held check below runs on this pre-write read, or on the caller's own observation of
      // this step when nothing has written since (#656).
      current =
        reusable(reuse, scope, hold.before.productId, originalAnchors(hold)) ??
        (await read(scope, hold.before.productId, budget, originalAnchors(hold)));
    } catch (error) {
      // No status mutation was started: a failed pre-write read proves nothing was dispatched.
      // It observed nothing, so the receipt carries no current snapshot (#466).
      if (error instanceof ShopifyAvailabilityHoldError) return { kind: 'NOT_DISPATCHED', current: null };
      throw error;
    }
    if (
      !owned ||
      !sameAvailabilityV3(owned, expected) ||
      !sameAvailabilityV3(owned, current) ||
      !availabilityV3HeldSafe(current, hold.before)
    )
      return { kind: 'CONFLICT', current };
    if (hold.before.state === 'unavailable') return { kind: 'RESTORED', current };
    const claim = hold.restorationClaim;
    if (
      !claim ||
      claim.version !== 'm5-availability-restoration-claim-v3' ||
      claim.operationId !== hold.operationId ||
      claim.productId !== hold.before.productId ||
      !sameScope(scope, claim.scope) ||
      claim.restoreReserved !== true ||
      claim.compensationReserved !== true ||
      !beforeSend
    )
      return fail('invalid_request');
    restorationAttempts.add(key);
    let acknowledgement: AvailabilityMutationAcknowledgementV3;
    try {
      acknowledgement = await mutate(scope, hold, budget, hold.before.state, beforeSend);
    } catch (error) {
      if (error instanceof ShopifyAvailabilityHoldError && error.kind === 'not_dispatched') {
        // No fetch occurred. A new caller-owned claim may use the physical
        // write slot; expired-port quarantine is deliberately retained.
        restorationAttempts.delete(key);
        return { kind: 'NOT_DISPATCHED', current };
      }
      quarantined = true;
      return { kind: 'RESTORATION_PENDING', current: null };
    }
    let after: ProductAvailabilitySnapshotV3;
    try {
      after = await read(scope, hold.before.productId, budget, originalAnchors(hold));
    } catch (error) {
      if (error instanceof ShopifyAvailabilityHoldError)
        return { kind: 'RESTORATION_PENDING', current: null, acknowledgement };
      throw error;
    }
    if (sameAvailabilityV3(after, hold.before) && availabilityV3Qualified(after))
      return {
        kind: availabilityV3AcknowledgementQualified(acknowledgement) ? 'RESTORED' : 'CONFLICT',
        current: after,
        acknowledgement,
      };
    // Only a settled ACK plus exact requested status authorizes conditional rehold.
    if (after.state !== hold.before.state || !['available', 'unlisted'].includes(after.state))
      return { kind: 'CONFLICT', current: after, acknowledgement };
    const mismatch: string[] = [];
    if (
      activationDigest(after.effectiveVisibility.publishedPublicationIds) !==
      activationDigest(hold.before.effectiveVisibility.publishedPublicationIds)
    )
      mismatch.push('effective_publication_ids');
    if (
      activationDigest(after.effectiveVisibility.onlineStore) !==
      activationDigest(hold.before.effectiveVisibility.onlineStore)
    )
      mismatch.push('online_store_presence');
    if (after.anchorDigest !== hold.before.anchorDigest) mismatch.push('effective_anchors');
    if (after.visibleScheduledOrStaged.length) mismatch.push('visible_scheduled_or_staged');
    if (!mismatch.length || compensationAttempts.has(key)) return { kind: 'CONFLICT', current: after, acknowledgement };
    // The caller committed the conditional compensation reservation with the restore claim.
    // Neither reservation can be recreated after a crash; both are consumed by this invocation.
    compensationAttempts.add(key);
    let receipt: AvailabilityCompensationReceiptV3 = {
      version: 'm5-availability-compensation-receipt-v3',
      restoreAcknowledgement: acknowledgement,
      restored: after,
      mismatch,
      acknowledgement: null,
      current: null,
    };
    let compensationAck: AvailabilityMutationAcknowledgementV3;
    try {
      compensationAck = await mutate(scope, hold, budget, 'unavailable');
    } catch (error) {
      quarantined = true;
      return { kind: 'RESTORATION_PENDING', current: null, acknowledgement, compensation: receipt };
    }
    receipt = { ...receipt, acknowledgement: compensationAck };
    let reheld: ProductAvailabilitySnapshotV3;
    try {
      reheld = await read(scope, hold.before.productId, budget, originalAnchors(hold));
    } catch (error) {
      if (error instanceof ShopifyAvailabilityHoldError)
        return { kind: 'RESTORATION_PENDING', current: null, acknowledgement, compensation: receipt };
      throw error;
    }
    receipt = { ...receipt, current: reheld };
    return {
      kind:
        availabilityV3HeldSafe(reheld, hold.before) && availabilityV3AcknowledgementQualified(compensationAck)
          ? 'REHELD_CONFLICT'
          : 'RESTORATION_PENDING',
      current: reheld,
      acknowledgement,
      compensation: receipt,
    };
  }
  return {
    snapshot: (scope, productId, version = 'v3', anchors = []) =>
      version === 'v3'
        ? operation((b) => read(scope, productId, b, anchors))
        : historical(() => legacy.snapshot(scope, productId, version)),
    acquire: (scope, hold) =>
      hold.version === 'm5-availability-hold-v3'
        ? operation((b) => acquire(scope, hold, b))
        : historical(() => {
            statusWrites++;
            return legacy.acquire(scope, hold);
          }),
    observe: (scope, hold, reuse) =>
      hold.version === 'm5-availability-hold-v3'
        ? operation((b) => observe(scope, hold, b, reuse))
        : historical(() => legacy.observe(scope, hold)),
    restore: (scope, hold, expected, beforeSend, reuse) =>
      hold.version === 'm5-availability-hold-v3'
        ? operation((b) => restore(scope, hold, expected, beforeSend, b, reuse))
        : historical(() => {
            statusWrites++;
            return legacy.restore(scope, hold, expected as Parameters<typeof legacy.restore>[2], beforeSend);
          }),
  };
}
