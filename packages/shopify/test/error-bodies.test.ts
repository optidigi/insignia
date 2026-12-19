import { describe, expect, it } from 'vitest';
import { createActiveSubscriptionClient, createPartnerGraphqlTransport } from '../src/active-subscription.js';
import { createShopifyAvailabilityHoldPort } from '../src/availability-hold.js';
import { createShopifyAvailabilityHoldV3Port } from '../src/availability-hold-v3.js';
import { createCatalogReader, createCatalogTransport } from '../src/catalog.js';
import { createShopifyAdminGraphqlReadTransport, resolveVariantContext } from '../src/contextual-pricing.js';
import { createCustomerArtworkRecipientReader } from '../src/orders/customer-artwork-recipient.js';
import { createOrderPresentationTransport } from '../src/orders/order-presentation.js';
import { readShopifyOrder } from '../src/orders/read-order.js';
import { readPrimaryMarketContext } from '../src/primary-market.js';
import { createPublicationAdminAdapter, createPublicationAdminHttpTransport } from '../src/publication-admin.js';
import { createShopifyOfflineRefreshTransport } from '../src/refresh.js';
import { readShopContext } from '../src/shop-context.js';
import {
  createStorefrontAccessToken,
  deleteStorefrontAccessToken,
  listStorefrontAccessTokens,
  probeStorefrontProducts,
  readMarketVariantAvailability,
} from '../src/storefront/market-availability.js';
import { readVariantAvailability } from '../src/storefront/variant-availability.js';

/**
 * Audit 3.3 (14 December 2026): a Shopify error response whose body the transport does not read is
 * cancelled, so its connection goes back to the pool at once instead of waiting for garbage collection.
 * Each case keeps the transport's existing answer for that status.
 */
const now = () => new Date('2026-10-15T12:00:00Z');
const credential = {
  kind: 'usable' as const,
  shopDomain: 'synthetic.myshopify.com',
  accessToken: 'synthetic-token',
  accessExpiresAt: new Date('2099-01-01T00:00:00Z'),
};
const credentials = { acquire: async () => credential };

/** An error response with a body that never ends, as a large one would look; counts how many bodies were cancelled. */
function unread(status: number) {
  let cancelled = 0;
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"errors":"synthetic"'));
        },
        cancel() {
          cancelled++;
        },
      }),
      { status, headers: { 'x-shopify-api-version': '2026-10' } },
    );
  }) as typeof fetch;
  return { fetchImpl, cancelled: () => cancelled, calls: () => calls };
}
const settle = (run: Promise<unknown>) =>
  run.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

const transports: Record<string, (fetchImpl: typeof fetch) => Promise<unknown>> = {
  'contextual pricing': (fetchImpl) =>
    resolveVariantContext(
      {
        shopId: 'tenant-1',
        installationGeneration: '7',
        productId: 'gid://shopify/Product/202',
        variantIds: ['gid://shopify/ProductVariant/303'],
        context: { country: 'NL' },
      },
      { transport: createShopifyAdminGraphqlReadTransport({ credentials, fetchImpl }), now },
    ),
  'offline token refresh': (fetchImpl) =>
    createShopifyOfflineRefreshTransport({ clientId: 'id', clientSecret: 'secret', fetchImpl, now }).refresh({
      shopDomain: 'synthetic.myshopify.com',
      refreshToken: 'synthetic-refresh',
    }),
  'Partner subscription': (fetchImpl) =>
    createActiveSubscriptionClient({
      transport: createPartnerGraphqlTransport({ organizationId: '1', accessToken: 'synthetic-token', fetchImpl }),
      now,
    }).read({ appId: 'gid://shopify/App/1', shopId: 'gid://shopify/Shop/2' }),
  'publication admin': (fetchImpl) =>
    createPublicationAdminAdapter({
      transport: createPublicationAdminHttpTransport({ credentials, fetchImpl, now }),
    }).read({
      shopId: 'tenant-1',
      installationGeneration: '7',
      shopifyShopId: 'gid://shopify/Shop/101',
      appId: '12345',
      field: 'registration',
      productId: 'gid://shopify/Product/202',
    }),
  'availability hold v1': (fetchImpl) =>
    createShopifyAvailabilityHoldPort({
      credentials,
      isCurrent: async () => true,
      fetchImpl,
      now,
      timeoutMs: 10_000,
    }).snapshot(
      {
        shopId: 'tenant-1',
        installationGeneration: '7',
        shopifyShopId: 'gid://shopify/Shop/101',
        appClientId: 'a'.repeat(32),
      },
      'gid://shopify/Product/202',
    ),
  'availability hold': (fetchImpl) =>
    createShopifyAvailabilityHoldV3Port({
      credentials,
      isCurrent: async () => true,
      fetchImpl,
      now,
      timeoutMs: 10_000,
    }).snapshot(
      {
        shopId: 'tenant-1',
        installationGeneration: '7',
        shopifyShopId: 'gid://shopify/Shop/101',
        appClientId: 'a'.repeat(32),
      },
      'gid://shopify/Product/202',
    ),
  catalog: (fetchImpl) =>
    createCatalogReader(
      createCatalogTransport({ shop: 'synthetic.myshopify.com', accessToken: 'synthetic-token', fetchImpl }),
    ).availabilityProduct('gid://shopify/Product/111'),
  'order presentation': (fetchImpl) =>
    createOrderPresentationTransport({
      shop: 'synthetic.myshopify.com',
      accessToken: 'synthetic-token',
      fetchImpl,
    }).read({
      id: 'gid://shopify/Order/100',
    }),
  'order read': (fetchImpl) =>
    readShopifyOrder(
      { shopId: 'tenant-1', installationGeneration: '7', orderId: 'gid://shopify/Order/100' },
      { credentials, currency: { exponent: () => 2 }, fetchImpl, clock: now },
    ),
  'customer artwork recipient': (fetchImpl) =>
    createCustomerArtworkRecipientReader({
      credentials: { acquire: async () => ({ ...credential, authorizationBinding: 'synthetic-binding' }) },
      fetchImpl,
      clock: now,
    }).read({ shopId: 'tenant-1', installationGeneration: '7', orderId: 'gid://shopify/Order/100' }),
  'primary Market': (fetchImpl) =>
    readPrimaryMarketContext(
      { shopId: 'tenant-1', installationGeneration: '7', shopifyShopId: '105501393179' },
      { credentials, fetchImpl, now },
    ),
  'shop context': (fetchImpl) =>
    readShopContext(
      { shopId: 'tenant-1', installationGeneration: '7', shopifyShopId: '105501393179' },
      { credentials, fetchImpl, now },
    ),
  'variant availability': (fetchImpl) =>
    readVariantAvailability(
      {
        shopId: 'tenant-1',
        installationGeneration: '7',
        productId: 'gid://shopify/Product/111',
        variantIds: ['gid://shopify/ProductVariant/222'],
      },
      { credentials, fetchImpl, clock: now },
    ),
  'Market variant availability': (fetchImpl) =>
    readMarketVariantAvailability(
      {
        shopId: 'tenant-1',
        installationGeneration: '7',
        productId: 'gid://shopify/Product/111',
        variantIds: ['gid://shopify/ProductVariant/222'],
        country: 'NL',
      },
      {
        storefront: { shopDomain: 'synthetic.myshopify.com', accessToken: 'synthetic-storefront' },
        fetchImpl,
        clock: now,
      },
    ),
  'Storefront token creation': (fetchImpl) =>
    createStorefrontAccessToken(
      { shopId: 'tenant-1', installationGeneration: '7' },
      { credentials, fetchImpl, clock: now },
    ),
  'Storefront product probe': (fetchImpl) =>
    probeStorefrontProducts(
      { shopDomain: 'synthetic.myshopify.com', accessToken: 'synthetic-storefront' },
      { fetchImpl },
    ),
  'Storefront token list': (fetchImpl) =>
    listStorefrontAccessTokens(
      { shopId: 'tenant-1', installationGeneration: '7' },
      { credentials, fetchImpl, clock: now },
    ),
  'Storefront token deletion': (fetchImpl) =>
    deleteStorefrontAccessToken(
      { shopId: 'tenant-1', installationGeneration: '7' },
      'gid://shopify/StorefrontAccessToken/1',
      { credentials, fetchImpl, clock: now },
    ),
};

describe.each(Object.entries(transports))('%s', (_name, read) => {
  it.each([429, 503, 404])('cancels an unread %i body and keeps its answer', async (status) => {
    const response = unread(status);
    const outcome = await settle(read(response.fetchImpl));
    // A transport that answers a status with an error still does; one that answers null still does.
    expect('error' in outcome ? outcome.error : outcome.value).not.toBeUndefined();
    expect(response.calls()).toBeGreaterThan(0);
    // Every response body, including each retry's, is cancelled.
    expect(response.cancelled()).toBe(response.calls());
  });
});
