import {
  type AcceptedShopifyApiVersion,
  BuyerRejectedError,
  type CatalogCountryContext,
  CREDENTIAL_MARGIN_MS,
  type CurrencyConversion,
  hasControlCharacters,
  isAcceptedShopifyApiVersion,
  isWellFormedCredential,
  SHOPIFY_ADMIN_API_VERSION,
} from '@insignia/application';
import { AUDIT_TRAIL, currencyConversion } from './currency-conversion.js';
import { jsonObject } from './json-object.js';
/** Admin GraphQL 2026-10 (spec §6.10), requiring read_products. Contextual prices resolve active Markets only. */
export const CONTEXTUAL_PRICING_API_VERSION = SHOPIFY_ADMIN_API_VERSION;
export const CONTEXTUAL_PRICING_BATCH_SIZE = 25;
export const CONTEXTUAL_PRICING_MAX_VARIANTS = 100;
export const CONTEXTUAL_PRICING_FRESHNESS_MS = 5 * 60 * 1000;

const variantQuery = (
  variables: string,
  context: string,
  fields = '',
) => `query InsigniaVariantContext($ids: [ID!]!, ${variables}) {
  nodes(ids: $ids) {
    __typename
    id
    ... on ProductVariant {
      product { id }
      contextualPricing(context: {${context}}) {
        price { amount currencyCode }${fields}
        ${AUDIT_TRAIL}
      }
    }
  }
}`;
const QUERY = variantQuery('$country: CountryCode!', 'country: $country');
/** A company's own prices, with what would make them depend on the quantity. */
const COMPANY_QUERY = variantQuery(
  '$country: CountryCode!, $companyLocationId: ID!',
  'country: $country, companyLocationId: $companyLocationId',
  `
        quantityRule { isDefault }
        quantityPriceBreaks(first: 1) { nodes { minimumQuantity } }`,
);
/** One variant each of the store's first 50 products: a rate shows on any product without a fixed price. */
const STORE_QUERY = `query InsigniaStoreConversions($country: CountryCode!) {
  products(first: 50) {
    nodes {
      variants(first: 1) {
        nodes {
          contextualPricing(context: {country: $country}) {
            price { currencyCode }
            ${AUDIT_TRAIL}
          }
        }
      }
    }
  }
}`;

export type VariantContextRequest = {
  shopId: string;
  installationGeneration: string;
  productId: string;
  variantIds: readonly string[];
  context: CatalogCountryContext;
};

export type VariantContextSnapshot = {
  shopId: string;
  installationGeneration: string;
  productId: string;
  variantId: string;
  productIdVerified: true;
  context: CatalogCountryContext;
  amount: string;
  currencyCode: string;
  /** How Shopify converted this price, when its record shows that. */
  conversion?: CurrencyConversion;
  /** New snapshots carry the request version; one observed at an earlier accepted version stays valid. */
  sourceApiVersion: AcceptedShopifyApiVersion;
  observedAt: string;
  freshUntil: string;
  correlation: { requestId: string | null };
};

export type ContextualPricingFailureKind =
  | 'invalid_request'
  | 'credential_missing'
  | 'credential_inactive'
  | 'reauth_required'
  | 'unauthorized'
  | 'forbidden'
  | 'throttled'
  | 'network_or_timeout'
  | 'provider_unavailable'
  | 'graphql_error'
  | 'missing_variant'
  | 'product_mismatch'
  | 'invalid_provider_shape'
  | 'invalid_money'
  | 'stale_snapshot';

export class ContextualPricingError extends Error {
  readonly kind: ContextualPricingFailureKind;
  readonly correlation: { requestId: string | null };

  constructor(kind: ContextualPricingFailureKind, requestId: string | null = null) {
    super(`Shopify contextual pricing failed: ${kind}`);
    this.name = 'ContextualPricingError';
    this.kind = kind;
    this.correlation = { requestId: safeRequestId(requestId) };
  }
  /** Throttling, timeouts and Shopify 5xx: a later retry can succeed. */
  get transient(): boolean {
    return this.kind === 'throttled' || this.kind === 'network_or_timeout' || this.kind === 'provider_unavailable';
  }
}

export type AdminGraphqlRead = {
  shopId: string;
  installationGeneration: string;
  apiVersion: typeof CONTEXTUAL_PRICING_API_VERSION;
  query: string;
  variables: { ids?: readonly string[]; country: string; companyLocationId?: string };
};

export interface AdminGraphqlReadTransport {
  /**
   * Read-only transport resolves credentials for the exact tenant/install and returns parsed JSON.
   * Credential states must throw ContextualPricingError with the corresponding credential kind;
   * raw network failures are sanitized by this adapter.
   */
  execute(request: AdminGraphqlRead): Promise<{ status: number; body: unknown; requestId?: string | null }>;
}

export type AdminCredentialAcquire =
  | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date }
  | { kind: 'missing' | 'inactive' | 'reauth_required' | 'temporarily_unavailable' };

export interface AdminCredentialSource {
  acquire(input: { shopId: string; installationGeneration: string }): Promise<AdminCredentialAcquire>;
}

/** HTTP implementation; injected credential source must fence the active installation generation. */
export function createShopifyAdminGraphqlReadTransport(config: {
  credentials: AdminCredentialSource;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}): AdminGraphqlReadTransport {
  if (
    !config?.credentials ||
    typeof config.credentials.acquire !== 'function' ||
    (config.timeoutMs !== undefined &&
      (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 30_000))
  ) {
    throw new ContextualPricingError('invalid_request');
  }
  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? (() => new Date());
  return {
    async execute(request) {
      const { ids, country, companyLocationId } = request.variables ?? {};
      if (
        request.apiVersion !== CONTEXTUAL_PRICING_API_VERSION ||
        !(request.query === (companyLocationId === undefined ? QUERY : COMPANY_QUERY)
          ? ids
          : request.query === STORE_QUERY && !ids && companyLocationId === undefined)
      ) {
        throw new ContextualPricingError('invalid_request');
      }
      if (
        !request.shopId ||
        !/^[1-9][0-9]*$/.test(request.installationGeneration) ||
        (ids &&
          (!Array.isArray(ids) ||
            ids.length < 1 ||
            ids.length > CONTEXTUAL_PRICING_BATCH_SIZE ||
            !ids.every((id) => /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]*$/.test(id)) ||
            new Set(ids).size !== ids.length)) ||
        !/^[A-Z]{2}$/.test(country) ||
        (companyLocationId !== undefined && !/^gid:\/\/shopify\/CompanyLocation\/[1-9][0-9]*$/.test(companyLocationId))
      )
        throw new ContextualPricingError('invalid_request');
      let credential: AdminCredentialAcquire;
      try {
        credential = await config.credentials.acquire({
          shopId: request.shopId,
          installationGeneration: request.installationGeneration,
        });
      } catch {
        throw new ContextualPricingError('network_or_timeout');
      }
      if (credential.kind !== 'usable') {
        if (credential.kind === 'missing') throw new ContextualPricingError('credential_missing');
        if (credential.kind === 'inactive') throw new ContextualPricingError('credential_inactive');
        if (credential.kind === 'temporarily_unavailable') throw new ContextualPricingError('provider_unavailable');
        throw new ContextualPricingError('reauth_required');
      }
      if (!isWellFormedCredential(credential)) {
        throw new ContextualPricingError('credential_inactive');
      }
      const currentMs = now().getTime();
      if (!Number.isFinite(currentMs) || credential.accessExpiresAt.getTime() <= currentMs + CREDENTIAL_MARGIN_MS)
        throw new ContextualPricingError('reauth_required');
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? 8_000);
      try {
        const response = await fetchImpl(
          `https://${credential.shopDomain}/admin/api/${CONTEXTUAL_PRICING_API_VERSION}/graphql.json`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-shopify-access-token': credential.accessToken,
            },
            body: JSON.stringify({ query: request.query, variables: request.variables }),
            signal: controller.signal,
            redirect: 'error',
          },
        );
        const requestId = safeRequestId(response.headers.get('x-request-id'));
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          return { status: response.status, body: null, requestId };
        }
        if (!response.body) throw new ContextualPricingError('invalid_provider_shape', requestId);
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            length += next.value.byteLength;
            if (length > 128 * 1024) {
              await reader.cancel().catch(() => {});
              throw new ContextualPricingError('invalid_provider_shape', requestId);
            }
            chunks.push(next.value);
          }
        } finally {
          reader.releaseLock();
        }
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as unknown;
        } catch {
          throw new ContextualPricingError('invalid_provider_shape', requestId);
        }
        return { status: response.status, body, requestId };
      } catch (error) {
        if (error instanceof ContextualPricingError) throw error;
        throw new ContextualPricingError('network_or_timeout');
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

export type ContextualPricingDependencies = {
  transport: AdminGraphqlReadTransport;
  now?: () => Date;
};

function safeRequestId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}

function assertRequest(input: VariantContextRequest): void {
  const gid = (kind: string, value: unknown) =>
    typeof value === 'string' && new RegExp(`^gid://shopify/${kind}/[1-9][0-9]*$`).test(value);
  if (
    !input ||
    typeof input.shopId !== 'string' ||
    input.shopId.length < 1 ||
    input.shopId.length > 128 ||
    hasControlCharacters(input.shopId) ||
    typeof input.installationGeneration !== 'string' ||
    !/^[1-9][0-9]*$/.test(input.installationGeneration) ||
    !gid('Product', input.productId) ||
    !Array.isArray(input.variantIds) ||
    input.variantIds.length < 1 ||
    input.variantIds.length > CONTEXTUAL_PRICING_MAX_VARIANTS ||
    !input.variantIds.every((id) => gid('ProductVariant', id)) ||
    new Set(input.variantIds).size !== input.variantIds.length ||
    !input.context ||
    !/^[A-Z]{2}$/.test(input.context.country) ||
    (input.context.companyLocationId !== undefined && !/^[1-9][0-9]*$/.test(input.context.companyLocationId))
  ) {
    throw new ContextualPricingError('invalid_request');
  }
}

function classifyGraphqlErrors(body: Record<string, unknown>): ContextualPricingFailureKind | null {
  if (body.errors === undefined) return null;
  if (!Array.isArray(body.errors) || body.errors.length === 0) return 'invalid_provider_shape';
  const codes = body.errors.map((error) => jsonObject(jsonObject(error)?.extensions)?.code);
  // MAX_COST_EXCEEDED is a query over Shopify's cost limit; unlike THROTTLED, a retry cannot fix it.
  if (codes.some((code) => code === 'THROTTLED')) return 'throttled';
  if (codes.some((code) => code === 'ACCESS_DENIED')) return 'forbidden';
  // A Shopify-side failure: a retry seconds later succeeds, as for the other Admin readers.
  if (codes.some((code) => code === 'INTERNAL_SERVER_ERROR')) return 'provider_unavailable';
  return 'graphql_error';
}

function parseNode(
  value: unknown,
  expectedVariantId: string,
  productId: string,
  company: boolean,
  requestId: string | null,
): {
  amount: string;
  currencyCode: string;
  conversion?: CurrencyConversion;
} {
  if (value === null) throw new ContextualPricingError('missing_variant', requestId);
  const node = jsonObject(value);
  if (node?.__typename !== 'ProductVariant' || node.id !== expectedVariantId) {
    throw new ContextualPricingError('invalid_provider_shape', requestId);
  }
  const product = jsonObject(node.product);
  if (typeof product?.id !== 'string') throw new ContextualPricingError('invalid_provider_shape', requestId);
  if (product.id !== productId) throw new ContextualPricingError('product_mismatch', requestId);
  const contextual = jsonObject(node.contextualPricing);
  const price = jsonObject(contextual?.price);
  if (!price) throw new ContextualPricingError('invalid_provider_shape', requestId);
  if (company) {
    const isDefault = jsonObject(contextual?.quantityRule)?.isDefault;
    const breaks = jsonObject(contextual?.quantityPriceBreaks)?.nodes;
    if (typeof isDefault !== 'boolean' || !Array.isArray(breaks))
      throw new ContextualPricingError('invalid_provider_shape', requestId);
    // The signed unit price holds at any quantity, so neither can be honoured.
    if (!isDefault || breaks.length > 0)
      throw new BuyerRejectedError('REVIEW_REQUIRED', 'the company has volume prices or a quantity rule');
  }
  const amount = price.amount;
  const currencyCode = price.currencyCode;
  if (
    typeof amount !== 'string' ||
    !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(amount) ||
    amount.length > 64 ||
    typeof currencyCode !== 'string' ||
    !/^[A-Z]{3}$/.test(currencyCode)
  ) {
    throw new ContextualPricingError('invalid_money', requestId);
  }
  const conversion = currencyConversion(contextual?.auditTrail, currencyCode);
  return { amount, currencyCode, ...(conversion && { conversion }) };
}

/** One bounded read; every failure leaves as its own ContextualPricingError kind. */
async function readData(
  dependencies: ContextualPricingDependencies,
  request: Omit<AdminGraphqlRead, 'apiVersion'>,
): Promise<{ data: Record<string, unknown> | null; requestId: string | null }> {
  if (!dependencies?.transport || typeof dependencies.transport.execute !== 'function') {
    throw new ContextualPricingError('invalid_request');
  }
  let response: Awaited<ReturnType<AdminGraphqlReadTransport['execute']>>;
  try {
    response = await dependencies.transport.execute({ ...request, apiVersion: CONTEXTUAL_PRICING_API_VERSION });
  } catch (error) {
    if (error instanceof ContextualPricingError) throw error;
    throw new ContextualPricingError('network_or_timeout');
  }
  const requestId = safeRequestId(response?.requestId);
  if (!response || !Number.isInteger(response.status))
    throw new ContextualPricingError('invalid_provider_shape', requestId);
  if (response.status === 401) throw new ContextualPricingError('unauthorized', requestId);
  if (response.status === 403) throw new ContextualPricingError('forbidden', requestId);
  if (response.status === 429) throw new ContextualPricingError('throttled', requestId);
  if (response.status >= 500) throw new ContextualPricingError('provider_unavailable', requestId);
  if (response.status !== 200) throw new ContextualPricingError('graphql_error', requestId);
  const body = jsonObject(response.body);
  if (!body) throw new ContextualPricingError('invalid_provider_shape', requestId);
  const failure = classifyGraphqlErrors(body);
  if (failure) throw new ContextualPricingError(failure, requestId);
  return { data: jsonObject(body.data), requestId };
}

/** The conversions Shopify shows on other products of the store in this country, for a product that shows none. */
export async function resolveStoreConversions(
  input: Omit<VariantContextRequest, 'productId' | 'variantIds'>,
  dependencies: ContextualPricingDependencies,
): Promise<CurrencyConversion[]> {
  const { data, requestId } = await readData(dependencies, {
    shopId: input.shopId,
    installationGeneration: input.installationGeneration,
    query: STORE_QUERY,
    variables: { country: input.context.country },
  });
  const products = jsonObject(data?.products)?.nodes;
  if (!Array.isArray(products)) throw new ContextualPricingError('invalid_provider_shape', requestId);
  return products.flatMap((product) => {
    const variants = jsonObject(jsonObject(product)?.variants)?.nodes;
    if (!Array.isArray(variants)) throw new ContextualPricingError('invalid_provider_shape', requestId);
    const contextual = jsonObject(jsonObject(variants[0])?.contextualPricing);
    const currency = jsonObject(contextual?.price)?.currencyCode;
    const conversion = typeof currency === 'string' ? currencyConversion(contextual?.auditTrail, currency) : null;
    return conversion ? [conversion] : [];
  });
}

/** Resolves one country at a time; no result is usable across shops, installs, products or contexts. */
export async function resolveVariantContext(
  input: VariantContextRequest,
  dependencies: ContextualPricingDependencies,
): Promise<VariantContextSnapshot[]> {
  assertRequest(input);
  const now = dependencies.now ?? (() => new Date());
  const results: VariantContextSnapshot[] = [];
  const { country, companyLocationId } = input.context;
  for (let offset = 0; offset < input.variantIds.length; offset += CONTEXTUAL_PRICING_BATCH_SIZE) {
    const ids = input.variantIds.slice(offset, offset + CONTEXTUAL_PRICING_BATCH_SIZE);
    const { data, requestId } = await readData(dependencies, {
      shopId: input.shopId,
      installationGeneration: input.installationGeneration,
      ...(companyLocationId === undefined
        ? { query: QUERY, variables: { ids, country } }
        : {
            query: COMPANY_QUERY,
            variables: { ids, country, companyLocationId: `gid://shopify/CompanyLocation/${companyLocationId}` },
          }),
    });
    const nodes = data?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== ids.length) {
      throw new ContextualPricingError('invalid_provider_shape', requestId);
    }
    const observedDate = now();
    const observedMs = observedDate instanceof Date ? observedDate.getTime() : NaN;
    if (!Number.isFinite(observedMs) || !Number.isFinite(observedMs + CONTEXTUAL_PRICING_FRESHNESS_MS)) {
      throw new ContextualPricingError('invalid_request');
    }
    const observedAt = observedDate.toISOString();
    const freshUntil = new Date(observedMs + CONTEXTUAL_PRICING_FRESHNESS_MS).toISOString();
    for (let index = 0; index < ids.length; index++) {
      const variantId = ids[index];
      if (variantId === undefined) throw new ContextualPricingError('invalid_provider_shape', requestId);
      const price = parseNode(nodes[index], variantId, input.productId, companyLocationId !== undefined, requestId);
      results.push({
        shopId: input.shopId,
        installationGeneration: input.installationGeneration,
        productId: input.productId,
        variantId,
        productIdVerified: true,
        context: { country, ...(companyLocationId !== undefined && { companyLocationId }) },
        ...price,
        sourceApiVersion: CONTEXTUAL_PRICING_API_VERSION,
        observedAt,
        freshUntil,
        correlation: { requestId },
      });
    }
  }
  const completedAt = now();
  for (const snapshot of results) {
    assertFreshVariantContext(snapshot, { ...input, variantId: snapshot.variantId }, completedAt);
  }
  return results;
}

/** Application must revalidate a stored snapshot at the point of quote use. */
export function assertFreshVariantContext(
  snapshot: VariantContextSnapshot,
  target: Omit<VariantContextRequest, 'variantIds'> & { variantId: string },
  now: Date,
): void {
  const currentMs = now instanceof Date ? now.getTime() : NaN;
  const observedMs = Date.parse(snapshot?.observedAt ?? '');
  const freshMs = Date.parse(snapshot?.freshUntil ?? '');
  if (
    !Number.isFinite(currentMs) ||
    !Number.isFinite(observedMs) ||
    !Number.isFinite(freshMs) ||
    snapshot?.shopId !== target.shopId ||
    snapshot.installationGeneration !== target.installationGeneration ||
    snapshot.productId !== target.productId ||
    snapshot.variantId !== target.variantId ||
    snapshot.context?.country !== target.context.country ||
    snapshot.context.companyLocationId !== target.context.companyLocationId ||
    snapshot.productIdVerified !== true ||
    !isAcceptedShopifyApiVersion(snapshot.sourceApiVersion) ||
    observedMs > currentMs ||
    currentMs >= freshMs ||
    freshMs - observedMs !== CONTEXTUAL_PRICING_FRESHNESS_MS
  ) {
    throw new ContextualPricingError('stale_snapshot');
  }
}
