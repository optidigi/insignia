import { describe, expect, it, vi } from 'vitest';
import {
  createStorefrontAccessToken,
  deleteStorefrontAccessToken,
  listStorefrontAccessTokens,
  probeStorefrontProducts,
  readMarketVariantAvailability,
} from '../src/storefront/market-availability.js';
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
function reader(response: (call: number) => Response | Promise<Response>) {
  let calls = 0;
  const fetchImpl = vi.fn<typeof fetch>(async () => response(calls++));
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
      outsideMarket: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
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

  it('gives no answer, so the caller keeps the Admin check, on a locked Online Store or throttling', async () => {
    const locked = { errors: [{ message: 'Online Store channel is locked.', extensions: { code: 'BAD_REQUEST' } }] };
    for (const [response, reason] of [
      [() => answer(locked, 400), 'channel_locked'],
      [() => answer(locked), 'channel_locked'],
      // Other shapes of the same answer: a string `errors`, a singular `error`, any letter case.
      [() => answer({ errors: 'Online Store channel is locked.' }, 401), 'channel_locked'],
      [() => answer({ error: 'Online store channel is LOCKED' }, 403), 'channel_locked'],
      // Storefront throttling is HTTP 200 with a THROTTLED error; 430 is Shopify's security rejection.
      [() => answer({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }), 'throttled'],
      [() => new Response('', { status: 429 }), 'throttled'],
      [() => new Response('<html>', { status: 430 }), 'throttled'],
    ] as const) {
      expect(await reader(response).read()).toEqual({ kind: 'unanswered', reason });
    }
  });

  it("denies a variant hidden in the buyer's country that the token sees without a country", async () => {
    const { fetchImpl, read } = reader((call) =>
      call === 0
        ? answer({ data: { nodes: [node(target.variantIds[0], true), null] } })
        : answer({ data: { nodes: [node(target.variantIds[1], true)] } }),
    );
    expect(await read()).toMatchObject({
      kind: 'observed',
      outsideMarket: true,
      snapshot: {
        variants: [
          { id: target.variantIds[0], available: true },
          { id: target.variantIds[1], available: false },
        ],
      },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const second = graphqlRequest(String(required(required(fetchImpl.mock.calls[1])[1]).body));
    expect(second.query).not.toContain('@inContext');
    // Only the hidden variant is read again.
    expect(second.variables).toEqual({ ids: [target.variantIds[1]] });
  });

  it('preserves a refusal outside the Market and omits the variant whose availability is unknown', async () => {
    const { fetchImpl, read } = reader((call) =>
      answer({ data: { nodes: call === 0 ? [null, null] : [node(target.variantIds[0], true), null] } }),
    );
    expect(await read()).toMatchObject({
      kind: 'observed',
      outsideMarket: true,
      snapshot: { variants: [{ id: target.variantIds[0], available: false }] },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('omits unknown variants once the country read has denied the selection', async () => {
    const { fetchImpl, read } = reader(() => answer({ data: { nodes: [node(target.variantIds[0], false), null] } }));
    expect(await read()).toMatchObject({
      kind: 'observed',
      outsideMarket: false,
      snapshot: { variants: [{ id: target.variantIds[0], available: false }] },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gives no answer when availability is unknown and there is no definite refusal', async () => {
    const { fetchImpl, read } = reader((call) =>
      answer({ data: { nodes: call === 0 ? [node(target.variantIds[0], true), null] : [null] } }),
    );
    expect(await read()).toEqual({ kind: 'unanswered', reason: 'not_visible' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reports a rejected token so the caller can replace it', async () => {
    for (const response of [
      () => new Response('', { status: 401 }),
      // A 403 that is not the locked store: the token is refused, so the caller replaces it, then falls back.
      () => new Response('', { status: 403 }),
      () => answer({ errors: 'Forbidden' }, 403),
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

  it("stops when the caller's budget signal aborts", async () => {
    const budget = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const pending = readMarketVariantAvailability(target, {
      storefront,
      fetchImpl,
      clock: () => now,
      signal: budget.signal,
    });
    budget.abort();
    await expect(pending).rejects.toThrow('provider_unavailable');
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
            id: 'gid://shopify/StorefrontAccessToken/9',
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
    expect(await createStorefrontAccessToken(scope, { credentials: source, fetchImpl, clock: () => now })).toEqual({
      id: 'gid://shopify/StorefrontAccessToken/9',
      accessToken: 'new-storefront-token',
    });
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

describe('Storefront product visibility probe', () => {
  const probe = (response: () => Response) =>
    probeStorefrontProducts(storefront, { fetchImpl: vi.fn<typeof fetch>(async () => response()) });

  it('reports whether the token sees any product, and nothing on failure', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      answer({ data: { products: { nodes: [{ id: 'gid://shopify/Product/1' }] } } }),
    );
    expect(await probeStorefrontProducts(storefront, { fetchImpl })).toBe(true);
    const request = graphqlRequest(String(required(required(fetchImpl.mock.calls[0])[1]).body));
    expect(request.query).toContain('products(first: 1)');
    expect(request.query).not.toContain('@inContext');
    expect(
      new Headers(required(required(fetchImpl.mock.calls[0])[1]).headers).get('X-Shopify-Storefront-Access-Token'),
    ).toBe(storefront.accessToken);
    expect(await probe(() => answer({ data: { products: { nodes: [] } } }))).toBe(false);
    for (const failure of [
      () => new Response('', { status: 503 }),
      () => answer({ errors: [{ message: 'x', extensions: { code: 'THROTTLED' } }] }),
      () => answer({ data: { products: null } }),
      () => {
        throw new Error('network');
      },
    ])
      expect(await probe(failure)).toBe(null);
  });
});

describe("the app's Storefront tokens", () => {
  const credentials = {
    acquire: async () => ({
      kind: 'usable' as const,
      shopDomain: 'owned.myshopify.com',
      accessToken: 'synthetic-admin-token',
      accessExpiresAt: new Date(+now + 60000),
    }),
  };
  const scope = { shopId: 'tenant', installationGeneration: '1' };
  const token = (id: number, title: string, handles: string[]) => ({
    id: `gid://shopify/StorefrontAccessToken/${id}`,
    title,
    accessToken: `token-${id}`,
    createdAt: `2026-12-1${id}T00:00:00Z`,
    accessScopes: handles.map((handle) => ({ handle })),
  });

  it("lists only Insignia's Market availability tokens, with whether each carries the product scope", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      answer({
        data: {
          shop: {
            storefrontAccessTokens: {
              nodes: [
                token(1, 'Insignia Market availability', ['unauthenticated_read_product_listings']),
                token(2, 'Merchant headless storefront', ['unauthenticated_read_product_listings']),
                token(3, 'Insignia Market availability', []),
              ],
            },
          },
        },
      }),
    );
    expect(await listStorefrontAccessTokens(scope, { credentials, fetchImpl, clock: () => now })).toEqual([
      {
        id: 'gid://shopify/StorefrontAccessToken/1',
        accessToken: 'token-1',
        createdAt: '2026-12-11T00:00:00Z',
        productScope: true,
      },
      {
        id: 'gid://shopify/StorefrontAccessToken/3',
        accessToken: 'token-3',
        createdAt: '2026-12-13T00:00:00Z',
        productScope: false,
      },
    ]);
    const request = graphqlRequest(String(required(required(fetchImpl.mock.calls[0])[1]).body));
    expect(request.query).toContain('storefrontAccessTokens(first: 100)');
    for (const failure of [
      () => new Response('', { status: 503 }),
      () => answer({ errors: [{ message: 'denied', extensions: { code: 'ACCESS_DENIED' } }] }),
      () => answer({ data: { shop: { storefrontAccessTokens: { nodes: [{ id: 'x' }] } } } }),
    ])
      expect(
        await listStorefrontAccessTokens(scope, { credentials, fetchImpl: async () => failure(), clock: () => now }),
      ).toBe(null);
  });

  it('deletes a token by id; one that no longer exists counts as deleted', async () => {
    const id = 'gid://shopify/StorefrontAccessToken/7';
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      answer({ data: { storefrontAccessTokenDelete: { deletedStorefrontAccessTokenId: id, userErrors: [] } } }),
    );
    expect(await deleteStorefrontAccessToken(scope, id, { credentials, fetchImpl, clock: () => now })).toBe(true);
    const request = graphqlRequest(String(required(required(fetchImpl.mock.calls[0])[1]).body));
    expect(request.query).toContain('storefrontAccessTokenDelete');
    expect(request.variables).toEqual({ input: { id } });
    const gone = async () =>
      answer({
        data: {
          storefrontAccessTokenDelete: {
            deletedStorefrontAccessTokenId: null,
            userErrors: [{ field: ['input', 'id'], message: 'Storefront access token does not exist' }],
          },
        },
      });
    expect(await deleteStorefrontAccessToken(scope, id, { credentials, fetchImpl: gone, clock: () => now })).toBe(true);
    const failed = async () => new Response('', { status: 503 });
    expect(await deleteStorefrontAccessToken(scope, id, { credentials, fetchImpl: failed, clock: () => now })).toBe(
      false,
    );
    const never = vi.fn<typeof fetch>();
    expect(
      await deleteStorefrontAccessToken(scope, 'gid://shopify/Product/1', {
        credentials,
        fetchImpl: never,
        clock: () => now,
      }),
    ).toBe(false);
    expect(never).not.toHaveBeenCalled();
  });
});
