import { describe, expect, it, vi } from 'vitest';
import { createStorefrontAccessToken, readMarketVariantAvailability } from '../src/storefront/market-availability.js';
import { graphqlRequest, required } from './fixture-assertions.js';

const now = new Date('2026-12-15T12:00:00.000Z');
const target = {
  shopId: 'tenant',
  installationGeneration: '1',
  productId: 'gid://shopify/Product/111',
  variantIds: ['gid://shopify/ProductVariant/222', 'gid://shopify/ProductVariant/333'] as const,
  country: 'NL',
};
const storefront = { shopDomain: 'owned.myshopify.com', accessToken: 'synthetic-storefront-token' };
const node = (id: string, available: boolean) => ({
  id,
  availableForSale: available,
  product: { id: target.productId },
});
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function reader(response: () => Response | Promise<Response>) {
  const fetchImpl = vi.fn<typeof fetch>(async () => response());
  return { fetchImpl, read: () => readMarketVariantAvailability(target, { storefront, fetchImpl, clock: () => now }) };
}

describe('Storefront Market variant availability', () => {
  it("reads availableForSale in the buyer's country with the stored token, in requested order", async () => {
    const { fetchImpl, read } = reader(() =>
      answer({ data: { nodes: [node(target.variantIds[1], true), node(target.variantIds[0], false)] } }),
    );
    expect(await read()).toEqual({
      kind: 'observed',
      snapshot: {
        shopId: 'tenant',
        installationGeneration: '1',
        productId: target.productId,
        observedAt: now.toISOString(),
        freshUntil: '2026-12-15T12:00:30.000Z',
        variants: [
          { id: target.variantIds[0], available: false },
          { id: target.variantIds[1], available: true },
        ],
      },
    });
    const [url, init] = required(fetchImpl.mock.calls[0]);
    const options = required(init);
    expect(url).toBe('https://owned.myshopify.com/api/2026-10/graphql.json');
    expect(options.redirect).toBe('error');
    const headers = new Headers(options.headers);
    expect(headers.get('X-Shopify-Storefront-Access-Token')).toBe(storefront.accessToken);
    // A public token: Shopify documents the buyer IP header only for private tokens.
    expect(headers.has('Shopify-Storefront-Buyer-IP')).toBe(false);
    const request = graphqlRequest(String(options.body));
    expect(request.query).toContain('@inContext(country: $country)');
    expect(request.variables).toEqual({ ids: target.variantIds, country: 'NL' });
  });

  it('gives no answer, so the caller keeps the Admin check, on a locked Online Store, hidden variants or throttling', async () => {
    const locked = { errors: [{ message: 'Online Store channel is locked.', extensions: { code: 'BAD_REQUEST' } }] };
    for (const [response, reason] of [
      [() => answer(locked, 400), 'channel_locked'],
      [() => answer(locked), 'channel_locked'],
      [() => answer({ data: { nodes: [node(target.variantIds[0], true), null] } }), 'not_visible'],
      [() => new Response('', { status: 429 }), 'throttled'],
      [() => new Response('<html>', { status: 430 }), 'throttled'],
    ] as const) {
      expect(await reader(response).read()).toEqual({ kind: 'unanswered', reason });
    }
  });

  it('reports a rejected token so the caller can replace it', async () => {
    for (const response of [
      () => new Response('', { status: 401 }),
      () => new Response('', { status: 403 }),
      () => answer({ errors: [{ message: 'denied', extensions: { code: 'ACCESS_DENIED' } }] }),
    ])
      expect(await reader(response).read()).toEqual({ kind: 'token_rejected' });
  });

  it('keeps refusal semantics for other failures: transient ones are retryable', async () => {
    const cases = [
      [() => new Response('', { status: 503 }), 'provider_unavailable'],
      [
        () => answer({ errors: [{ message: 'x', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] }),
        'provider_unavailable',
      ],
      [() => answer({ errors: [{ message: 'x', extensions: { code: 'MAX_COMPLEXITY_EXCEEDED' } }] }), 'provider_error'],
      [() => new Response('', { status: 400 }), 'provider_error'],
      [() => new Response('x'.repeat(128 * 1024 + 1)), 'invalid_provider_shape'],
      [() => answer({ data: { nodes: [node(target.variantIds[0], true)] } }), 'invalid_provider_shape'],
      [
        () =>
          answer({
            data: {
              nodes: [node(target.variantIds[0], true), { ...node(target.variantIds[1], true), product: { id: 'x' } }],
            },
          }),
        'wrong_identity',
      ],
      [
        () => answer({ data: { nodes: [node(target.variantIds[0], true), node(target.variantIds[0], true)] } }),
        'wrong_identity',
      ],
      [
        () =>
          answer({
            data: {
              nodes: [node(target.variantIds[0], true), { ...node(target.variantIds[1], true), availableForSale: 1 }],
            },
          }),
        'invalid_provider_shape',
      ],
      [
        () => {
          throw new Error(storefront.accessToken);
        },
        'provider_unavailable',
      ],
    ] as const;
    for (const [response, kind] of cases) {
      const failure = await reader(response)
        .read()
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: 'VariantAvailabilityError', kind });
      expect(String(failure)).not.toContain(storefront.accessToken);
    }
  });

  it('refuses invalid requests before any provider call', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const [value, token] of [
      [{ ...target, country: 'nl' }, storefront],
      [{ ...target, variantIds: [] }, storefront],
      [{ ...target, variantIds: [target.variantIds[0], target.variantIds[0]] }, storefront],
      [{ ...target, productId: 'gid://shopify/Product/x' }, storefront],
      [target, { ...storefront, shopDomain: 'evil.example' }],
      [target, { ...storefront, accessToken: 'a\nb' }],
    ] as const)
      await expect(
        readMarketVariantAvailability(value, { storefront: token, fetchImpl, clock: () => now }),
      ).rejects.toThrow('invalid_request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('has a hard deadline even when the transport ignores its signal', async () => {
    vi.useFakeTimers();
    try {
      const { read } = reader(() => new Promise<Response>(() => {}));
      const assertion = expect(read()).rejects.toThrow('provider_unavailable');
      await vi.advanceTimersByTimeAsync(10001);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Storefront access token creation', () => {
  const credentials = (expiresInMs = 60000) => ({
    acquire: vi.fn(async () => ({
      kind: 'usable' as const,
      shopDomain: 'owned.myshopify.com',
      accessToken: 'synthetic-admin-token',
      accessExpiresAt: new Date(+now + expiresInMs),
    })),
  });
  const created = (handles: string[]) =>
    answer({
      data: {
        storefrontAccessTokenCreate: {
          storefrontAccessToken: {
            accessToken: 'new-storefront-token',
            accessScopes: handles.map((handle) => ({ handle })),
          },
          userErrors: [],
        },
      },
    });
  const scope = { shopId: 'tenant', installationGeneration: '1' };

  it('creates one token with the offline Admin credential and returns it when it carries the product listing scope', async () => {
    const source = credentials();
    const fetchImpl = vi.fn<typeof fetch>(async () => created(['unauthenticated_read_product_listings']));
    expect(await createStorefrontAccessToken(scope, { credentials: source, fetchImpl, clock: () => now })).toBe(
      'new-storefront-token',
    );
    expect(source.acquire).toHaveBeenCalledWith(scope);
    const [url, init] = required(fetchImpl.mock.calls[0]);
    const options = required(init);
    expect(url).toBe('https://owned.myshopify.com/admin/api/2026-10/graphql.json');
    expect(new Headers(options.headers).get('X-Shopify-Access-Token')).toBe('synthetic-admin-token');
    expect(options.redirect).toBe('error');
    const request = graphqlRequest(String(options.body));
    expect(request.query).toContain('storefrontAccessTokenCreate');
    expect(request.variables).toEqual({ input: { title: 'Insignia Market availability' } });
  });

  it('returns no token for every failure, so the caller keeps the Admin check', async () => {
    const responses = [
      () => created([]),
      () =>
        answer({
          data: {
            storefrontAccessTokenCreate: {
              storefrontAccessToken: null,
              userErrors: [{ field: null, message: 'Reached storefront access token limit of 100.' }],
            },
          },
        }),
      () => answer({ errors: [{ message: 'denied', extensions: { code: 'ACCESS_DENIED' } }] }),
      () => new Response('', { status: 401 }),
      () => new Response('', { status: 503 }),
      () => {
        throw new Error('network');
      },
    ];
    for (const response of responses) {
      const fetchImpl = vi.fn<typeof fetch>(async () => response());
      expect(
        await createStorefrontAccessToken(scope, { credentials: credentials(), fetchImpl, clock: () => now }),
      ).toBe(null);
    }
    const fetchImpl = vi.fn<typeof fetch>();
    expect(
      await createStorefrontAccessToken(scope, { credentials: credentials(20000), fetchImpl, clock: () => now }),
    ).toBe(null);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
