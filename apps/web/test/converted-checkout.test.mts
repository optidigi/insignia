import assert from 'node:assert/strict';
import { createHmac, createPrivateKey, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type AcceptedQuoteResult,
  acceptQuote,
  buildPublicConfig,
  publicKeyFingerprint,
  publicKeyFromSeed,
} from '@insignia/application';
import { verifyLineSetV3 } from '@insignia/cart-authorization';
import type { PublishedConfig } from '@insignia/domain';
import { createShopifyAdminGraphqlReadTransport, resolveStoreConversions } from '@insignia/shopify';
import { fixture as functionInput, invoke, TARGETS } from '../../../scripts/functions/runtime.mts';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import recorded from '../../../test-fixtures/shopify-price-audit-trails.json' with { type: 'json' };
import { createProductionBuyerServices } from '../src/server/buyer/production.ts';
import { createQuoteAuthorityPorts } from '../src/server/quote-composition.ts';
import { fixtureTransaction } from './admin/support/fixtures.mts';
import { coreFixture, effectiveRevision, record, required, text } from './http-fixtures.mts';

const HASH = 'a'.repeat(64);
const secret = 'synthetic-converted-checkout';
const seed = Buffer.alloc(32, 9);
const signingKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
  format: 'der',
  type: 'pkcs8',
});
const publicKey = publicKeyFromSeed(seed);
/** Two placements of one garment, entered by the merchant in euros. */
const SURCHARGES = { front: '5.00', back: '3.50' };

/**
 * One EUR store with recorded Shopify prices: the Designer's configuration, the signed quote and both real Functions,
 * each reading what the previous one produced. Only Shopify's answers, storage and the signer are synthetic.
 */
async function buy(country: string, currency: string, own: string, others: string[] = []) {
  const answers = (name: string) => {
    const { price, auditTrail } = required(recorded.find((entry) => entry.name === name));
    return { contextualPricing: { price, auditTrail } };
  };
  const now = new Date();
  const scope = { shopId: 'shop', installationGeneration: '1' };
  const authority = {
    ...scope,
    authorizationGeneration: '11111111-1111-4111-8111-111111111111',
    authorizationEpoch: 1,
  };
  const provider = { ...scope, shopifyShopId: '9', shopDomain: 'buyer.myshopify.com' };
  const key = {
    ...authority,
    id: 7,
    keyId: 7,
    state: 'active' as const,
    publicKey,
    publicKeyFingerprint: publicKeyFingerprint(publicKey),
    firstDay: 20000,
    lastDay: 30000,
    privateEnvelope: null,
    wrappingKeyId: null,
  };
  const placements = Object.keys(SURCHARGES);
  const config: PublishedConfig = {
    ...effectiveRevision().config,
    shopId: 'shop',
    productId: '111',
    shopCurrency: 'EUR',
    methods: [{ id: 'print' }],
    placements: placements.map((id) => ({
      id,
      allowedMethodIds: ['print'],
      allowedStepIds: ['small'],
      logoLaterAllowed: true,
    })),
    pricingRules: Object.entries(SURCHARGES).map(([placementId, shopDecimal]) => ({
      id: placementId,
      scope: { kind: 'step', placementId, methodId: 'print', stepId: 'small' },
      role: 'unit',
      rate: { kind: 'fixed', amount: { shopDecimal, presentmentOverrides: [] } },
    })),
  };
  const core = coreFixture({
    tenants: {
      getShopByDomain: async () => ({ ...provider, currentGeneration: '1' }),
      getCurrentAdminInstallation: async () => ({ active: true, generation: '1', externalInstallationId: null }),
      getActiveAuthorizationScope: async () => ({ ...provider, ...authority }),
      getActiveProviderScope: async () => provider,
    },
    configs: {
      getRevisionGeometry: async () => ({
        version: 'm5-geometry-v1',
        contentHash: HASH,
        mode: 'optional',
        value: {
          version: 'm5-geometry-v1',
          views: [
            {
              id: 'front',
              image: { revisionId: 'product_111', width: 100, height: 100 },
              variantImages: [],
              placements: placements.map((id) => ({
                id,
                rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 },
              })),
            },
          ],
          steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5 }],
        },
      }),
      getRevisionPresentation: async () => ({
        version: 'm5-presentation-v1',
        labels: {
          methods: { print: 'Print' },
          placements: { front: 'Front', back: 'Back' },
          steps: { small: 'Small' },
          options: {},
          values: {},
        },
      }),
    },
    signingKeys: { list: async () => [key] },
    preferences: {
      readWording: async () => ({ wordingVersion: '0', overlays: { en: { locale: 'en', messages: {} } } }),
    },
    transactions: { run: async (work) => work(fixtureTransaction) },
    acceptedQuotes: {
      getEffective: async () => ({ config, configId: 'config', operationId: 'publication' }),
      findCompleted: async () => null,
      accept: async (_target, commit): Promise<AcceptedQuoteResult> => commit(),
    },
  });
  const reads: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { query, variables } = record(JSON.parse(text(required(init).body)));
    const name = required(/query (\w+)/.exec(text(query))?.[1]);
    reads.push(name);
    if (name === 'InsigniaVariantContext') {
      assert.equal(record(variables).country, country);
      return Response.json({
        data: {
          nodes: [
            {
              __typename: 'ProductVariant',
              id: 'gid://shopify/ProductVariant/222',
              product: { id: 'gid://shopify/Product/111' },
              ...answers(own),
            },
          ],
        },
      });
    }
    if (name === 'InsigniaStoreConversions') {
      assert.equal(record(variables).country, country);
      return Response.json({
        data: { products: { nodes: others.map((other) => ({ variants: { nodes: [answers(other)] } })) } },
      });
    }
    if (text(query).includes('ianaTimezone'))
      return Response.json({
        data: { shop: { id: 'gid://shopify/Shop/9', currencyCode: 'EUR', ianaTimezone: 'Europe/Amsterdam' } },
      });
    return Response.json({
      data: {
        product: {
          id: 'gid://shopify/Product/111',
          title: 'Shirt',
          status: 'ACTIVE',
          featuredMedia: { preview: { image: { url: 'https://cdn.shopify.com/synthetic/shirt.png', altText: null } } },
          variants: {
            nodes: [
              {
                id: 'gid://shopify/ProductVariant/222',
                title: 'M',
                selectedOptions: [{ name: 'Size', value: 'M' }],
                image: null,
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    });
  };
  const credentials = {
    acquire: async () => ({
      kind: 'usable' as const,
      shopDomain: provider.shopDomain,
      accessToken: 'synthetic-offline-token',
      accessExpiresAt: new Date(+now + 3_600_000),
    }),
  };
  const signer = {
    signWholeQuote: async (input: { keyId: number; message: Uint8Array }) => ({
      keyId: input.keyId,
      publicKeyFingerprint: key.publicKeyFingerprint,
      firstValidDay: key.firstDay,
      lastValidDay: key.lastDay,
      signature: sign(null, input.message, signingKey),
    }),
  };

  // 1. What the shopper's page gets.
  const query = {
    country,
    marketId: '42',
    path_prefix: '/apps/insignia',
    productId: '111',
    shop: provider.shopDomain,
    timestamp: String(Math.floor(+now / 1000)),
  };
  const signature = createHmac('sha256', secret)
    .update(
      Object.entries(query)
        .map(([name, value]) => `${name}=${value}`)
        .join(''),
    )
    .digest('hex');
  const shown = await createProductionBuyerServices({
    core,
    env: {
      SHOPIFY_CLIENT_ID: 'synthetic-app-key',
      SHOPIFY_CLIENT_SECRET: secret,
      APP_URL: 'https://app.invalid',
      ARTWORK_PROXY_PATH_PREFIX: '/apps/insignia',
      INSIGNIA_SHOPIFY_APP_ID: '7',
      INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
    },
    signer: {
      sign: () => assert.fail('nothing is signed yet'),
      provision: () => assert.fail('nothing is provisioned'),
      authorizationSigner: () => signer,
    },
    entitlementPolicy: { policyVersion: 'synthetic', maxAgeMs: 300_000, plans: [] },
    credentials,
    readSubscription: () => assert.fail('configuration reads no subscription'),
    artifactPorts: { expectedBuild: { read: async () => null }, trustedEvidence: { read: async () => null } },
    expectedFunctions: { appKey: 'synthetic-app-key' },
    readVariantAvailability: async (target) => ({
      ...scope,
      productId: target.productId,
      observedAt: now.toISOString(),
      freshUntil: new Date(+now + 300_000).toISOString(),
      variants: [{ id: 'gid://shopify/ProductVariant/222', available: true }],
    }),
    clock: () => now,
    fetchImpl,
    maxObservationAgeMs: 30_000,
    signsBasePrices: false,
  }).config(new Request(`https://app.invalid/v1/config?${new URLSearchParams({ ...query, signature })}`));
  const configReads = reads.splice(0);

  // 2. The quote it reviews and signs.
  const catalogTransport = createShopifyAdminGraphqlReadTransport({ credentials, fetchImpl, now: () => now });
  const ports = createQuoteAuthorityPorts({
    core,
    appId: 'gid://shopify/App/1',
    clock: () => now,
    entitlementPolicy: { policyVersion: 'synthetic', maxAgeMs: 300_000, plans: [] },
    readSubscription: () => assert.fail('the entitlement is synthetic'),
    credentials,
    fetchImpl,
    catalogTransport,
    storeConversions: (target) => resolveStoreConversions(target, { transport: catalogTransport }),
    artwork: {
      replayBinding: () => HASH,
      readUsability: async (input) =>
        input.choices.map((choice) => ({
          ...choice,
          shopId: input.shopId,
          installationGeneration: input.installationGeneration,
          status: 'usable',
          lastFullyUsableLocalDay: 30000,
          observedAt: now.toISOString(),
        })),
    },
    signing: { keyId: 7, signer },
    signsBasePrices: true,
    readiness: { assertReady: async () => {} },
  });
  const { quote, authorization } = await acceptQuote(
    {
      ...scope,
      idempotencyKey: 'purchase',
      country,
      marketId: 'gid://shopify/Market/42',
      groups: [
        {
          group: {
            version: 'm2-customization-group-v1',
            shopId: 'shop',
            productId: '111',
            configRevisionId: config.revisionId,
            revisionContentHash: config.revisionContentHash,
            design: {
              placements: placements.map((placementId) => ({
                placementId,
                methodId: 'print',
                stepId: 'small',
                artwork: { kind: 'deferred', intentId: `logo-${placementId}` },
              })),
              options: [],
            },
            variants: [{ variantId: '222', quantity: 3 }],
          },
          sellingPlanId: null,
        },
      ],
      capacity: { ordinaryLineCount: 0, inputBytes: 1000 },
    },
    {
      ...ports,
      entitlement: {
        getFresh: async () => ({
          active: true,
          freshness: 'fresh',
          recognizedPolicyId: 'synthetic',
          policyVersion: 'synthetic',
          trial: false,
          qualifyingUsageDisposition: 'NOT_METERED',
        }),
      },
    },
  );
  const carriers = authorization.members.map((member) => member.carrier);
  const { header, records } = verifyLineSetV3(carriers, publicKey);
  assert.deepEqual([header.currency, header.country], [currency, country]);

  // 3. The Function that sets the price and the one that guards checkout, as Shopify runs them.
  const checkout = async (runner: string, garment: string, paid: string, buyerCountry = country) => {
    const scratch = await mkdtemp(join(tmpdir(), 'insignia-converted-'));
    try {
      return TARGETS.map((target) => {
        const input = functionInput(target);
        const line = required(input.cart.lines[0]);
        const generation = authority.authorizationGeneration.replaceAll('-', '');
        input.shop.publicConfig.value = buildPublicConfig({ scope: authority, keys: [key] }).value;
        input.shop.localTime.date = quote.acceptedDate;
        input.localization.country.isoCode = buyerCountry;
        input.localization.market.id = 'gid://shopify/Market/42';
        input.cart.lines = [
          {
            ...line,
            quantity: 3,
            line: { value: required(carriers[0]) },
            cost: {
              amountPerQuantity: { currencyCode: currency, ...(target === 'transform' && { amount: garment }) },
              subtotalAmount: { currencyCode: currency, ...(target === 'validation' && { amount: paid }) },
            },
            merchandise: {
              ...line.merchandise,
              id: 'gid://shopify/ProductVariant/222',
              product: {
                id: 'gid://shopify/Product/111',
                policy: { value: `${generation}:1:required` },
                registration: { value: `${generation}:1:ready` },
              },
            },
          },
        ];
        return invoke(target, input, runner, scratch).output.operations;
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  return { shown, quote, records, configReads, quoteReads: reads, checkout };
}

for (const { name, sale, base, garment, otherGarment, surcharges, fx, unitPrice, subtotal, tampered, storeRead } of [
  {
    name: 'EUR store, shopper in pounds',
    sale: ['GB', 'GBP', 'gbp'] as const,
    base: '10548',
    garment: '105.48', // As Shopify writes it on the cart line.
    otherGarment: '105.49',
    surcharges: { front: '427', back: '299' }, // 4.2722… and 2.9905…
    fx: { rateDecimal: '0.837687', feeDecimal: '1.02', source: 'PRODUCT' },
    unitPrice: '112.74',
    subtotal: '338.22',
    tampered: '338.21',
    storeRead: 0,
  },
  {
    name: 'EUR store, shopper in yen',
    sale: ['JP', 'JPY', 'jpy'] as const,
    base: '21796',
    garment: '21796.0',
    otherGarment: '21797.0',
    surcharges: { front: '883', back: '618' }, // 882.7794 and 617.94558
    fx: { rateDecimal: '173.094', feeDecimal: '1.02', source: 'PRODUCT' },
    unitPrice: '23297',
    subtotal: '69891',
    tampered: '69890',
    storeRead: 0,
  },
  {
    name: 'EUR store, shopper in yen, product with a fixed yen price',
    sale: ['JP', 'JPY', 'fixed price in jpy', ['fixed price in jpy', 'zero price jpy', 'jpy']] as const,
    base: '7777',
    garment: '7777.0',
    otherGarment: '7778.0',
    surcharges: { front: '883', back: '618' },
    fx: { rateDecimal: '173.094', feeDecimal: '1.02', source: 'STORE' },
    unitPrice: '9278',
    subtotal: '27834',
    tampered: '27833',
    storeRead: 1,
  },
])
  test(`${name}: page, quote, signature and both Functions agree`, async () => {
    const [country, currency, own, others] = sale;
    const { shown, quote, records, configReads, quoteReads, checkout } = await buy(country, currency, own, [
      ...(others ?? []),
    ]);
    assert.equal(shown.shopCurrency, currency);
    assert.equal(required(shown.variants[0]).baseUnitMinor, base);
    assert.deepEqual(
      Object.fromEntries(required(shown.decorationPrices).map((price) => [price.placementId, price.minor])),
      surcharges,
    );
    assert.partialDeepStrictEqual(quote, {
      shopCurrency: 'EUR',
      presentmentCurrency: currency,
      economics: { fx: { fromCurrency: 'EUR', toCurrency: currency, ...fx } },
    });
    // The amounts on the page, added up, are the signed price: nothing is rounded a second time.
    const total = Object.values(surcharges).reduce((sum, minor) => sum + BigInt(minor), BigInt(base));
    assert.deepEqual(records, [{ index: 0, variantId: '222', unitMinor: total.toString(), baseMinor: base }]);
    for (const reads of [configReads, quoteReads]) {
      assert.equal(reads.filter((read) => read === 'InsigniaVariantContext').length, 1);
      assert.equal(reads.filter((read) => read === 'InsigniaStoreConversions').length, storeRead);
    }

    // CI's functions suite builds both Functions and sets the runner; elsewhere the signed line is the last step.
    const runner = process.env.INSIGNIA_FUNCTION_RUNNER;
    if (!runner) return;
    const [transformed, validated] = await checkout(runner, garment, subtotal);
    const [operation, ...more] = required(transformed);
    assert.equal(more.length, 0);
    const [item] = record(record(operation).lineExpand).expandedCartItems as unknown[];
    assert.deepEqual(record(record(record(item).price).adjustment).fixedPricePerUnit, { amount: unitPrice });
    assert.deepEqual(validated, [], 'checkout stays open at the signed price');
    const [, refused] = await checkout(runner, garment, tampered);
    assert.equal(required(refused).length, 1, 'any other price closes checkout');
    // In another country with the same currency the signed price holds only while the garment costs the same there.
    assert.deepEqual(await checkout(runner, garment, subtotal, 'CH'), [transformed, []]);
    const [unpriced, closed] = await checkout(runner, otherGarment, tampered, 'CH');
    assert.deepEqual(unpriced, [], 'another garment price gets no signed price');
    assert.equal(required(closed).length, 1);
  });
