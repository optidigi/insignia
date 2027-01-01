import { describe, expect, it } from 'vitest';
import { createActiveSubscriptionClient, createPartnerGraphqlTransport } from '../src/active-subscription.js';
import { ShopifyAdminUnavailableError } from '../src/admin-deadline.js';
import { CatalogReadError, createCatalogReader, createCatalogTransport } from '../src/catalog.js';
import { type AdminCredentialSource, resolveVariantContext } from '../src/contextual-pricing.js';
import { readShopContext } from '../src/shop-context.js';
import { readVariantAvailability } from '../src/storefront/variant-availability.js';

/** A buyer request retries (409 BUSY) only transient Shopify failures: a revoked token, missing scope or retired
 * API version would otherwise make every buyer retry for ever. */
const now = () => new Date('2026-10-15T12:00:00Z');
const credentials = {
  acquire: async () => ({
    kind: 'usable' as const,
    shopDomain: 'synthetic.myshopify.com',
    accessToken: 'synthetic-token',
    accessExpiresAt: new Date('2026-10-15T12:10:00Z'),
  }),
};
const version = { 'x-shopify-api-version': '2026-10' };
const status = (code: number) => async () => new Response('{}', { status: code, headers: version });
const graphqlError = (code: string) => async () =>
  Response.json({ errors: [{ message: 'synthetic', extensions: { code } }] }, { headers: version });
const network = async (): Promise<Response> => {
  throw new TypeError('fetch failed');
};
const aborted = async (): Promise<Response> => {
  throw new DOMException('The operation was aborted.', 'AbortError');
};
const transient = { 429: status(429), 500: status(500), 503: status(503), network, aborted };
const permanent = { 401: status(401), 403: status(403), 404: status(404) };

const readers = {
  'shop context': (fetchImpl: typeof fetch, source: AdminCredentialSource = credentials) =>
    readShopContext(
      { shopId: 'tenant-1', installationGeneration: '7', shopifyShopId: '105501393179' },
      { credentials: source, fetchImpl, now },
    ),
  'variant availability': (fetchImpl: typeof fetch, source: AdminCredentialSource = credentials) =>
    readVariantAvailability(
      {
        shopId: 'tenant-1',
        installationGeneration: '7',
        productId: 'gid://shopify/Product/111',
        variantIds: ['gid://shopify/ProductVariant/222'],
      },
      { credentials: source, fetchImpl, clock: now },
    ),
};
const failure = (read: Promise<unknown>) =>
  read.then(
    () => {
      throw new Error('expected a provider failure');
    },
    (error: unknown) => error as { name: string; transient?: unknown },
  );

describe.each(Object.entries(readers))('%s read', (_name, read) => {
  it.each([permanent[401], permanent[403]])('a refusal has its own kind', async (fetchImpl) => {
    expect(await failure(read(fetchImpl))).toMatchObject({ kind: 'access_denied' });
  });
  it.each(Object.entries(transient))('%s is transient', async (_case, fetchImpl) => {
    expect((await failure(read(fetchImpl))).transient).toBe(true);
  });
  it('a THROTTLED GraphQL error is transient', async () => {
    expect((await failure(read(graphqlError('THROTTLED')))).transient).toBe(true);
  });
  it.each(Object.entries(permanent))('%s is not transient', async (_case, fetchImpl) => {
    expect((await failure(read(fetchImpl))).transient).toBe(false);
  });
  it('a credential that is being refreshed is transient, any other credential failure is not', async () => {
    const thrown = async (error: Error) =>
      (
        await failure(
          read(network, {
            acquire: async () => {
              throw error;
            },
          }),
        )
      ).transient;
    expect(await thrown(new ShopifyAdminUnavailableError('synthetic'))).toBe(true);
    expect(await thrown(new Error('synthetic'))).toBe(false);
  });
  // Shopify reports its own failure as HTTP 200 with INTERNAL_SERVER_ERROR; a retry seconds later succeeds.
  it('an INTERNAL_SERVER_ERROR GraphQL error is transient', async () => {
    expect((await failure(read(graphqlError('INTERNAL_SERVER_ERROR')))).transient).toBe(true);
  });
  it('INTERNAL_SERVER_ERROR after another error is transient', async () => {
    const response = async () =>
      Response.json(
        {
          errors: [
            { message: 'synthetic' },
            { message: 'Internal error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
          ],
        },
        { headers: version },
      );
    expect((await failure(read(response))).transient).toBe(true);
  });
  it('ACCESS_DENIED (missing scope) is not transient', async () => {
    expect((await failure(read(graphqlError('ACCESS_DENIED')))).transient).toBe(false);
  });
});

describe('catalog availability read', () => {
  const read = (fetchImpl: typeof fetch) =>
    createCatalogReader(
      createCatalogTransport({ shop: 'synthetic.myshopify.com', accessToken: 'synthetic-token', fetchImpl }),
    ).availabilityProduct('gid://shopify/Product/111');
  it.each([
    ['429', status(429), 'throttled'],
    ['503', status(503), 'http_5xx'],
    ['THROTTLED', graphqlError('THROTTLED'), 'throttled'],
    ['INTERNAL_SERVER_ERROR', graphqlError('INTERNAL_SERVER_ERROR'), 'internal_server_error'],
  ] as const)('%s is transient with its reason', async (_case, fetchImpl, reason) => {
    const error = await failure(read(fetchImpl));
    expect(error).toBeInstanceOf(ShopifyAdminUnavailableError);
    expect({ transient: error.transient, reason: (error as ShopifyAdminUnavailableError).reason }).toEqual({
      transient: true,
      reason,
    });
  });
  it.each([
    ['401', status(401), 'http_error'],
    ['ACCESS_DENIED', graphqlError('ACCESS_DENIED'), 'graphql_error'],
    ['malformed', async () => new Response('not json'), 'invalid_json'],
    ['missing product', async () => Response.json({ data: {} }), 'invalid_shape'],
  ] as const)('%s is a typed, non-transient catalog failure', async (_case, fetchImpl, kind) => {
    const error = await failure(read(fetchImpl));
    expect(error).toBeInstanceOf(CatalogReadError);
    expect({ transient: error.transient, kind: (error as CatalogReadError).kind }).toEqual({ transient: false, kind });
  });
});

describe('contextual pricing read', () => {
  const target = {
    shopId: 'tenant-1',
    installationGeneration: '7',
    productId: 'gid://shopify/Product/202',
    variantIds: ['gid://shopify/ProductVariant/303'],
    context: { country: 'NL' },
  };
  const read = (response: { status: number; body: unknown } | Error) =>
    failure(
      resolveVariantContext(target, {
        transport: {
          execute: async () => {
            if (response instanceof Error) throw response;
            return { ...response, requestId: null };
          },
        },
        now,
      }),
    );
  const errors = (code: string) => ({ status: 200, body: { errors: [{ message: 'x', extensions: { code } }] } });
  it.each([
    ['429', { status: 429, body: null }],
    ['500', { status: 500, body: null }],
    ['THROTTLED', errors('THROTTLED')],
    ['INTERNAL_SERVER_ERROR', errors('INTERNAL_SERVER_ERROR')],
    ['network', new TypeError('fetch failed')],
  ] as const)('%s is transient', async (_case, response) => {
    expect((await read(response)).transient).toBe(true);
  });
  it.each([
    ['401', { status: 401, body: null }],
    ['403', { status: 403, body: null }],
    ['ACCESS_DENIED', errors('ACCESS_DENIED')],
    ['MAX_COST_EXCEEDED', errors('MAX_COST_EXCEEDED')],
  ] as const)('%s is not transient', async (_case, response) => {
    expect((await read(response)).transient).toBe(false);
  });
});

describe('Partner subscription read', () => {
  const read = (fetchImpl: typeof fetch) =>
    failure(
      createActiveSubscriptionClient({
        transport: createPartnerGraphqlTransport({ organizationId: '1', accessToken: 'synthetic-token', fetchImpl }),
        now,
      }).read({ appId: 'gid://shopify/App/1', shopId: 'gid://shopify/Shop/2' }),
    );
  it.each(Object.entries(transient))('%s is transient', async (_case, fetchImpl) => {
    expect((await read(fetchImpl)).transient).toBe(true);
  });
  it.each([
    ['GraphQL 429', graphqlError('429')],
    ['THROTTLED', graphqlError('THROTTLED')],
    ['GraphQL INTERNAL_SERVER_ERROR', graphqlError('INTERNAL_SERVER_ERROR')],
    [
      'THROTTLED after another error',
      async () =>
        Response.json(
          { errors: [{ message: 'synthetic' }, { message: 'Throttled', extensions: { code: 'THROTTLED' } }] },
          { headers: version },
        ),
    ],
  ] as const)('a %s error is transient', async (_case, fetchImpl) => {
    expect((await read(fetchImpl)).transient).toBe(true);
  });
  it.each([
    ['401', status(401)],
    ['403', status(403)],
    ['400', status(400)],
    ['404', status(404)],
    [
      'retired schema field',
      async () =>
        Response.json({ errors: [{ message: "Field 'activeSubscription' doesn't exist on type 'QueryRoot'" }] }),
    ],
    ['unrecognised GraphQL error', graphqlError('SYNTHETIC_UNKNOWN')],
    ['GraphQL 403', graphqlError('403')],
    [
      'app not public',
      async () => Response.json({ errors: [{ message: 'Only public apps can access active subscription' }] }),
    ],
    ['malformed', async () => new Response('not json')],
  ] as const)('%s is not transient', async (_case, fetchImpl) => {
    expect((await read(fetchImpl)).transient).toBe(false);
  });
});
