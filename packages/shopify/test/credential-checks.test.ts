import { expect, test, vi } from 'vitest';
import {
  type AdminCredentialSource,
  createCustomerArtworkRecipientReader,
  createPartnerGraphqlTransport,
  createPublicationAdminAdapter,
  createPublicationAdminHttpTransport,
  createShopifyAdminGraphqlReadTransport,
  createShopifyOfflineRefreshTransport,
  listStorefrontAccessTokens,
  readPrimaryMarketContext,
  readShopContext,
  readShopifyOrder,
  readVariantAvailability,
  resolveVariantContext,
} from '../src/index.js';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const scope = { shopId: 'shop-uuid', installationGeneration: '1' };
const productId = 'gid://shopify/Product/1';
const variantIds = ['gid://shopify/ProductVariant/1'];
const orderId = 'gid://shopify/Order/1';
const usable = {
  kind: 'usable' as const,
  shopDomain: 'test-shop.myshopify.com',
  accessToken: 'synthetic-token',
  accessExpiresAt: new Date(NOW + 60_000),
  authorizationBinding: 'binding',
};
type Seam = { credentials: AdminCredentialSource; fetchImpl: typeof fetch; clock: () => Date };

/** One call per reader that checks an acquired credential before it sends. */
const readers = {
  market: ({ credentials, fetchImpl, clock }: Seam) =>
    readPrimaryMarketContext({ ...scope, shopifyShopId: '1' }, { credentials, fetchImpl, now: clock }),
  publication: ({ credentials, fetchImpl, clock }: Seam) =>
    createPublicationAdminAdapter({
      transport: createPublicationAdminHttpTransport({ credentials, fetchImpl, now: clock }),
    }).read({ ...scope, shopifyShopId: 'gid://shopify/Shop/1', appId: '1', field: 'registration', productId } as never),
  variants: (seam: Seam) => readVariantAvailability({ ...scope, productId, variantIds }, seam),
  order: (seam: Seam) => readShopifyOrder({ ...scope, orderId }, { ...seam, currency: { exponent: () => 2 } }),
  shop: ({ credentials, fetchImpl, clock }: Seam) =>
    readShopContext({ ...scope, shopifyShopId: '1' }, { credentials, fetchImpl, now: clock }),
  pricing: ({ credentials, fetchImpl, clock }: Seam) =>
    resolveVariantContext(
      { ...scope, productId, variantIds, context: { country: 'NL' } } as never,
      {
        transport: createShopifyAdminGraphqlReadTransport({ credentials, fetchImpl, now: clock }),
      } as never,
    ),
  storefront: (seam: Seam) => listStorefrontAccessTokens(scope, seam),
  recipient: ({ credentials, fetchImpl, clock }: Seam) =>
    createCustomerArtworkRecipientReader({ credentials: credentials as never, fetchImpl, clock }).read({
      ...scope,
      orderId,
    }),
};

async function outcome(read: (seam: Seam) => Promise<unknown>, credential: object, at = NOW): Promise<string> {
  const fetchImpl = vi.fn(async () => {
    throw new Error('synthetic network stop');
  });
  let refusal: unknown;
  try {
    refusal = await read({
      credentials: { acquire: async () => ({ ...usable, ...credential }) as never },
      fetchImpl: fetchImpl as never,
      clock: () => new Date(at),
    });
  } catch (error) {
    refusal = (error as { kind?: string }).kind ?? 'threw';
  }
  return fetchImpl.mock.calls.length ? 'sent' : String(refusal);
}

type Outcomes = Partial<Record<keyof typeof readers, string>>;
/** What each reader answers when it refuses a credential. */
const REFUSED: Required<Outcomes> = {
  market: 'credential_unavailable',
  publication: 'credential_inactive',
  variants: 'credential_unavailable',
  order: 'credential_unavailable',
  shop: 'credential_unavailable',
  pricing: 'credential_inactive',
  storefront: 'null',
  recipient: 'null',
};
const SENT = Object.fromEntries(Object.keys(REFUSED).map((name) => [name, 'sent'])) as Required<Outcomes>;
const label = (length: number) => `${'a'.repeat(length)}.myshopify.com`;

/** The recipient reader's source already asked for the margin; it checks the shop and plain expiry only. */
const recipient = 'sent';
test.each<[string, object, Outcomes, number?]>([
  ['a usable credential', {}, SENT],
  ['just more than the margin left', { accessExpiresAt: new Date(NOW + 30_001) }, SENT],
  [
    'exactly the margin left',
    { accessExpiresAt: new Date(NOW + 30_000) },
    { ...REFUSED, pricing: 'reauth_required', recipient },
  ],
  ['already expired', { accessExpiresAt: new Date(NOW - 1) }, { ...REFUSED, pricing: 'reauth_required' }],
  ['an invalid expiry date', { accessExpiresAt: new Date(Number.NaN) }, { ...REFUSED, storefront: 'sent', recipient }],
  ['the longest shop label', { shopDomain: label(63) }, SENT],
  ['a shop label that is too long', { shopDomain: label(64) }, REFUSED],
  ['a label ending in a hyphen', { shopDomain: 'shop-.myshopify.com' }, SENT],
  ['an upper-case shop', { shopDomain: 'Shop.myshopify.com' }, REFUSED],
  ['a foreign host', { shopDomain: 'test-shop.myshopify.com.evil.test' }, REFUSED],
  ['a shop with a trailing line break', { shopDomain: 'test-shop.myshopify.com\n' }, REFUSED],
  ['the longest token', { accessToken: 'x'.repeat(8192) }, SENT],
  ['a token that is too long', { accessToken: 'x'.repeat(8193) }, { ...REFUSED, recipient }],
  ['an empty token', { accessToken: '' }, { ...REFUSED, recipient }],
  ['a token with a space', { accessToken: 'a b' }, { ...SENT, order: 'credential_unavailable', storefront: 'null' }],
  ['a token with a line break', { accessToken: 'a\nb' }, { ...REFUSED, recipient }],
  ['a token with DEL', { accessToken: 'a\u007fb' }, { ...REFUSED, recipient }],
  ['a token with a C1 control', { accessToken: 'a\u0085b' }, SENT],
  ['a credential that is not usable', { kind: 'inactive' }, REFUSED],
  [
    'an unreadable clock',
    {},
    {
      ...REFUSED,
      market: 'invalid_request',
      publication: 'sent',
      pricing: 'reauth_required',
      storefront: 'sent',
      recipient,
    },
    Number.NaN,
  ],
])('%s', async (_name, credential, expected, at) => {
  const actual: Outcomes = {};
  for (const [name, read] of Object.entries(readers))
    actual[name as keyof Outcomes] = await outcome(read, credential, at);
  expect(actual).toEqual(expected);
});

test.each([
  ['a b', true],
  ['x'.repeat(8192), true],
  ['x'.repeat(8193), false],
  ['', false],
  ['a\nb', false],
  ['a\u007fb', false],
  ['a\u0085b', true],
])('configured and refresh tokens: case %#', (token, accepted) => {
  const partner = () => createPartnerGraphqlTransport({ organizationId: '1', accessToken: token });
  const refresh = () => createShopifyOfflineRefreshTransport({ clientId: 'client', clientSecret: token });
  for (const create of [partner, refresh])
    if (accepted) expect(create).not.toThrow();
    else expect(create).toThrow();
});
