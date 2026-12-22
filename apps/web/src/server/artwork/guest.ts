import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ArtworkScope } from '@insignia/application';
import { BUYER_ELIGIBILITY_BATCH_MAX } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import { artworkJsonBody } from './body.ts';

type Guest = {
  version: 'm6-guest-v1';
  shop: string;
  shopId: string;
  generation: string;
  productId: string;
  nonce: string;
  expiresAt: number;
};
const productIdPattern = /^[1-9][0-9]{0,19}$/;
/**
 * The products of a batched storefront eligibility read: one `productIds` parameter (and no `productId`) holding
 * 1 to BUYER_ELIGIBILITY_BATCH_MAX distinct, comma-separated product IDs. Anything else names no products.
 */
function eligibilityProductIds(url: URL): string[] | null {
  const lists = url.searchParams.getAll('productIds');
  if (lists.length !== 1 || url.searchParams.has('productId')) return null;
  const ids = (lists[0] ?? '').split(',');
  return ids.length <= BUYER_ELIGIBILITY_BATCH_MAX &&
    new Set(ids).size === ids.length &&
    ids.every((id) => productIdPattern.test(id))
    ? ids
    : null;
}
type ActiveShop = NonNullable<Awaited<ReturnType<DurableCore['tenants']['getShopByDomain']>>>;
/** Reads (or reuses) the active shop of a signed proxy domain; `read` is the uncached read. */
export type ActiveShopLookup = (
  shopDomain: string,
  read: () => Promise<ActiveShop | null>,
) => Promise<ActiveShop | null>;
/** App Proxy proves routing identity; the separate resource capability proves session ownership. */
export function createArtworkGuestAuthority(input: {
  core: Pick<DurableCore, 'tenants' | 'acceptedQuotes'>;
  verifyProxy(url: URL): Promise<{ shop: string } | null>;
  secret: string;
  clock?: () => number;
  /** Explicit buyer-session budget; standalone M6 callers keep their four-hour window. */
  sessionDurationMs?: number;
}) {
  if (!input.secret) throw new Error('Guest capability configuration missing');
  const clock = input.clock ?? Date.now;
  const sessionDurationMs = input.sessionDurationMs ?? 4 * 60 * 60 * 1000;
  if (!Number.isSafeInteger(sessionDurationMs) || sessionDurationMs < 60_000 || sessionDurationMs > 7 * 86400_000)
    throw new Error('Guest session duration invalid');
  const digest = (body: string) =>
    createHmac('sha256', input.secret).update('insignia-artwork-guest-v1\0').update(body).digest();
  /** The shop of a signed proxy domain when its current installation is active. */
  async function activeShop(shopDomain: string): Promise<ActiveShop | null> {
    const shop = await input.core.tenants.getShopByDomain(shopDomain);
    if (!shop) return null;
    const active = await input.core.tenants.getCurrentAdminInstallation(shop.shopId);
    return active?.active && active.generation === shop.currentGeneration ? shop : null;
  }
  const lookupShop = (shopDomain: string, lookup?: ActiveShopLookup) =>
    lookup ? lookup(shopDomain, () => activeShop(shopDomain)) : activeShop(shopDomain);
  /** A signed proxy shop with an active installation and one well-formed product ID; publication is not checked. */
  async function shopResource(request: Request, expected?: Guest, lookup?: ActiveShopLookup) {
    const url = new URL(request.url);
    const proxy = await input.verifyProxy(url);
    if (!proxy || (expected && expected.shop !== proxy.shop)) return null;
    // Routing authority is the signed proxy shop, never the unsigned Origin header.
    // Storefront custom domains are supported. Guest mutation authority is a private
    // body capability (no ambient cookies); JSON responses expose no cross-origin grant.
    // A caller with that bearer capability has the same authority when Origin is absent.
    const shop = await lookupShop(proxy.shop, lookup);
    if (!shop || (expected && (shop.shopId !== expected.shopId || shop.currentGeneration !== expected.generation)))
      return null;
    const productId = expected?.productId ?? url.searchParams.get('productId');
    if (
      !productId ||
      !/^[1-9][0-9]{0,19}$/.test(productId) ||
      (!expected && url.searchParams.getAll('productId').length !== 1)
    )
      return null;
    return { shop, productId };
  }
  async function resource(request: Request) {
    const authorized = await shopResource(request);
    if (!authorized || !(await input.core.acceptedQuotes.getEffective(authorized.shop.shopId, authorized.productId)))
      return null;
    return authorized;
  }
  const scopeOf = (authorized: Awaited<ReturnType<typeof shopResource>>) =>
    authorized
      ? {
          shopId: authorized.shop.shopId,
          installationGeneration: authorized.shop.currentGeneration,
          productId: authorized.productId,
        }
      : null;
  return {
    async resolve(request: Request) {
      if (request.method !== 'GET') return null;
      return scopeOf(await resource(request));
    },
    /**
     * The signed shop and product of a GET, whether or not the product has an effective publication.
     * `lookup` may reuse the shop and installation read; only the storefront eligibility hint passes one.
     */
    async resolveShop(request: Request, lookup?: ActiveShopLookup) {
      if (request.method !== 'GET') return null;
      return scopeOf(await shopResource(request, undefined, lookup));
    },
    /**
     * The signed shop of a GET and the products of its `productIds` list (one storefront page's products), whether
     * or not they have an effective publication. The checks are `resolveShop`'s, for every product at once: a
     * malformed or oversized list, an unsigned request or an inactive shop names nothing. The list is checked
     * before any shop read.
     */
    async resolveShopProducts(request: Request, lookup?: ActiveShopLookup) {
      if (request.method !== 'GET') return null;
      const url = new URL(request.url);
      const proxy = await input.verifyProxy(url);
      const productIds = proxy ? eligibilityProductIds(url) : null;
      if (!proxy || !productIds) return null;
      const shop = await lookupShop(proxy.shop, lookup);
      return shop ? { shopId: shop.shopId, installationGeneration: shop.currentGeneration, productIds } : null;
    },
    async issue(request: Request) {
      if (request.method !== 'GET') return null;
      const authorized = await resource(request);
      if (!authorized) return null;
      const expiresAt = clock() + sessionDurationMs;
      const guest: Guest = {
        version: 'm6-guest-v1',
        shop: authorized.shop.shopDomain,
        shopId: authorized.shop.shopId,
        generation: authorized.shop.currentGeneration,
        productId: authorized.productId,
        nonce: randomBytes(32).toString('base64url'),
        expiresAt,
      };
      const body = Buffer.from(JSON.stringify(guest)).toString('base64url');
      return {
        token: `${body}.${digest(body).toString('base64url')}`,
        expiresAt: new Date(expiresAt).toISOString(),
        // Exactly what verify derives from this token.
        scope: {
          kind: 'guest' as const,
          shopId: guest.shopId,
          installationGeneration: guest.generation,
          ownerHash: createHash('sha256').update(guest.nonce).digest('hex'),
        },
      };
    },
    async verify(request: Request): Promise<ArtworkScope | null> {
      if (
        request.method !== 'POST' ||
        request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
      )
        return null;
      const envelope = await artworkJsonBody(request);
      if (
        !envelope ||
        typeof envelope !== 'object' ||
        Array.isArray(envelope) ||
        Object.keys(envelope).some((key) => !['capability', 'contentType', 'byteLength'].includes(key))
      )
        return null;
      const token = envelope.capability;
      if (typeof token !== 'string' || token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
        return null;
      const [body, signature] = token.split('.');
      if (!body || !signature) return null;
      const supplied = Buffer.from(signature, 'base64url'),
        expected = digest(body);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
      let guest: Guest;
      try {
        guest = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      } catch {
        return null;
      }
      if (
        !guest ||
        guest.version !== 'm6-guest-v1' ||
        !Number.isSafeInteger(guest.expiresAt) ||
        guest.expiresAt <= clock() ||
        guest.expiresAt > clock() + sessionDurationMs ||
        typeof guest.nonce !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(guest.nonce)
      )
        return null;
      // The session is the shopper's for the whole store; what it may do with a product, each route checks. So it
      // outlives its first product's customization being taken off.
      if (!(await shopResource(request, guest))) return null;
      return {
        kind: 'guest',
        shopId: guest.shopId,
        installationGeneration: guest.generation,
        ownerHash: createHash('sha256').update(guest.nonce).digest('hex'),
      };
    },
  };
}
