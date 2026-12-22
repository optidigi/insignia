import type { ExpectedFunctionBuild, VerifiedOrder } from '@insignia/application';
import { describe, expect, it, vi } from 'vitest';
import { createShopifyCheckoutPurchaseAdmission } from '../../src/orders/checkout-admission.js';
import { graphqlRequest, required } from '../fixture-assertions.js';

const now = new Date('2026-10-13T12:00:00.000Z');
const scope = { shopId: 'tenant', installationGeneration: '1', appClientId: 'owned-client' };
function fixture(functionApiVersion = '2026-07') {
  const identity = (surface: 'transform' | 'validation') => ({
    functionId: `function-${surface}`,
    handle: `insignia-experimental-v2-${surface}`,
    apiType: surface === 'transform' ? ('cart_transform' as const) : ('cart_checkout_validation' as const),
    apiVersion: functionApiVersion,
    inputQuerySha256: (surface === 'transform' ? 'a' : 'b').repeat(64),
    wasmSha256: (surface === 'transform' ? 'c' : 'd').repeat(64),
  });
  const expectedBuild: ExpectedFunctionBuild = {
    ...scope,
    schemaVersion: 2,
    sourceCommit: '1'.repeat(40),
    appVersionRef: 'active-reviewed',
    devPreviewRef: null,
    transform: identity('transform'),
    validation: identity('validation'),
    targetModules: {
      transform: { moduleId: 'module-transform', target: 'cart.transform.run', export: 'cart_transform_run' },
      validation: {
        moduleId: 'module-validation',
        target: 'cart.validations.generate.run',
        export: 'cart_validations_generate_run',
      },
    },
  };
  const attestation = {
    ...structuredClone(expectedBuild),
    evidenceKind: 'RELEASE_BOUND',
    observedAt: now.toISOString(),
    targetObservedAt: now.toISOString(),
    expiresAt: '2026-10-13T12:00:30.000Z',
  };
  const provider = {
    shop: { id: 'gid://shopify/Shop/101' },
    shopifyFunctions: {
      nodes: [expectedBuild.transform, expectedBuild.validation].map((item) => ({
        id: item.functionId,
        handle: item.handle,
        appKey: scope.appClientId,
        apiVersion: item.apiVersion,
        apiType: item.apiType,
        inputQuery: null,
      })),
      pageInfo: { hasNextPage: false },
    },
    cartTransforms: {
      nodes: [{ id: 'transform-instance', functionId: expectedBuild.transform.functionId, blockOnFailure: true }],
      pageInfo: { hasNextPage: false },
    },
    validations: {
      nodes: [
        {
          id: 'validation-instance',
          enabled: true,
          blockOnFailure: true,
          shopifyFunction: {
            id: expectedBuild.validation.functionId,
            handle: expectedBuild.validation.handle,
            appKey: scope.appClientId,
          },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
  };
  const active = {
    shopId: scope.shopId,
    installationGeneration: '1',
    shopDomain: 'owned.myshopify.com',
    shopifyShopId: '101',
  };
  const config = {
    appId: '123',
    appClientId: scope.appClientId,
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
    release: { read: vi.fn(async () => ({ expectedBuild, attestation })) },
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
  return { config, order, expectedBuild, attestation, provider, active };
}

describe('current checkout purchase admission', () => {
  it.each(['unqualified', 'foreign_creator', 'other_channel', 'prequalification', 'stale_order'])(
    'rejects %s orders without provider access',
    async (caseName) => {
      const { config, order } = fixture();
      // Missing configured origin deliberately violates the typed input to test fail-closed admission.
      if (caseName === 'unqualified') config.origin = null as unknown as typeof config.origin;
      if (caseName === 'foreign_creator' && order.checkoutOrigin)
        order.checkoutOrigin.creatorAppId = 'gid://shopify/App/88';
      if (caseName === 'other_channel' && order.checkoutOrigin) order.checkoutOrigin.sourceName = 'pos';
      if (caseName === 'prequalification') order.createdAt = '2026-10-13T10:59:59.000Z';
      if (caseName === 'stale_order') order.observedAt = '2026-10-13T11:59:29.000Z';
      expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
      expect(config.release.read).not.toHaveBeenCalled();
      expect(config.fetchImpl).not.toHaveBeenCalled();
    },
  );
  it.each([
    'disabled',
    'nonblocking',
    'nonblocking_transform_ready_shape',
    'nonblocking_validation_ready_shape',
    'missing_transform',
    'missing_validation',
    'foreign_function',
    'wrong_shop',
    'incomplete',
    'http_failure',
  ])('rejects %s current provider evidence without retry', async (caseName) => {
    const { config, order, provider } = fixture();
    // A new store's deployment before blocking is on (spec §6.2) has a real ID and createdAt, so it reads
    // non_blocking rather than drift; admission must still refuse it.
    if (caseName === 'nonblocking_transform_ready_shape' && provider.cartTransforms.nodes[0])
      Object.assign(provider.cartTransforms.nodes[0], {
        id: 'gid://shopify/CartTransform/11',
        createdAt: '2026-10-13T11:00:00.000Z',
        blockOnFailure: false,
      });
    if (caseName === 'nonblocking_validation_ready_shape' && provider.validations.nodes[0])
      Object.assign(provider.validations.nodes[0], {
        id: 'gid://shopify/Validation/12',
        createdAt: '2026-10-13T11:00:00.000Z',
        blockOnFailure: false,
      });
    if (caseName === 'missing_transform') provider.cartTransforms.nodes = [];
    if (caseName === 'missing_validation') provider.validations.nodes = [];
    if (caseName === 'disabled' && provider.validations.nodes[0]) provider.validations.nodes[0].enabled = false;
    if (caseName === 'nonblocking' && provider.cartTransforms.nodes[0])
      provider.cartTransforms.nodes[0].blockOnFailure = false;
    if (caseName === 'foreign_function' && provider.shopifyFunctions.nodes[0])
      provider.shopifyFunctions.nodes[0].appKey = 'foreign-client';
    if (caseName === 'wrong_shop') provider.shop.id = 'gid://shopify/Shop/202';
    if (caseName === 'incomplete') provider.shopifyFunctions.pageInfo.hasNextPage = true;
    if (caseName === 'http_failure') config.fetchImpl.mockImplementation(async () => new Response('', { status: 503 }));
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
    expect(config.fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each(['artifact_drift', 'scope_drift', 'expired', 'slow_read'])(
    'rejects %s trusted release evidence',
    async (caseName) => {
      const { config, order, attestation } = fixture();
      if (caseName === 'artifact_drift')
        attestation.transform = { ...attestation.transform, wasmSha256: 'f'.repeat(64) };
      if (caseName === 'scope_drift') attestation.installationGeneration = '2';
      if (caseName === 'expired') attestation.expiresAt = now.toISOString();
      if (caseName === 'slow_read') {
        let reads = 0;
        config.clock = () => new Date(+now + (reads++ === 0 ? 0 : 31_000));
      }
      expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
    },
  );
  it("admits an order from any store through that store's own installation, credentials and release scope", async () => {
    const { config, order, active, expectedBuild, attestation } = fixture();
    // That store's own release record carries its scope.
    Object.assign(expectedBuild, { shopId: 'another-tenant' });
    attestation.shopId = 'another-tenant';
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
    expect(config.release.read).toHaveBeenCalledWith({ scope: { ...scope, shopId: 'another-tenant' }, now });
    expect(String(required(config.fetchImpl.mock.calls[0])[0])).toBe(
      'https://another.myshopify.com/admin/api/2026-10/graphql.json',
    );
  });
  it("rejects an order whose installation is not the store's active one", async () => {
    const { config, order } = fixture();
    order.installationGeneration = '2';
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
    expect(config.release.read).not.toHaveBeenCalled();
    expect(config.fetchImpl).not.toHaveBeenCalled();
  });
  it('rejects an installation that changes during the authenticated provider read', async () => {
    const { config, order, active, provider } = fixture();
    config.fetchImpl.mockImplementation(async () => {
      active.installationGeneration = '2';
      return new Response(JSON.stringify({ data: provider }));
    });
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
  });
  it('rejects credentials for a different destination before sending a request', async () => {
    const { config, order } = fixture();
    config.credentials.acquire.mockImplementation(async () => ({
      kind: 'usable',
      shopDomain: 'different.myshopify.com',
      accessToken: 'synthetic-admission-token',
      accessExpiresAt: new Date(+now + 60_000),
    }));
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
    expect(config.fetchImpl).not.toHaveBeenCalled();
  });
  it('admits a scoped qualified origin using current authenticated Function objects and independent release evidence', async () => {
    const { config, order } = fixture();
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toEqual({
      creatorAppId: 'gid://shopify/App/77',
      enforcementObservedAt: now.toISOString(),
    });
    const [url, rawInit] = required(config.fetchImpl.mock.calls[0]);
    const init = required(rawInit);
    expect(url).toBe('https://owned.myshopify.com/admin/api/2026-10/graphql.json');
    expect(graphqlRequest(String(init.body)).query).toMatch(/query InsigniaOwnedFunctions/);
    expect(config.release.read).toHaveBeenCalledWith({ scope, now });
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
  it('admits Functions Shopify reports at 2026-10 when the release build names 2026-10', async () => {
    const { config, order } = fixture('2026-10');
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toEqual({
      creatorAppId: 'gid://shopify/App/77',
      enforcementObservedAt: now.toISOString(),
    });
  });
  it('rejects Functions Shopify reports at a version the release build does not name', async () => {
    const { config, order, provider } = fixture('2026-07');
    for (const item of provider.shopifyFunctions.nodes) item.apiVersion = '2026-10';
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
  });
  it('rejects a release build at an API version this server does not support, before any provider read', async () => {
    const { config, order } = fixture('2027-01');
    expect(await createShopifyCheckoutPurchaseAdmission(config).admit({ order })).toBeNull();
    expect(config.fetchImpl).not.toHaveBeenCalled();
  });
});
