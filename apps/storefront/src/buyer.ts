import {
  type BuyerCartCapacity,
  currencyExponent,
  type MerchantCustomerWordingView,
  parseBuyerResponse,
  type SelectedProductSetup,
} from '@insignia/contracts';
import { type GeometryV1, validateGeometry } from '@insignia/visualizer/geometry';
import { type BuyerConfigContext, type BuyerResponse, buyerRequestOptions, fetchBuyerConfig } from './buyer-request.ts';
import {
  adoptTabSession,
  type BuyerSessionGrant,
  type BuyerSessionStorage,
  forgetBuyerSession,
  proxyBasePattern,
  readBuyerSession,
  sharedBuyerStorage,
  withBuyerSessionLock,
  writeBuyerSession,
} from './buyer-session.ts';
import { type CartBucket, type CartMutationIntent, parseCartMutationIntent, waitFor } from './cart.ts';
import type {} from './designer/usage.ts';

// Exported from this chunk so it needs none of its own.
export { noteAnswer } from './left-out.ts';

export type DesiredGroup = {
  productId: string;
  configRevisionId: string;
  revisionContentHash: string;
  design: {
    placements: {
      placementId: string;
      methodId: string;
      stepId: string;
      artwork: { kind: 'revision'; revisionId: string } | { kind: 'deferred'; intentId: string };
      position?: { xMicros: number; yMicros: number };
    }[];
    options: { optionId: string; valueId: string }[];
  };
  variants: { variantId: string; quantity: number }[];
};
export type BuyerConfig = {
  version: 'm7-config-v1';
  productId: string;
  handle?: string;
  revisionId: string;
  contentHash: string;
  methods: { id: string; label: string }[];
  placements: {
    id: string;
    label: string;
    allowedMethodIds: string[];
    allowedStepIds: string[];
    logoLaterAllowed: boolean;
  }[];
  steps: { id: string; label: string }[];
  options: { id: string; label: string; values: { id: string; label: string }[] }[];
  variants: {
    id: string;
    label: string;
    available: boolean;
    selectedOptions?: { name: string; value: string; swatch?: { color: string } }[];
    baseUnitMinor?: string;
  }[];
  selectedSetup?: SelectedProductSetup;
  wording?: MerchantCustomerWordingView;
  shopCurrency?: string;
  title?: string;
  decorationPrices?: { placementId: string; methodId: string; stepId: string; minor: string }[];
  cartCapacity?: BuyerCartCapacity;
  geometry: GeometryV1;
  imageUrls: Record<string, string>;
  ready: boolean;
};
export type QuoteProposal = {
  proposalId: string;
  hash: string;
  expiresAt: string;
  currency: string;
  exponent: number;
  customizedQuantity: number;
  totalMinor: string;
  groups: {
    productId: string;
    canonicalIdentitySha256?: string;
    selection?: DesiredGroup;
    quantity: number;
    setupMinor: string;
    customizationUnitMinor: string;
    baseTotalMinor: string;
    totalMinor: string;
  }[];
  changedGroups: string[];
};
export type AcceptedCart = {
  quoteId: string;
  setId: string;
  validThroughDay: number;
  applicationId: string;
  buckets: CartBucket[];
  desired: DesiredGroup[];
};
type ProductJs = {
  variants: {
    id: number;
    price: number;
    quantity_rule?: { min: number; max: number | null; increment: number };
    quantity_price_breaks?: unknown[];
  }[];
};
type Session = BuyerSessionGrant;
const pendingSessions = new WeakMap<BuyerSessionStorage, Map<string, Promise<Session>>>();
const usable = (value: Session) =>
  typeof value.capability === 'string' &&
  value.capability.length <= 2048 &&
  Number.isFinite(Date.parse(value.expiresAt)) &&
  Date.parse(value.expiresAt) > Date.now();

const companyPrices = Symbol('Shopify company prices');

async function decodeBuyerResponse<T>(
  response: Response,
  route?: string | typeof companyPrices,
  body = response.text(),
): Promise<T> {
  if (!response.ok) {
    const error = await body.then(JSON.parse).catch(() => ({}));
    const configRoute = route === 'config';
    const code =
      error?.code === 'ENTITLEMENT_DENIED' && (route === companyPrices || (configRoute && response.status !== 403))
        ? undefined
        : error?.code;
    throw Object.assign(
      new Error(typeof error?.message === 'string' ? error.message : 'Customization request unavailable'),
      {
        status: response.status,
        code,
        retryAfter: Number(response.headers.get('Retry-After')) || 0,
        ...(response.status === 409 && error?.code === 'REVIEW_REQUIRED' && error?.acceptanceOutcome === 'declined'
          ? { acceptanceOutcome: 'declined' as const }
          : {}),
        ...(response.status === 422 && error?.code === 'CAPACITY_EXCEEDED' && error?.details?.reason === 'CART_LINES'
          ? { cartLines: true }
          : {}),
        ...(response.status === 429 && error?.code === 'RATE_LIMITED' && error?.details?.reason === 'SESSION_QUOTA'
          ? { reason: 'SESSION_QUOTA' as const }
          : {}),
        ...(configRoute && code === 'ENTITLEMENT_DENIED' && error?.details?.reason === 'NOT_IN_PLAN'
          ? { reason: 'NOT_IN_PLAN' as const }
          : {}),
      },
    );
  }
  const text = await body;
  if (text.length > 1048576) throw new Error('Response too large');
  const parsed: unknown = JSON.parse(text);
  if (!route || route === companyPrices) return parsed as T;
  let validated: unknown;
  try {
    validated = parseBuyerResponse(route, parsed);
  } catch {
    throw new Error('Customization response unavailable. Reopen the customizer.');
  }
  if (route === 'config') {
    const config = validated as BuyerConfig;
    config.geometry = normalizeBuyerGeometry(config.geometry);
    validateGeometry(config.geometry);
  }
  return validated as T;
}

/** Validate the public answer and resolve any company prices before handing it to the Designer. */
export async function readBuyerConfig(
  { proxyBase, productId, companyLocationId }: BuyerConfigContext,
  { response, body }: BuyerResponse,
  signal?: AbortSignal,
  fetchImpl = fetch,
): Promise<BuyerConfig> {
  const usage = response.headers.get('X-Insignia-Usage');
  if (usage) {
    globalThis.insigniaUsage = proxyBase;
    globalThis.insigniaUsageDetails = Number(usage) >= 2;
  }
  signal?.throwIfAborted();
  const config = await decodeBuyerResponse<BuyerConfig>(response, 'config', body);
  if (!companyLocationId) return config;
  // A different product comes from the cart, so its name says what to remove.
  const item = config.productId === productId ? undefined : config.title;
  const refused = () => Object.assign(new Error('No company price'), { code: 'COMPANY_BUYER', item });
  if (!config.handle) throw refused();
  const root = proxyBase.slice(0, proxyBase.lastIndexOf('/apps/') + 1);
  const product = await fetchImpl(
    `${root}products/${encodeURIComponent(config.handle)}.js`,
    buyerRequestOptions(signal),
  )
    .then((response) => decodeBuyerResponse<ProductJs>(response, companyPrices))
    .catch((error: { status?: unknown }) => {
      // Shopify answers 404 for a product outside this company's catalog.
      throw error.status === 404 ? refused() : error;
    });
  const exponent = currencyExponent(config.shopCurrency ?? '');
  if (exponent === undefined) throw new Error('Shop currency unavailable');
  return {
    ...config,
    variants: config.variants.map((variant) => {
      const shown = product.variants.find(({ id }) => String(id) === variant.id);
      // Volume prices and quantity rules depend on the cart quantity, which no signed price
      // covers.
      const rule = shown?.quantity_rule;
      if (
        !shown ||
        shown.quantity_price_breaks?.length ||
        (rule && (rule.min > 1 || rule.max !== null || rule.increment > 1))
      )
        throw refused();
      // Shopify gives every amount in hundredths, whatever the currency's decimals.
      return { ...variant, baseUnitMinor: String(Math.round((shown.price * 10 ** exponent) / 100)) };
    }),
  };
}

export function buyerPresentationExpiry(source: BuyerConfig, expiresAt: number): number {
  // Presentation must not outlive a signed preview capability, even inside
  // the short advisory cache. Quotes/acceptance never use this as authority.
  for (const raw of Object.values(source.imageUrls)) {
    const url = new URL(raw);
    const date = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(url.searchParams.get('X-Amz-Date') ?? '');
    const seconds = Number(url.searchParams.get('X-Amz-Expires'));
    if (date && Number.isFinite(seconds) && seconds > 0) {
      const instant = Date.UTC(
        Number(date[1]),
        Number(date[2]) - 1,
        Number(date[3]),
        Number(date[4]),
        Number(date[5]),
        Number(date[6]),
      );
      expiresAt = Math.min(expiresAt, instant + seconds * 1000);
    }
  }
  return expiresAt;
}

export function createBuyerApi({
  proxyBase,
  productId,
  fetchImpl = fetch,
  storage = sharedBuyerStorage(),
  country,
  marketId,
  companyLocationId,
}: {
  proxyBase: string;
  productId: string;
  country?: string;
  marketId?: string;
  companyLocationId?: string;
  fetchImpl?: typeof fetch;
  storage?: BuyerSessionStorage;
}) {
  if (!proxyBasePattern.test(proxyBase) || !/^[1-9][0-9]{0,19}$/.test(productId))
    throw new Error('Buyer configuration unavailable');
  let session: Promise<Session> | undefined;
  let current: string | undefined;
  async function request<T>(
    url: string,
    body?: unknown,
    signal?: AbortSignal,
    method: 'POST' | 'PUT' = 'POST',
  ): Promise<T> {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const options = buyerRequestOptions(signal);
    const response = await fetchImpl(url, {
      ...options,
      method: body === undefined ? 'GET' : method,
      headers: { ...options.headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(encoded === undefined ? {} : { body: encoded }),
      // Keepalive lets a design save survive leaving the page; browsers refuse larger keepalive bodies.
      ...(method === 'PUT' && encoded && new TextEncoder().encode(encoded).byteLength <= 48 * 1024
        ? { keepalive: true }
        : {}),
    });
    return decodeBuyerResponse<T>(response, new URL(url, 'https://storefront.invalid').pathname.split('/v1/')[1]);
  }
  async function grant() {
    const sessionMount = proxyBase.slice(proxyBase.lastIndexOf('/apps/'));
    const stored = readBuyerSession(storage, proxyBase);
    if (stored && stored.capability !== current) session = Promise.resolve(stored);
    let shared = storage ? pendingSessions.get(storage) : undefined;
    if (storage && !shared) {
      shared = new Map();
      pendingSessions.set(storage, shared);
    }
    session ??= shared?.get(sessionMount);
    session ??= withBuyerSessionLock(proxyBase, async () => {
      const created = readBuyerSession(storage, proxyBase) ?? adoptTabSession(storage, proxyBase);
      if (created) return created;
      const value = await request<Session>(`${proxyBase}/v1/sessions?productId=${productId}`, {});
      if (usable(value)) writeBuyerSession(storage, proxyBase, value);
      return value;
    }).catch((error) => {
      session = undefined;
      shared?.delete(sessionMount);
      throw error;
    });
    shared?.set(sessionMount, session);
    const value = await session;
    if (!usable(value)) {
      session = undefined;
      shared?.delete(sessionMount);
      throw new Error('Customization session expired. Reopen customization.');
    }
    current = value.capability;
    return value;
  }
  /**
   * The server expires a session that never stored a design or proposal after 24 hours. A 401
   * comes before any command runs, so replacing the session once is safe.
   */
  async function authorized<T>(run: (capability: string) => Promise<T>): Promise<T> {
    const token = await grant();
    const held = session;
    try {
      return await run(token.capability);
    } catch (error) {
      if ((error as { status?: unknown }).status !== 401) throw error;
      const sessionMount = proxyBase.slice(proxyBase.lastIndexOf('/apps/'));
      if (session === held) session = undefined;
      const shared = storage ? pendingSessions.get(storage) : undefined;
      if (shared && shared.get(sessionMount) === held) shared.delete(sessionMount);
      forgetBuyerSession(storage, proxyBase, token.capability);
      return run((await grant()).capability);
    }
  }
  return {
    warmSession: () =>
      grant().then(
        () => {},
        () => {},
      ),
    config: async (signal?: AbortSignal, targetProduct = productId) => {
      const context = { proxyBase, productId, country, marketId, companyLocationId };
      if (!/^[1-9][0-9]{0,19}$/.test(targetProduct)) throw new Error('Invalid product');
      const response = await fetchBuyerConfig({ ...context, productId: targetProduct }, signal, fetchImpl);
      return readBuyerConfig(context, response, signal, fetchImpl);
    },
    async private<T>(
      path: string,
      body: Record<string, unknown>,
      signal?: AbortSignal,
      method: 'POST' | 'PUT' = 'POST',
    ) {
      if (!/^[a-z-]+(?:\/[a-zA-Z0-9-]+)*(?:\/[a-z-]+)?(?:\?items=1)?$/.test(path))
        throw new Error('Invalid buyer action');
      const send = () =>
        authorized((capability) => request<T>(`${proxyBase}/v1/${path}`, { ...body, capability }, signal, method));
      if (!/^quote-proposals\/[a-zA-Z0-9-]+\/accept$/.test(path)) return send();
      // Acceptance is idempotent by its key, so only it retries a transient BUSY.
      for (let attempt = 0; ; attempt++) {
        try {
          return await send();
        } catch (error) {
          const { status, code, retryAfter } = error as { status?: unknown; code?: unknown; retryAfter?: number };
          if (attempt >= 2 || status !== 409 || code !== 'BUSY') throw error;
          // At least 1 s even when a proxy strips Retry-After: the server's lock_timeout is 2 s.
          await waitFor(Math.min(Math.max(retryAfter ?? 0, 1), 10) * 1000 + Math.random() * 250, signal);
        }
      }
    },
    async confirmCartApplication(id: string, body: Record<string, unknown>): Promise<void> {
      if (!/^[a-zA-Z0-9-]{1,128}$/.test(id)) throw new Error('Invalid cart application');
      const token = await grant();
      const value = { ...body, capability: token.capability };
      const encoded = JSON.stringify(value);
      const url = `${proxyBase}/v1/cart-applications/${id}/confirm`;
      if (new TextEncoder().encode(encoded).byteLength > 48 * 1024) {
        await request(url, value);
        return;
      }
      // The Ajax cart is already verified: dispatch before returning and let the request survive
      // navigation.
      const options = buyerRequestOptions();
      void fetchImpl(url, {
        ...options,
        method: 'POST',
        keepalive: true,
        headers: { ...options.headers, 'Content-Type': 'application/json' },
        body: encoded,
      }).catch(() => {});
    },
    artwork: async <T>(path: string, init: RequestInit = {}): Promise<T> => {
      if (!/^\/api\/artwork(?:\/[a-f0-9-]+\/(?:complete|preview|status(?:\?includePreview=1)?))?$/.test(path))
        throw new Error('Invalid artwork action');
      return authorized((capability) =>
        request<T>(
          `${proxyBase}/guest${path.slice('/api/artwork'.length)}`,
          { ...(init.body ? JSON.parse(String(init.body)) : {}), capability },
          init.signal ?? undefined,
        ),
      );
    },
  };
}
export function cartJournal(storage: Pick<Storage, 'getItem' | 'setItem'>, root: string) {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(root)) throw new Error('Invalid cart root');
  const key = 'insignia-cart-unresolved-v2';
  const intentKey = 'insignia-cart-intent-v1';
  return {
    readUnresolved: () => storage.getItem(key) === '1',
    writeUnresolved: (value: boolean) => storage.setItem(key, value ? '1' : '0'),
    readIntent: () => {
      const text = storage.getItem(intentKey);
      if (text && text.length > 1024) throw new Error('Invalid cart recovery state');
      const value: unknown = text ? JSON.parse(text) : null;
      parseCartMutationIntent(value);
      return value;
    },
    writeIntent: (value: CartMutationIntent | null) =>
      storage.setItem(intentKey, JSON.stringify(parseCartMutationIntent(value))),
    writeRemoved: (count: number, name?: string) =>
      storage.setItem('insignia-cart-removed-v1', JSON.stringify([count, name])),
  };
}
export async function advisoryFingerprint(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
export function normalizeBuyerGeometry(geometry: GeometryV1): GeometryV1 {
  const normalize = (id: string) => id.replace(/^gid:\/\/shopify\/ProductVariant\//, '');
  return {
    ...geometry,
    views: geometry.views.map((view) => ({
      ...view,
      variantImages: view.variantImages.map((value) => ({ ...value, variantId: normalize(value.variantId) })),
      placements: view.placements.map((placement) => ({
        ...placement,
        ...(placement.variantOverrides
          ? {
              variantOverrides: placement.variantOverrides.map((value) => ({
                ...value,
                variantId: normalize(value.variantId),
              })),
            }
          : {}),
      })),
    })),
  };
}
