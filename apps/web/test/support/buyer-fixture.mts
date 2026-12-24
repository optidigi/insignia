import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { ArtworkScope, CurrencyConversion, QuoteAuthorityPorts } from '@insignia/application';
import { createArtworkUsabilityPort } from '@insignia/application';
import { createDurableCore } from '@insignia/database';
import type { BuyerFailureDiagnostic } from '@insignia/observability';
import { Pool } from 'pg';
import { createDatabase } from '../../../../packages/database/dist/client/database.js';
import { createConfigRepositoryInternal } from '../../../../packages/database/dist/repositories/config.js';
import { createPublicationRepository } from '../../../../packages/database/dist/repositories/publication.js';
import { createTenantRepository } from '../../../../packages/database/dist/repositories/tenant.js';
import { createArtworkGuestAuthority } from '../../src/server/artwork/guest.ts';
import { handleBuyerRequest } from '../../src/server/buyer/http.ts';
import { createBuyerServices } from '../../src/server/buyer/service.ts';
import { createQuoteAuthorityPorts } from '../../src/server/quote-composition.ts';
import { isolatedDatabase } from './isolated-database.mts';

const connectionString = process.env.DATABASE_URL;
/** What Shopify answers other countries for the EUR 20.00 garment, at rates a live EUR store recorded. */
const FOREIGN: Record<string, { amount: string; currencyCode: string; minor: string; conversion: CurrencyConversion }> =
  {
    GB: {
      amount: '17.09',
      currencyCode: 'GBP',
      minor: '1709',
      conversion: { fromCurrency: 'EUR', toCurrency: 'GBP', rateDecimal: '0.837687', feeDecimal: '1.02' },
    },
    JP: {
      amount: '3531.0',
      currencyCode: 'JPY',
      minor: '3531',
      conversion: { fromCurrency: 'EUR', toCurrency: 'JPY', rateDecimal: '173.094', feeDecimal: '1.02' },
    },
  };
export async function fixture(
  t: Pick<TestContext, 'after'>,
  options: {
    narrowAvailability?: (
      productId: string,
      selectedIds: readonly string[],
      context?: { country: string },
    ) => Promise<{ variants: { id: string; available: boolean }[] }>;
    diagnostic?: (value: BuyerFailureDiagnostic) => void;
    isolated?: boolean; // Required when a case exercises database-wide cleanup.
    representativePricing?: boolean;
    demo91?: boolean;
    selectedBrowser?: boolean;
    clock?: () => Date;
    readiness?: QuoteAuthorityPorts['readiness'];
    releaseRefresh?: (scope: { shopId: string; installationGeneration: string }, activeUntil: Date) => void;
    artworkRetentionDays?: number;
    /** The shop's IANA time zone as the provider reports it; UTC by default. */
    timezone?: string;
    /** What the active Functions read; 0 by default. */
    maxLineFlags?: 0 | 1 | 3;
  } = {},
) {
  const isolated = options.isolated ? await isolatedDatabase('buyer_cleanup') : undefined;
  const target = isolated?.connectionString ?? connectionString;
  const pool = new Pool({ connectionString: target, max: 4 });
  // `let`: restart() replaces the core, Artwork authority and services as a new web process would.
  let core = createDurableCore(new Pool({ connectionString: target, max: 8 }));
  const db = createDatabase(new Pool({ connectionString: target, max: 4 }));
  t.after(async () => {
    await core.close();
    await db.destroy();
    await pool.end();
    await isolated?.close();
  });
  const version = (await pool.query('show server_version_num')).rows[0].server_version_num;
  assert.equal(Math.floor(Number(version) / 10000), 18);
  const shopId = randomUUID(),
    shopDomain = `${shopId}.test.example`,
    shopifyShopId = (BigInt(`0x${shopId.replaceAll('-', '').slice(0, 15)}`) + 1n).toString(),
    productId = String(100000000 + Math.floor(Math.random() * 100000000)),
    configId = randomUUID(),
    revisionId = randomUUID(),
    operationId = randomUUID();
  await db
    .transaction()
    .execute((tx) => createTenantRepository(tx).createShop(tx, { shopId, shopDomain, shopifyShopId }));
  const repo = createConfigRepositoryInternal(db);
  /** Publishes the synthetic product under this number; the first one is every test's. */
  const publishProduct = async (productId: string, configId: string, revisionId: string, operationId: string) => {
    await repo.createConfig({
      shopId,
      configId,
      externalProductId: productId,
      draftSchemaVersion: 'm3-config-draft-v1',
      draftValue: {},
    });
    const config = await core.configs.getConfig(shopId, configId);
    assert.ok(config);
    const revision = await core.transactions.run(async (tx) =>
      core.configs.createValidatedRevision(tx, {
        shopId,
        configId,
        revisionId,
        publishedValue: {
          version: 'm2-published-config-v1',
          shopId,
          productId,
          revisionId,
          shopCurrency: 'EUR',
          methods: [{ id: 'print' }],
          placements: [{ id: 'front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true }],
          productionOptions: [],
          pricingRules: [
            {
              id: 'lean-unit',
              scope: { kind: 'step', placementId: 'front', methodId: 'print', stepId: 'small' },
              role: 'unit',
              rate: {
                kind: 'fixed',
                amount: { shopDecimal: options.representativePricing ? '10.00' : '1.00', presentmentOverrides: [] },
              },
            },
          ],
        },
        geometry: {
          version: 'm5-geometry-v1',
          value: {
            version: 'm5-geometry-v1',
            views: [
              {
                id: 'front',
                ...(options.selectedBrowser ? { image: { revisionId: 'photo', width: 1000, height: 1000 } } : {}),
                variantImages: [],
                placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
              },
            ],
            steps: [
              {
                id: 'small',
                widthFraction: 0.5,
                heightFraction: 0.5,
                ...(options.selectedBrowser ? { physicalMm: { width: 50, height: 50 } } : {}),
              },
            ],
          },
        },
        presentation: {
          version: 'm5-presentation-v1',
          labels: { methods: { print: 'Print' }, placements: { front: 'Front' }, steps: { small: 'Small' } },
        },
        sourceDraftVersion: config.draftVersion,
        sourceInstallationGeneration: '1',
        mode: 'optional',
        createdByRef: 'synthetic-buyer-fixture',
      }),
    );
    await db.transaction().execute((tx) =>
      createPublicationRepository(tx).request({
        shopId,
        configId,
        operationId,
        revisionId,
        installationGeneration: '1',
        expectedProjection: { synthetic: true },
      }),
    );
    await db.transaction().execute((tx) => createPublicationRepository(tx).acknowledge(shopId, configId, operationId));
    await db
      .transaction()
      .execute((tx) =>
        createPublicationRepository(tx).observe({ shopId, configId, operationId, projection: { synthetic: true } }),
      );
    await db.transaction().execute((tx) => createPublicationRepository(tx).activate(shopId, configId, operationId));
    return revision;
  };
  const revision = await publishProduct(productId, configId, revisionId, operationId);
  /** Every product has one variant: `222`, and `333` of the one `secondProduct` publishes. */
  const variantOf = (product: string) => (product === productId ? '222' : '333');
  const identity = await core.tenants.getActiveAuthorizationScope({ shopId, installationGeneration: '1' });
  assert.ok(identity);
  const keys = generateKeyPairSync('ed25519'),
    publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32),
    fingerprint = createHash('sha256').update(publicKey).digest('hex');
  await pool.query(
    `INSERT INTO signing_keys(shop_id,installation_generation,authorization_generation,key_id,public_key,public_key_fingerprint,private_envelope,wrapping_key_id,state,first_valid_day,last_valid_day) VALUES($1,1,$2,7,$3,$4,'{"v":1}','synthetic','active',20000,21000)`,
    [shopId, identity.authorizationGeneration, publicKey, fingerprint],
  );
  let now = options.clock ? options.clock() : new Date('2026-10-12T12:00:00Z'),
    amount = options.representativePricing ? '20.00' : '10.00',
    signings = 0,
    signAttempts = 0,
    signerFault: Error | null = null,
    catalogUnavailable = false,
    available: boolean | (() => boolean | Promise<boolean>) = true;
  type CatalogAnswer = Awaited<ReturnType<QuoteAuthorityPorts['catalog']['resolveVariantContext']>>[number];
  /** Shopify's price in a country, or at a company location, that differs from `amount` in euros. */
  const abroad = new Map<string, Partial<CatalogAnswer>>();
  /** The catalog answers for the country and Market it was asked about. */
  const answerIn = (context: CatalogAnswer['context']): Partial<CatalogAnswer> => ({
    context,
    ...abroad.get(context.companyLocationId ?? context.country),
  });
  const createGuest = () =>
    createArtworkGuestAuthority({
      core,
      secret: 'synthetic-m7-http-private-capability',
      clock: () => +now,
      sessionDurationMs: 7 * 86400000,
      verifyProxy: async (url) => (url.searchParams.get('shop') === shopDomain ? { shop: shopDomain } : null),
    });
  let guest = createGuest();
  function ports(scope: ArtworkScope): QuoteAuthorityPorts {
    const value = createQuoteAuthorityPorts({
      core,
      maxLineFlags: options.maxLineFlags ?? 0,
      appId: 'synthetic',
      entitlementPolicy: { policyVersion: 'synthetic-unused', maxAgeMs: 60000, plans: [] },
      readSubscription: async () => {
        throw new Error('not configured fixture boundary');
      },
      credentials: {
        acquire: async () => {
          throw new Error('Unexpected credential fixture boundary');
        },
      },
      catalogTransport: {
        execute: async () => {
          throw new Error('Unexpected catalog fixture boundary');
        },
      },
      storeConversions: async () => [...abroad.values()].flatMap(({ conversion }) => conversion ?? []),
      artworkAuthority: scope,
      signing: {
        keyId: 7,
        signer: {
          async signWholeQuote(input) {
            signAttempts++;
            if (signerFault) throw signerFault;
            signings++;
            return {
              keyId: 7,
              publicKeyFingerprint: fingerprint,
              firstValidDay: 20000,
              lastValidDay: 21000,
              signature: sign(null, input.message, keys.privateKey),
            };
          },
        },
      },
      readiness: options.readiness ?? { assertReady: async () => {} },
      clock: () => now,
    });
    return {
      ...value,
      shop: {
        getContext: async () => ({
          shopId,
          installationGeneration: '1',
          shopifyShopGid: `gid://shopify/Shop/${shopifyShopId}`,
          currency: 'EUR',
          timezone: options.timezone ?? 'UTC',
        }),
      },
      entitlement: {
        getFresh: async () => ({
          active: true,
          freshness: 'fresh',
          recognizedPolicyId: 'synthetic',
          policyVersion: 'test',
          trial: false,
          qualifyingUsageDisposition: 'NOT_METERED',
        }),
      },
      catalog: {
        resolveStoreConversions: value.catalog.resolveStoreConversions,
        resolveVariantContext: async ({ context, productId }) => {
          if (catalogUnavailable) throw new Error('Synthetic catalog outage');
          const foreign = FOREIGN[context.country];
          return [
            {
              shopId,
              installationGeneration: '1',
              productId,
              variantId: variantOf(productId),
              productIdVerified: true,
              context,
              amount: foreign?.amount ?? amount,
              currencyCode: foreign?.currencyCode ?? 'EUR',
              ...(foreign && { conversion: foreign.conversion }),
              sourceApiVersion: '2026-07',
              observedAt: now.toISOString(),
              freshUntil: new Date(+now + 60000).toISOString(),
              correlation: { requestId: 'synthetic' },
              ...answerIn(context),
            },
          ];
        },
      },
      artwork: createArtworkUsabilityPort(core.artwork, () => now, scope),
    };
  }
  const createServices = () =>
    createBuyerServices({
      storeConversions: async () => [],
      core,
      guest,
      ports,
      releaseRefresh: options.releaseRefresh,
      clock: () => now,
      availability: options.narrowAvailability
        ? async (_scope, productId, selectedIds, context) =>
            options.narrowAvailability!(productId, selectedIds, context)
        : undefined,
      catalog: async (_scope, productId, context) => ({
        variants: [
          {
            id: variantOf(productId),
            label: 'Blue M',
            available: typeof available === 'function' ? await available() : available,
            ...(options.selectedBrowser
              ? {
                  selectedOptions: [
                    { name: 'Color', value: 'Blue' },
                    { name: 'Size', value: 'M' },
                  ],
                  baseUnitMinor: FOREIGN[context?.country ?? '']?.minor ?? amount.replace('.', ''),
                }
              : {}),
          },
        ],
        ...(options.selectedBrowser
          ? {
              title: 'Synthetic retained shirt',
              currency: FOREIGN[context?.country ?? '']?.currencyCode ?? 'EUR',
              conversions: [FOREIGN[context?.country ?? '']?.conversion],
            }
          : {}),
        imageUrls: Object.fromEntries(
          options.selectedBrowser ? [['photo', 'https://synthetic.invalid/product.png']] : [],
        ),
      }),
    });
  let services = createServices();
  async function http(path: string, body: unknown, method = 'POST') {
    const [route = '', query = ''] = path.split('?');
    return handleBuyerRequest(
      new Request(`https://app.test/apps/insignia/v1/${route}?shop=${shopDomain}&productId=${productId}&${query}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
      services,
      route,
      options.diagnostic,
    );
  }
  const sessionResponse = await http('sessions', {});
  assert.equal(sessionResponse.status, 200);
  const sessionValue: unknown = await sessionResponse.json();
  assert.ok(sessionValue !== null && typeof sessionValue === 'object');
  assert.ok('capability' in sessionValue && typeof sessionValue.capability === 'string');
  assert.ok('sessionId' in sessionValue && typeof sessionValue.sessionId === 'string');
  const session = { ...sessionValue, capability: sessionValue.capability, sessionId: sessionValue.sessionId };
  const scope = await guest.verify(
    new Request(`https://app.test/guest?shop=${shopDomain}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: session.capability }),
    }),
  );
  assert.ok(scope);
  assert.ok(scope.ownerHash);
  const assetId = randomUUID(),
    deadline = new Date(+now + (options.artworkRetentionDays ?? 4) * 86400000),
    claimId = randomUUID();
  await core.artwork.create({
    assetId,
    shopId,
    installationGeneration: '1',
    ownerHash: scope.ownerHash,
    declaredMime: 'image/png',
    declaredBytes: 10,
    state: 'UPLOADING',
    quarantineKey: `synthetic/${assetId}/q`,
    originalKey: `synthetic/${assetId}/o`,
    previewKey: `synthetic/${assetId}/p`,
    collectedAt: now,
    uploadUntil: new Date(+now + 300000),
    expiresAt: deadline,
    claimId: null,
    manifest: null,
    rejection: null,
  });
  await core.artwork.complete(scope, assetId, now);
  assert.ok(await core.artwork.claim(assetId, claimId, now, new Date(+now + 360000)));
  await core.artwork.prepare(
    assetId,
    claimId,
    {
      version: 'm6-inspection-v1',
      mimeType: 'image/png',
      byteLength: 10,
      sha256: 'a'.repeat(64),
      width: 1,
      height: 1,
      previewSha256: 'b'.repeat(64),
      previewByteLength: 10,
    },
    now,
  );
  assert.equal(await core.artwork.settle(assetId, claimId, now), true);
  const group = {
    productId,
    configRevisionId: revisionId,
    revisionContentHash: revision.contentHash,
    design: {
      placements: [
        {
          placementId: 'front',
          methodId: 'print',
          stepId: 'small',
          artwork: { kind: 'revision' as const, revisionId: assetId },
        },
      ],
      options: [],
    },
    variants: [{ variantId: '222', quantity: 2 }],
  };
  const body = {
    country: 'NL',
    marketId: '42',
    groups: [group],
    capacity: { ordinaryLineCount: 1, inputBytes: 100 },
    capability: session.capability,
  };
  return {
    get core() {
      return core;
    },
    pool,
    db,
    repo,
    configId,
    get guest() {
      return guest;
    },
    scope: { ...scope, ownerHash: scope.ownerHash },
    get services() {
      return services;
    },
    http,
    body,
    group,
    deadline,
    session,
    shopId,
    productId,
    shopDomain,
    /** Publishes another product and returns its design, for a cart with both. */
    secondProduct: async () => {
      const second = { productId: String(BigInt(productId) + 1n), configId: randomUUID(), revisionId: randomUUID() };
      const { contentHash } = await publishProduct(second.productId, second.configId, second.revisionId, randomUUID());
      return {
        configId: second.configId,
        group: {
          ...group,
          productId: second.productId,
          configRevisionId: second.revisionId,
          revisionContentHash: contentHash,
          variants: [{ variantId: '333', quantity: 1 }],
        },
      };
    },
    amount: (value: string) => {
      amount = value;
    },
    amountIn: (country: string, value: string, currencyCode = 'EUR') => {
      const conversion = { fromCurrency: 'EUR', toCurrency: currencyCode, rateDecimal: '1', feeDecimal: '1' };
      abroad.set(country, { amount: value, currencyCode, ...(currencyCode === 'EUR' ? {} : { conversion }) });
    },
    unavailable: (value: boolean) => {
      catalogUnavailable = value;
    },
    availability: (value: boolean | (() => boolean | Promise<boolean>)) => {
      available = value;
    },
    advance: (ms: number) => {
      now = new Date(+now + ms);
    },
    signings: () => signings,
    /** Signer calls, including refused ones; `signings` counts only signatures issued. */
    signAttempts: () => signAttempts,
    /** While set, the signer refuses every request with this error (unavailable, timed out). */
    signerFault: (error: Error | null) => {
      signerFault = error;
    },
    /** A new web process: fresh core, pool and in-memory caches over the same database. */
    restart: async () => {
      const previous = core;
      core = createDurableCore(new Pool({ connectionString: target, max: 8 }));
      guest = createGuest();
      services = createServices();
      await previous.close();
    },
    now: () => now,
    authorizationScope: identity,
  };
}
