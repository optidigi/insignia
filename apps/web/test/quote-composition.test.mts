import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { test } from 'node:test';
import type { AcceptedQuoteResult, EntitlementPolicyConfig, QuoteRequest } from '@insignia/application';
import { acceptQuote, BuyerRejectedError, EntitlementObservationUnavailableError } from '@insignia/application';
import { verifyLineSetV3 } from '@insignia/cart-authorization';
import type { CustomizationGroup, PublishedConfig } from '@insignia/domain';
import { createQuoteAuthorityPorts } from '../src/server/quote-composition.ts';
import { artworkManifest, artworkRow, coreFixture, required } from './http-fixtures.mts';

test('production quote composition rejects unsupported prices and signs complete Lean offers', async () => {
  const now = new Date('2026-11-01T05:30:00.000Z');
  const hash = 'a'.repeat(64);
  const productId = '42';
  const variantId = '700';
  const syntheticSeed = createHash('sha256').update('m4-002-accepted-negative-adjustment-test-v1').digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), syntheticSeed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey(privateKey);
  const config: PublishedConfig = {
    version: 'm2-published-config-v1',
    shopId: 'shop',
    productId,
    revisionId: 'revision',
    revisionContentHash: hash,
    shopCurrency: 'USD',
    methods: [{ id: 'method' }],
    placements: [{ id: 'front', allowedMethodIds: ['method'], allowedStepIds: ['step'], logoLaterAllowed: false }],
    productionOptions: [],
    pricingRules: [
      {
        id: 'negative-placement',
        scope: { kind: 'placement', placementId: 'front' },
        role: 'unit',
        rate: { kind: 'fixed', amount: { shopDecimal: '-0.01', presentmentOverrides: [] } },
      },
      {
        id: 'setup',
        scope: { kind: 'general' },
        role: 'setup',
        rate: { kind: 'fixed', amount: { shopDecimal: '0.03', presentmentOverrides: [] } },
      },
    ],
  };
  const group: CustomizationGroup = {
    version: 'm2-customization-group-v1',
    shopId: 'shop',
    productId,
    configRevisionId: 'revision',
    revisionContentHash: hash,
    design: {
      placements: [
        { placementId: 'front', methodId: 'method', stepId: 'step', artwork: { kind: 'revision', revisionId: 'art' } },
      ],
      options: [],
    },
    variants: [{ variantId, quantity: 2 }],
  };
  let saved: AcceptedQuoteResult | null = null;
  let contextReads = 0;
  let catalogReads = 0;
  let subscriptionReads = 0;
  let artworkReads = 0;
  let signatures = 0;
  // Shopify's contextual price per buyer country.
  let prices: Record<string, { amount: string; currencyCode: string }> = {
    US: { amount: '0.00', currencyCode: 'USD' },
  };
  const core = coreFixture({
    tenants: {
      getActiveAuthorizationScope: async () => ({
        shopId: 'shop',
        installationGeneration: '1',
        shopifyShopId: '7',
        shopDomain: 'synthetic.myshopify.com',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 4,
      }),
      getActiveProviderScope: async () => ({
        shopId: 'shop',
        installationGeneration: '1',
        shopifyShopId: '7',
        shopDomain: 'synthetic.myshopify.com',
      }),
    },
    acceptedQuotes: {
      getEffective: async () => ({ config, configId: 'cfg', operationId: 'op' }),
      findCompleted: async () => saved,
      accept: async (_input, commit) => {
        saved = await commit();
        return saved;
      },
    },
  });
  const entitlementPolicy: EntitlementPolicyConfig = {
    policyVersion: 'synthetic-v1',
    maxAgeMs: 300000,
    plans: [{ planHandle: 'synthetic-plan', billing: 'recurring-only', policyId: 'synthetic', features: [] }],
  };
  const composition: Parameters<typeof createQuoteAuthorityPorts>[0] = {
    core,
    appId: 'gid://shopify/App/1',
    clock: () => now,
    ids: { quoteId: () => '22222222-2222-4222-8222-222222222222', setId: () => '33333333-3333-4333-8333-333333333333' },
    entitlementPolicy,
    readSubscription: async () => {
      subscriptionReads++;
      return {
        schemaVersion: 'm4-active-subscription-v1',
        sourceApiVersion: '2026-07',
        appId: 'gid://shopify/App/1',
        shopId: 'gid://shopify/Shop/7',
        observedAt: now.toISOString(),
        active: true,
        billingPeriod: 'EVERY_30_DAYS',
        cancelAtEndOfCycle: false,
        trialEndsAt: '2026-11-05T00:00:00.000Z',
        currentBillingCycle: null,
        pendingUpdate: null,
        items: [
          {
            handle: 'synthetic-plan',
            price: { kind: 'flat', providerTypename: 'FlatRatePrice', active: false, currency: 'USD', amount: '49.99' },
            discount: null,
            usage: null,
          },
        ],
      };
    },
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain: 'synthetic.myshopify.com',
        accessToken: 'synthetic-test-token',
        accessExpiresAt: new Date(now.getTime() + 3600000),
      }),
    },
    fetchImpl: async (_url, init) => {
      contextReads++;
      assert.equal(required(init).redirect, 'error');
      return new Response(
        JSON.stringify({
          data: { shop: { id: 'gid://shopify/Shop/7', currencyCode: 'USD', ianaTimezone: 'America/New_York' } },
        }),
      );
    },
    storeConversions: async () => [],
    catalogTransport: {
      execute: async (request) => {
        catalogReads++;
        assert.deepEqual(request.variables.ids, [`gid://shopify/ProductVariant/${variantId}`]);
        return {
          status: 200,
          body: {
            data: {
              nodes: [
                {
                  __typename: 'ProductVariant',
                  id: `gid://shopify/ProductVariant/${variantId}`,
                  product: { id: `gid://shopify/Product/${productId}` },
                  contextualPricing: {
                    price: required(prices[request.variables.companyLocationId ?? request.variables.country]),
                    ...(request.variables.companyLocationId && {
                      quantityRule: { isDefault: true },
                      quantityPriceBreaks: { nodes: [] },
                    }),
                  },
                },
              ],
            },
          },
        };
      },
    },
    artwork: {
      replayBinding: () => 'f'.repeat(64),
      readUsability: async (input) => {
        artworkReads++;
        assert.equal(input.shopId, 'shop');
        assert.equal(input.installationGeneration, '1');
        assert.equal(input.shopTimezone, 'America/New_York');
        assert.deepEqual(input.choices, [{ kind: 'revision', id: 'art' }]);
        return input.choices.map((choice) => ({
          ...choice,
          shopId: input.shopId,
          installationGeneration: input.installationGeneration,
          status: 'usable',
          lastFullyUsableLocalDay: 20760,
          observedAt: now.toISOString(),
        }));
      },
    },
    signing: {
      keyId: 7,
      signer: {
        signWholeQuote: async (input) => {
          signatures++;
          return {
            keyId: input.keyId,
            publicKeyFingerprint: 'synthetic',
            firstValidDay: input.issuanceDay,
            lastValidDay: input.validThroughDay,
            signature: sign(null, input.message, privateKey),
          };
        },
      },
    },
    // This isolated composition fixture explicitly supplies synthetic readiness.
    readiness: { assertReady: async () => {} },
    maxLineFlags: 0,
  };
  const ports = createQuoteAuthorityPorts(composition);
  const request: QuoteRequest = {
    shopId: 'shop',
    installationGeneration: '1',
    idempotencyKey: 'synthetic-command',
    country: 'US',
    marketId: 'gid://shopify/Market/42',
    groups: [{ group, sellingPlanId: null }],
    capacity: { ordinaryLineCount: 0, inputBytes: 1000 },
  };
  await assert.rejects(acceptQuote(request, ports), /Lean prices require/);
  assert.equal(signatures, 0);
  // The only supported issuance shape is one nonnegative final unit surcharge.
  config.pricingRules = [
    {
      id: 'decoration-unit',
      scope: { kind: 'step', placementId: 'front', methodId: 'method', stepId: 'step' },
      role: 'unit',
      rate: { kind: 'fixed', amount: { shopDecimal: '0.01', presentmentOverrides: [] } },
    },
  ];
  contextReads = catalogReads = subscriptionReads = artworkReads = 0;
  const unitRate = required(config.pricingRules[0]).rate;
  assert.equal(unitRate.kind, 'fixed');
  if (unitRate.kind !== 'fixed') throw Error('Expected fixed test rate');
  unitRate.amount.shopDecimal = '-0.01';
  await assert.rejects(acceptQuote(request, ports), /nonnegative/);
  assert.equal(signatures, 0);
  assert.equal(saved, null);
  unitRate.amount.shopDecimal = '0.01';
  contextReads = catalogReads = subscriptionReads = artworkReads = 0;
  const result = await acceptQuote(request, ports);
  assert.equal(result.quote.economics.totalMinor, '2');
  assert.equal(required(result.quote.economics.groups[0]).canonicalIdentitySha256.length, 64);
  assert.ok(!JSON.stringify(result.quote).includes('"art"'));
  assert.equal(required(result.quote.economics.groups[0]).customizationUnitMinor, '1');
  assert.deepEqual(
    result.quote.economics.lines.map((line) => line.unitPriceMinor),
    ['1'],
  );
  assert.equal(result.quote.acceptedDate, '2026-11-01');
  assert.equal(result.quote.validThroughDay - result.quote.acceptedDay, 2);
  // Cart-line v3: one signed prefix shared by every line carrier; quantity and totals are not signed.
  const raw = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
  const verified = verifyLineSetV3(
    result.authorization.members.map((item) => item.carrier),
    raw,
  );
  assert.equal(result.authorization.envelopeCarrier.length, 236);
  assert.ok(
    result.authorization.members.every((item) => item.carrier.startsWith(result.authorization.envelopeCarrier)),
  );
  assert.equal(verified.header.marketId, '42');
  assert.equal(verified.header.generationHex, '11111111111141118111111111111111');
  assert.equal(verified.header.count, 1);
  assert.equal(verified.header.validThroughDay, result.quote.validThroughDay);
  assert.deepEqual(verified.records, [{ index: 0, variantId, unitMinor: '1' }]);
  // v3 signs a unit price valid at any quantity: quantity-dependent economics never reach the signer.
  const linear = result.quote.economics;
  const nonLinear = [
    { ...linear, groups: linear.groups.map((g) => ({ ...g, setupMinor: '1' })) },
    { ...linear, lines: linear.lines.map((l) => ({ ...l, setupPerUnitMinor: '1' })) },
    { ...linear, lines: linear.lines.map((l) => ({ ...l, lineTotalMinor: '3' })) },
  ];
  for (const economics of nonLinear)
    assert.throws(
      () => ports.authorization.admit({ economics: economics as never, capacity: request.capacity }),
      /linear/,
    );
  // #335: over-capacity candidates are buyer-actionable; an empty candidate is a defect, not a cart limit.
  assert.throws(
    () =>
      ports.authorization.admit({ economics: linear as never, capacity: { ordinaryLineCount: 200, inputBytes: 100 } }),
    (error: unknown) =>
      error instanceof BuyerRejectedError && error.code === 'CAPACITY_EXCEEDED' && error.reason === 'CART_LINES',
  );
  assert.throws(
    () =>
      ports.authorization.admit({
        economics: { ...linear, lines: [], groups: [] } as never,
        capacity: request.capacity,
      }),
    (error: unknown) => error instanceof Error && !(error instanceof BuyerRejectedError),
  );
  assert.equal(signatures, 1);
  assert.deepEqual(await acceptQuote(request, ports), result);
  // One fresh provider pass before the signing fence, plus the stored artwork re-check at signing (#390);
  // completed replay reads nothing.
  assert.deepEqual([contextReads, catalogReads, subscriptionReads, artworkReads, signatures], [1, 1, 1, 2, 1]);
  // #1305: while Shopify gives no answer, an answer of up to 24 hours old still accepts; an older one is retryable.
  const agedBy = (ms: number) =>
    createQuoteAuthorityPorts({
      ...composition,
      readSubscription: async (target) => ({
        ...(await composition.readSubscription(target)),
        observedAt: new Date(+now - ms).toISOString(),
      }),
    });
  const accepted = saved;
  saved = null;
  assert.equal((await acceptQuote(request, agedBy(86_400_000))).quote.economics.totalMinor, '2');
  saved = null;
  await assert.rejects(acceptQuote(request, agedBy(86_400_001)), EntitlementObservationUnavailableError);
  assert.equal(signatures, 2);
  saved = accepted;
  signatures = 1;

  // The country and Market are the request's claim. Both are signed with the price read for that country, so a claim
  // that is not the live cart's yields a header both Functions refuse ("wrong country" and "wrong market" in
  // crates/cart-validation; context_expiry_variant_policy_and_marker_changes_are_enforced in crates/cart-transform).
  prices = { US: { amount: '20.00', currencyCode: 'USD' }, CA: { amount: '5.00', currencyCode: 'USD' } };
  for (const [country, marketId, unitMinor] of [
    ['CA', '43', '501'],
    ['CA', '42', '501'],
    ['US', '43', '2001'],
  ] as const) {
    saved = null;
    const claimed = await acceptQuote({ ...request, country, marketId }, ports);
    const { header, records } = verifyLineSetV3(
      claimed.authorization.members.map((item) => item.carrier),
      raw,
    );
    assert.deepEqual([header.country, header.marketId, header.currency], [country, marketId, 'USD']);
    assert.equal(header.flags, 0);
    assert.deepEqual(records, [{ index: 0, variantId, unitMinor }]);
  }
  // Once the active Functions read it, the garment price of the claimed country is signed too. A claim that is not
  // the live cart's then only passes where every garment costs that same price (`countries` in cart-line-v3.json).
  const withBase = createQuoteAuthorityPorts({ ...composition, maxLineFlags: 1 });
  for (const [country, unitMinor, baseMinor] of [
    ['CA', '501', '500'],
    ['US', '2001', '2000'],
  ] as const) {
    saved = null;
    const claimed = await acceptQuote({ ...request, country }, withBase);
    const { header, records } = verifyLineSetV3(
      claimed.authorization.members.map((item) => item.carrier),
      raw,
    );
    assert.deepEqual([header.flags, header.country, header.marketId], [1, country, '42']);
    assert.deepEqual(records, [{ index: 0, variantId, unitMinor, baseMinor }]);
  }
  // A company's own price is signed for its location, and only once the active Functions read such a set.
  prices['gid://shopify/CompanyLocation/5210341642'] = { amount: '15.00', currencyCode: 'USD' };
  const company = { ...request, companyLocationId: '5210341642' };
  signatures = 0;
  saved = null;
  await assert.rejects(acceptQuote(company, withBase), { code: 'REVIEW_REQUIRED' });
  assert.equal(signatures, 0);
  const bought = await acceptQuote(company, createQuoteAuthorityPorts({ ...composition, maxLineFlags: 3 }));
  signatures = 0;
  await assert.rejects(withBase.authorization.issue({ quote: bought.quote }), { code: 'REVIEW_REQUIRED' });
  assert.equal(signatures, 0);
  const signed = verifyLineSetV3(
    bought.authorization.members.map((item) => item.carrier),
    raw,
  );
  assert.deepEqual([signed.header.flags, signed.header.country, signed.header.marketId], [3, 'US', '5210341642']);
  assert.deepEqual(signed.records, [{ index: 0, variantId, unitMinor: '1501', baseMinor: '1500' }]);
  assert.equal(bought.quote.marketId, '42');
  // A price in another currency than the store's is never signed while Shopify shows no rate for it.
  signatures = 0;
  saved = null;
  prices = { CA: { amount: '5.00', currencyCode: 'CAD' } };
  await assert.rejects(acceptQuote({ ...request, country: 'CA', marketId: '43' }, ports), {
    code: 'UNSUPPORTED_MARKET',
  });
  assert.equal(signatures, 0);
});

test('default artwork composition binds verified guest authority and denies unscoped or other-session UUID use', async () => {
  const now = new Date('2026-10-12T12:00:00Z');
  const row = artworkRow({
    assetId: 'asset',
    manifest: artworkManifest,
    ownerHash: 'a'.repeat(64),
    expiresAt: new Date(+now + 7 * 86400000),
  });
  const unexpected = async (): Promise<never> => {
    throw Error('Unexpected quote authority fixture boundary');
  };
  const input: Parameters<typeof createQuoteAuthorityPorts>[0] = {
    core: coreFixture({ artwork: { readUsability: async () => [row] } }),
    maxLineFlags: 0,
    clock: () => now,
    appId: 'gid://shopify/App/1',
    entitlementPolicy: { policyVersion: 'test', maxAgeMs: 1000, plans: [] },
    readSubscription: unexpected,
    credentials: { acquire: unexpected },
    catalogTransport: { execute: unexpected },
    storeConversions: unexpected,
    signing: { keyId: 1, signer: { signWholeQuote: unexpected } },
    readiness: { assertReady: unexpected },
  };
  const request = {
    shopId: 'tenant',
    installationGeneration: '1',
    shopTimezone: 'UTC',
    choices: [{ kind: 'revision' as const, id: 'asset' }],
  };
  const authority = {
    shopId: 'tenant',
    installationGeneration: '1',
    kind: 'guest' as const,
    ownerHash: 'a'.repeat(64),
  };
  assert.throws(
    () => createQuoteAuthorityPorts({ ...input, artwork: { readUsability: async () => [] } }),
    /Quote resource replay authority required/,
  );
  assert.equal(
    required((await createQuoteAuthorityPorts(input).artwork.readUsability(request))[0]).status,
    'unavailable',
  );
  assert.equal(
    required(
      (
        await createQuoteAuthorityPorts({
          ...input,
          artworkAuthority: { ...authority, ownerHash: 'b'.repeat(64) },
        }).artwork.readUsability(request)
      )[0],
    ).status,
    'unavailable',
  );
  assert.equal(
    required(
      (await createQuoteAuthorityPorts({ ...input, artworkAuthority: authority }).artwork.readUsability(request))[0],
    ).status,
    'usable',
  );
  assert.equal(
    required(
      (
        await createQuoteAuthorityPorts({ ...input, artworkAuthority: authority }).artwork.readUsability({
          ...request,
          installationGeneration: '2',
        })
      )[0],
    ).status,
    'unavailable',
  );
});
