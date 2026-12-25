import { CheckoutUnverifiedError, type VerifiedOrder } from '@insignia/application';
import { describe, expect, it, vi } from 'vitest';
import { createShopifyCheckoutPurchaseAdmission } from '../../src/orders/checkout-admission.js';
import { RUNTIME_RELEASE_PROFILES } from '../../src/runtime-release-profile.js';
import { graphqlRequest, required } from '../fixture-assertions.js';
import { STORE_INSTALLATION_ID, STORE_MISMATCHES, storeBody } from '../store-body.js';

const now = new Date('2026-10-13T12:00:00.000Z');
const scope = { shopId: 'tenant', installationGeneration: '1' };
const functions = required(RUNTIME_RELEASE_PROFILES[0]).functions;
function fixture() {
  const { data: provider } = storeBody({
    shopifyShopId: 'gid://shopify/Shop/101',
    appId: '123',
    appKey: 'owned-client',
    apiVersion: functions.apiVersion,
  });
  const active = {
    shopId: scope.shopId,
    installationGeneration: '1',
    shopDomain: 'owned.myshopify.com',
    shopifyShopId: '101',
    externalInstallationId: STORE_INSTALLATION_ID,
  };
  const config = {
    appId: '123',
    appClientId: 'owned-client',
    origin: {
      creatorAppId: 'gid://shopify/App/77',
      supportedFrom: '2026-10-13T11:00:00.000Z',
    },
    tenants: { getActiveProviderScope: vi.fn(async () => active) },
    credentials: {
      acquire: vi.fn(async () => ({
        kind: 'usable' as const,
        shopDomain: active.shopDomain,
        accessToken: 'synthetic-admission-token',
        accessExpiresAt: new Date(+now + 60_000),
      })),
    },
    functions,
    clock: () => now,
    fetchImpl: vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: provider }))),
  };
  const order: VerifiedOrder = {
    updatedAt: now.toISOString(),
    currency: 'EUR',
    totalPriceMinor: '0',
    test: false,
    edited: false,
    sourceApiVersion: '2026-07',
    complete: true,
    financialStatus: 'PAID',
    cancelledAt: null,
    lines: [],
    transactions: [],
    refunds: [],
    ...scope,
    orderId: 'gid://shopify/Order/900',
    createdAt: '2026-10-13T11:30:00.000Z',
    observedAt: now.toISOString(),
    checkoutOrigin: {
      creatorAppId: config.origin.creatorAppId,
      sourceName: 'web',
      checkoutTokenDigest: 'e'.repeat(64),
    },
    country: null,
    marketId: null,
    contextVerified: false,
  };
  return { config, order, provider, active };
}

describe('current checkout purchase admission', () => {
  it.each(['unqualified', 'foreign_creator', 'other_channel', 'prequalification'])(
    'rejects %s orders without provider access',
    async (caseName) => {
      const { config, order } = fixture();
      // Missing configured origin deliberately violates the typed input to test fail-closed admission.
      if (caseName === 'unqualified') config.origin = null as unknown as typeof config.origin;
      if (caseName === 'foreign_creator' && order.checkoutOrigin)
        order.checkoutOrigin.creatorAppId = 'gid://shopify/App/88';
      if (caseName === 'other_channel' && order.checkoutOrigin) order.checkoutOrigin.sourceName = 'pos';
      if (caseName === 'prequalification') order.createdAt = '2026-10-13T10:59:59.000Z';
      expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
      expect(config.fetchImpl).not.toHaveBeenCalled();
    },
  );
  it.each(STORE_MISMATCHES)('does not admit an order while the store shows %s', async (_name, change, reason) => {
    const { config, order, provider } = fixture();
    change(provider);
    await expect(createShopifyCheckoutPurchaseAdmission(config).admit({ order })).rejects.toMatchObject({
      name: 'CheckoutUnverifiedError',
      cause: { name: 'StoreReleaseError', reason },
    });
    expect(config.fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('does not admit an order on a failed or stale read, so the worker tries again', async () => {
    const failed = fixture();
    failed.config.fetchImpl.mockImplementation(async () => new Response('', { status: 503 }));
    await expect(createShopifyCheckoutPurchaseAdmission(failed.config).admit(failed)).rejects.toThrow(
      CheckoutUnverifiedError,
    );
    const slow = fixture();
    let reads = 0;
    slow.config.clock = () => new Date(+now + (reads++ === 0 ? 0 : 31_000));
    await expect(createShopifyCheckoutPurchaseAdmission(slow.config).admit(slow)).rejects.toThrow(
      CheckoutUnverifiedError,
    );
    const old = fixture();
    old.order.observedAt = '2026-10-13T11:59:29.000Z';
    await expect(createShopifyCheckoutPurchaseAdmission(old.config).admit(old)).rejects.toThrow(
      CheckoutUnverifiedError,
    );
    expect(old.config.fetchImpl).not.toHaveBeenCalled();
  });
  it("admits an order from any store through that store's own installation and credentials", async () => {
    const { config, order, active } = fixture();
    order.shopId = 'another-tenant';
    active.shopId = 'another-tenant';
    active.shopDomain = 'another.myshopify.com';
    config.credentials.acquire.mockImplementation(async () => ({
      kind: 'usable',
      shopDomain: 'another.myshopify.com',
      accessToken: 'synthetic-admission-token',
      accessExpiresAt: new Date(+now + 60_000),
    }));
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).not.toBeNull();
    expect(config.tenants.getActiveProviderScope).toHaveBeenCalledWith({
      shopId: 'another-tenant',
      installationGeneration: '1',
    });
    expect(String(required(config.fetchImpl.mock.calls[0])[0])).toBe(
      'https://another.myshopify.com/admin/api/2026-10/graphql.json',
    );
  });
  it("rejects an order whose installation is not the store's active one", async () => {
    const { config, order } = fixture();
    order.installationGeneration = '2';
    config.tenants.getActiveProviderScope.mockResolvedValue(null as never);
    await expect(createShopifyCheckoutPurchaseAdmission(config).admit({ order })).rejects.toThrow(
      CheckoutUnverifiedError,
    );
    expect(config.fetchImpl).not.toHaveBeenCalled();
  });
  it('rejects an installation that changes during the authenticated provider read', async () => {
    const { config, order, active, provider } = fixture();
    config.fetchImpl.mockImplementation(async () => {
      active.installationGeneration = '2';
      return new Response(JSON.stringify({ data: provider }));
    });
    await expect(createShopifyCheckoutPurchaseAdmission(config).admit({ order })).rejects.toThrow(
      CheckoutUnverifiedError,
    );
  });
  it('rejects credentials for a different destination before sending a request', async () => {
    const { config, order } = fixture();
    config.credentials.acquire.mockImplementation(async () => ({
      kind: 'usable',
      shopDomain: 'different.myshopify.com',
      accessToken: 'synthetic-admission-token',
      accessExpiresAt: new Date(+now + 60_000),
    }));
    await expect(createShopifyCheckoutPurchaseAdmission(config).admit({ order })).rejects.toThrow(
      CheckoutUnverifiedError,
    );
    expect(config.fetchImpl).not.toHaveBeenCalled();
  });
  it('admits an order from a store that shows this release, on one request', async () => {
    const { config, order } = fixture();
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toEqual({
      creatorAppId: 'gid://shopify/App/77',
      enforcementObservedAt: now.toISOString(),
    });
    expect(config.fetchImpl).toHaveBeenCalledTimes(1);
    const [url, rawInit] = required(config.fetchImpl.mock.calls[0]);
    const init = required(rawInit);
    expect(url).toBe('https://owned.myshopify.com/admin/api/2026-10/graphql.json');
    expect(graphqlRequest(String(init.body)).query).toMatch(/query InsigniaOwnedFunctions/);
  });
  it('admits an order staff made from a draft, and no other order of that app or source', async () => {
    const { config, order } = fixture();
    const draft = {
      creatorAppId: 'gid://shopify/App/1354745',
      sourceName: 'shopify_draft_order',
      checkoutTokenDigest: 'e'.repeat(64),
    };
    const admit = (change: Partial<NonNullable<VerifiedOrder['checkoutOrigin']>>) =>
      createShopifyCheckoutPurchaseAdmission(config).admit({
        order: { ...order, checkoutOrigin: { ...draft, ...change } },
      });
    expect(await admit({})).toEqual({
      creatorAppId: 'gid://shopify/App/1354745',
      enforcementObservedAt: now.toISOString(),
    });
    config.fetchImpl.mockClear();
    expect(await admit({ sourceName: 'web' })).toBeNull();
    expect(await admit({ creatorAppId: config.origin.creatorAppId })).toBeNull();
    expect(await admit({ creatorAppId: 'gid://shopify/App/88' })).toBeNull();
    expect(await admit({ checkoutTokenDigest: null })).toBeNull();
    expect(config.fetchImpl).not.toHaveBeenCalled();
  });
});
