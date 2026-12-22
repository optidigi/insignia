import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { AcceptedQuote } from '@insignia/application';
import { encodeHeader, encodeMember, wholeQuoteSignBytes } from '@insignia/cart-authorization';
import { sql } from 'kysely';
import type { DatabaseExecutor } from '../../src/client/database.js';

/**
 * Shared with the worker tests, which run in plain Node against the built package: Node cannot resolve the
 * `.js` imports of `src`, so this file imports only its types and takes the repositories to use.
 */
type Repositories = Pick<typeof import('../../src/client/database.js'), 'withTransaction'> &
  Pick<
    typeof import('../../src/repositories/config.js'),
    'CONFIG_DRAFT_STORAGE_VERSION' | 'createConfigRepositoryInternal'
  > &
  Pick<typeof import('../../src/repositories/publication.js'), 'createPublicationRepository'>;

export type PublishedShop = Awaited<ReturnType<typeof publishShop>>;

/** Publishes one product for a new shop and gives the shop an active signing key. `pricingRules` replaces the
 * historical advanced rules, e.g. with a Lean final surcharge that real pricing accepts. */
export async function publishShop(
  {
    withTransaction,
    CONFIG_DRAFT_STORAGE_VERSION,
    createConfigRepositoryInternal,
    createPublicationRepository,
  }: Repositories,
  db: DatabaseExecutor,
  { shopId, generation }: { shopId: string; generation: string },
  options: { pricingRules?: readonly Record<string, unknown>[]; productId?: string; logoLaterAllowed?: boolean } = {},
) {
  const shopifyShopId = (BigInt(`0x${shopId.replaceAll('-', '').slice(0, 15)}`) + 1n).toString();
  await sql`UPDATE shops SET shopify_shop_id = ${shopifyShopId} WHERE shop_id = ${shopId}`.execute(db);
  const configId = randomUUID();
  const productId = options.productId ?? randomUUID();
  const revisionId = randomUUID();
  const repository = createConfigRepositoryInternal(db);
  await repository.createConfig({
    shopId,
    configId,
    externalProductId: productId,
    draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
    draftValue: {},
  });
  const revision = await repository.createRevision({
    shopId,
    configId,
    revisionId,
    schemaVersion: 'm2-published-config-v1',
    publishedValue: {
      version: 'm2-published-config-v1',
      shopId,
      productId,
      revisionId,
      shopCurrency: 'USD',
      methods: [{ id: 'method' }],
      placements: [
        {
          id: 'front',
          allowedMethodIds: ['method'],
          allowedStepIds: ['step'],
          logoLaterAllowed: options.logoLaterAllowed ?? false,
        },
      ],
      productionOptions: [],
      pricingRules: options.pricingRules ?? [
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
    },
  });
  const operationId = randomUUID();
  await withTransaction(db, async (transaction) => {
    await createPublicationRepository(transaction).request({
      shopId,
      configId,
      operationId,
      revisionId,
      installationGeneration: generation,
      expectedProjection: { synthetic: true },
    });
  });
  await withTransaction(db, async (transaction) => {
    assert.equal(
      await createPublicationRepository(transaction).acknowledge(shopId, configId, operationId),
      'acknowledged',
    );
  });
  await withTransaction(db, async (transaction) => {
    assert.equal(
      await createPublicationRepository(transaction).observe({
        shopId,
        configId,
        operationId,
        projection: { synthetic: true },
      }),
      'observed',
    );
  });
  await withTransaction(db, async (transaction) => {
    assert.equal(await createPublicationRepository(transaction).activate(shopId, configId, operationId), 'activated');
  });
  const identity = await sql<{ authorization_generation: string; authorization_epoch: string }>`
      SELECT authorization_generation::text, authorization_epoch::text FROM installation_generations
      WHERE shop_id = ${shopId} AND generation = ${generation}::bigint`.execute(db);
  const authorizationGeneration = identity.rows[0]?.authorization_generation;
  const authorizationEpoch = Number(identity.rows[0]?.authorization_epoch);
  if (!authorizationGeneration || !Number.isInteger(authorizationEpoch)) throw new Error('missing 000300 identity');
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const publicKeyFingerprint = createHash('sha256').update(publicKey).digest('hex');
  await sql`INSERT INTO signing_keys (shop_id, installation_generation, authorization_generation, key_id,
      public_key, public_key_fingerprint, private_envelope, wrapping_key_id, state, first_valid_day, last_valid_day)
      VALUES (${shopId}, ${generation}::bigint, ${authorizationGeneration}::uuid, 7,
        ${publicKey}, ${publicKeyFingerprint}, '{"v":1}'::jsonb, 'synthetic', 'active', 20000, 21000)`.execute(db);
  return {
    shopId,
    shopifyShopId,
    generation,
    configId,
    productId,
    revisionId,
    operationId,
    contentHash: revision.contentHash,
    authorizationGeneration,
    authorizationEpoch,
    keys,
    publicKeyFingerprint,
  };
}

/** A complete accepted quote of two one-item lines for the shop's published product. */
export function purchaseQuote(shop: PublishedShop, canonicalIdentitySha256 = 'a'.repeat(64)): AcceptedQuote {
  const acceptedDay = Math.floor(Date.UTC(2026, 8, 29) / 86400000);
  return {
    physicalGroups: [
      {
        productId: shop.productId,
        configRevisionId: shop.revisionId,
        revisionContentHash: shop.contentHash,
        canonicalIdentitySha256,
        variants: [
          { variantId: '1', quantity: 1 },
          { variantId: '2', quantity: 1 },
        ],
      },
    ],
    quoteId: randomUUID(),
    schemaVersion: 'm4-accepted-quote-v1',
    shopId: shop.shopId,
    installationGeneration: shop.generation,
    authorizationGeneration: shop.authorizationGeneration,
    authorizationEpoch: shop.authorizationEpoch,
    acceptedAt: '2026-09-29T12:00:00.000Z',
    acceptedDate: '2026-09-29',
    acceptedDay,
    validThroughDay: acceptedDay + 2,
    country: 'US',
    marketId: '42',
    // Paid in another currency than the store's, so every purchase test also covers a converted order.
    shopCurrency: 'EUR',
    shopTimezone: 'America/New_York',
    presentmentCurrency: 'USD',
    presentmentExponent: 2,
    policyVersion: 'test',
    recognizedPolicyId: 'synthetic',
    trial: true,
    qualifyingUsageDisposition: 'WAIVE_TRIAL',
    effectiveRevisions: [
      {
        configId: shop.configId,
        operationId: shop.operationId,
        productId: shop.productId,
        revisionId: shop.revisionId,
        contentHash: shop.contentHash,
      },
    ],
    artworkChecks: [],
    catalogSnapshots: [],
    economics: {
      version: 'm4-quote-economics-v1',
      groups: [],
      fx: {
        version: 'm2-fx-resolution-v2',
        fromCurrency: 'EUR',
        toCurrency: 'USD',
        rateDecimal: '1.07041',
        feeDecimal: '1.02',
        source: 'PRODUCT',
      },
      customizedQuantity: 2,
      totalMinor: '2001',
      shopId: shop.shopId,
      pricingEngineVersion: 'm2-pricing-v1',
      roundingPolicy: 'm2-half-up-v2',
      currency: {
        version: 'm2-currency-resolution-v1',
        presentmentCurrency: 'USD',
        exponents: { EUR: 2, USD: 2 },
      },
      effectiveAt: '2026-09-29T12:00:00.000Z',
      marketContext: '42',
      lines: [
        {
          lineIndex: 0,
          unitOrdinalStart: 1,
          unitOrdinalEnd: 1,
          setupPerUnitMinor: '2',
          shopId: shop.shopId,
          productId: shop.productId,
          configRevisionId: shop.revisionId,
          revisionContentHash: shop.contentHash,
          canonicalIdentitySha256,
          variantId: '1',
          quantity: 1,
          unitPriceMinor: '1001',
          lineTotalMinor: '1001',
        },
        {
          lineIndex: 1,
          unitOrdinalStart: 1,
          unitOrdinalEnd: 1,
          setupPerUnitMinor: '1',
          shopId: shop.shopId,
          productId: shop.productId,
          configRevisionId: shop.revisionId,
          revisionContentHash: shop.contentHash,
          canonicalIdentitySha256,
          variantId: '2',
          quantity: 1,
          unitPriceMinor: '1000',
          lineTotalMinor: '1000',
        },
      ],
    },
  };
}

/** The quote signed as a whole (cart-line v2) with the shop's key, and the command that accepts it. */
export function purchaseOffer(shop: PublishedShop, quote: AcceptedQuote) {
  const setId = randomUUID();
  const signedHeader = {
    keyId: 7,
    generationHex: shop.authorizationGeneration.replaceAll('-', ''),
    epoch: shop.authorizationEpoch,
    quoteHex: quote.quoteId.replaceAll('-', ''),
    setHex: setId.replaceAll('-', ''),
    count: 2,
    currency: 'USD',
    exponent: 2,
    country: 'US',
    marketId: '42',
    validThroughDay: quote.validThroughDay,
    totalQuantity: 2,
    totalMinor: '2001',
  };
  const signedMembers = [
    { index: 0, variantId: '1', quantity: 1, unitMinor: '1001' },
    { index: 1, variantId: '2', quantity: 1, unitMinor: '1000' },
  ];
  const authorization = {
    setId,
    keyId: 7,
    publicKeyFingerprint: shop.publicKeyFingerprint,
    firstValidDay: 20000,
    lastValidDay: 21000,
    validThroughDay: quote.validThroughDay,
    envelopeCarrier: Buffer.concat([
      encodeHeader(signedHeader),
      sign(null, wholeQuoteSignBytes(signedHeader, signedMembers), shop.keys.privateKey),
    ]).toString('base64url'),
    members: signedMembers.map((member, lineIndex) => ({
      lineIndex,
      carrier: encodeMember(member).toString('base64url'),
    })),
  };
  const input = {
    shopId: shop.shopId,
    installationGeneration: shop.generation,
    authorizationGeneration: shop.authorizationGeneration,
    authorizationEpoch: shop.authorizationEpoch,
    idempotencyKey: 'same-command',
    requestDigest: 'a'.repeat(64),
    effectiveRevisions: quote.effectiveRevisions,
  };
  return { input, authorization };
}
