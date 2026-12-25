import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDurableCore, createSignerKeyStore } from '@insignia/database';
import { abstractFetch, setAbstractFetchFunc } from '@shopify/shopify-api/runtime';
import { build } from 'esbuild';
import { Pool } from 'pg';
import { STORE_INSTALLATION_ID, STORE_MISMATCHES, storeBody } from '../../../../packages/shopify/test/store-body.ts';
import { PRODUCTION } from '../../../../scripts/release/profile-fixture.mts';
import { createSignerServer } from '../../../worker/dist/signer/server.js';
import { handleAdminRequest } from '../../src/server/admin/http.ts';
import { createSignerClient } from '../../src/server/signer-client.ts';
import { isolatedDatabase } from '../support/isolated-database.mts';
import { uninstallSubscriptionFixture } from '../support/uninstall-subscription.mts';
import { required } from './support/fixtures.mts';
import { captureSyntheticPublicationPreviews } from './support/publication-previews.mts';

const database = process.env.DATABASE_URL;
const client = PRODUCTION.app.appClientId;
const secret = 'synthetic-m5-composition-secret';
const productId = 'gid://shopify/Product/555';
const appId = `gid://shopify/App/${PRODUCTION.app.appId}`;
function staffToken(shop: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://${shop}/admin`,
      dest: `https://${shop}`,
      aud: client,
      sub: '23',
      sid: 'synthetic-session-23',
      iat: now,
      nbf: now - 1,
      exp: now + 3600,
      jti: 'synthetic-composition-jti',
    }),
  ).toString('base64url');
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}
function validDraft() {
  return {
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency: 'USD',
    methods: [{ id: 'print' }],
    placements: [{ id: 'front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true }],
    productionOptions: [],
    pricingRules: [],
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front-view',
          image: { revisionId: 'product_555', width: 800, height: 900 },
          variantImages: [],
          placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.3 } }],
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 80, height: 60 } }],
    },
  };
}
test('the production composition publishes only for a store that has the release, and signs its first key by itself', {
  skip: !database,
  timeout: 70000,
}, async (t) => {
  const output = new URL('../../.astro/m5-production-composition.mjs', import.meta.url);
  await mkdir(new URL('../../.astro/', import.meta.url), { recursive: true });
  await build({
    entryPoints: [new URL('../../src/server/admin/production.ts', import.meta.url).pathname],
    outfile: output.pathname,
    platform: 'node',
    format: 'esm',
    bundle: true,
    packages: 'external',
  });
  const { createProductionAdminServices } = await import(output.href);
  const isolated = await isolatedDatabase('m5publication');
  const fixtureDatabase = isolated.connectionString;
  const pool = new Pool({ connectionString: fixtureDatabase });
  const core = createDurableCore(pool);
  const oldFetch = globalThis.fetch;
  const oldSdkFetch = abstractFetch;
  const tenantId = randomUUID();
  const shopNumber = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const shopId = `gid://shopify/Shop/${shopNumber}`;
  const origin = PRODUCTION.app.appOrigin;
  const shop = 'insignia-rewrite-dev.myshopify.com';
  let providerMode = 'current';
  let unexpectedUsageItem = false;
  let entitlementNow = '2026-09-30T23:59:59.999Z';
  let fieldWrites = 0;
  let stopAtWrite = 0;
  let down = false;
  let partnerReads = 0;
  let sdkExchanges = 0;
  let functionReads = 0;
  let runtimePool: Pool | undefined,
    signingConfiguration:
      | import('../../src/server/admin/signing-owner-action.ts').SigningOwnerConfiguration
      | undefined,
    ownerDirectory: string | undefined,
    previewDirectory: string | undefined,
    signerSocket: string | undefined,
    signerStore: ReturnType<typeof createSignerKeyStore> | undefined,
    closeSigner: (() => Promise<void>) | undefined;
  const good = () =>
    storeBody({
      shopifyShopId: shopId,
      appId: PRODUCTION.app.appId,
      appKey: client,
      apiVersion: PRODUCTION.functions.apiVersion,
    }).data;
  let store = good();
  const role = `m5022_runtime_${randomUUID().replaceAll('-', '')}`;
  try {
    previewDirectory = await mkdtemp(join(tmpdir(), 'm5-composition-previews-'));
    const previewProfile = join(previewDirectory, 'storage.json');
    await writeFile(
      previewProfile,
      JSON.stringify({ accessKeyId: 'synthetic-preview-key', secretAccessKey: 'synthetic-preview-secret' }),
      { mode: 0o600 },
    );
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId: tenantId,
        shopDomain: shop,
        shopifyShopId: shopNumber,
        externalInstallationId: STORE_INSTALLATION_ID,
      }),
    );
    const auth = await pool.query(
      'SELECT authorization_generation FROM installation_generations WHERE shop_id=$1 AND generation=1',
      [tenantId],
    );
    await pool.query(`CREATE ROLE ${role} NOLOGIN`);
    await pool.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await pool.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await pool.query(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    // Migration 58 grants the signing scope function to the deployed web role.
    await pool.query(`GRANT EXECUTE ON FUNCTION signing_key_scope(text, bigint, boolean) TO ${role}`);
    // Match the reviewed lifecycle grants for the managed installation bootstrap.
    await pool.query(`REVOKE ALL ON public.shop_privacy_proof_key,public.shop_privacy_replays,
          public.shop_privacy_identity,public.shop_privacy_finalization FROM ${role}`);
    await pool.query(`GRANT EXECUTE ON FUNCTION public.find_erased_shop(text,text),
          public.has_compacted_shop_uninstall(text,timestamptz),public.shop_installation_was_seen(text,text),
          public.reattach_erased_shop(text,bigint,text,text,timestamptz) TO ${role}`);
    runtimePool = new Pool({ connectionString: fixtureDatabase, options: `-c role=${role}` });
    ownerDirectory = await mkdtemp(join(tmpdir(), 'm5-signing-composition-'));
    // Provisioning goes through a real signer process boundary on a private socket.
    signerStore = createSignerKeyStore(new Pool({ connectionString: fixtureDatabase, max: 2 }));
    const signerServer = createSignerServer({
      store: signerStore.store,
      ring: { currentKeyId: 'synthetic-wrap', keys: { 'synthetic-wrap': Buffer.alloc(32, 9) } },
    });
    signerSocket = join(ownerDirectory, 'signer.sock');
    await new Promise<void>((resolve) => signerServer.listen(required(signerSocket), resolve));
    closeSigner = () => new Promise<void>((resolve) => signerServer.close(() => resolve()));
    const day = Math.floor(Date.now() / 86400000);
    signingConfiguration = {
      directory: join(ownerDirectory, 'attempt'),
      plan: { keyId: 7, firstDay: day - 1, lastDay: day + 3 },
      binding: {
        shop,
        shopId,
        installationId: STORE_INSTALLATION_ID,
        tenantShopId: tenantId,
        installationGeneration: '1',
        authorizationGeneration: auth.rows[0].authorization_generation,
        authorizationEpoch: 0,
      },
    };
    setAbstractFetchFunc(async (url, init) => {
      sdkExchanges++;
      assert.equal(String(url), `https://${shop}/admin/oauth/access_token`);
      assert.equal(JSON.parse(String(init?.body)).client_id, client);
      // Like Shopify (#480): each online exchange issues a new token and revokes the session's previous one.
      return Response.json({
        access_token: `synthetic-online-grant-${sdkExchanges}`,
        scope: 'read_products,write_products,read_cart_transforms,read_validations',
        expires_in: 3600,
        associated_user_scope: 'read_products,write_products,read_cart_transforms,read_validations',
        associated_user: { id: 23 },
      });
    });
    let publicConfig: string | null = null;
    const productFields = new Map();
    const lifecycle = uninstallSubscriptionFixture(() => ({
      shop,
      shopId,
      installationId: STORE_INSTALLATION_ID,
      appClientId: client,
    }));
    globalThis.fetch = async (url, init) => {
      const address = String(url);
      const { query, variables } = JSON.parse(String(init?.body));
      const enrolled = lifecycle(query, variables);
      if (enrolled) return enrolled;
      if (address.startsWith('https://partners.shopify.com/')) {
        partnerReads++;
        assert.match(query, /^query ActiveSubscription/);
        if (providerMode === 'ended') return Response.json({ data: { activeSubscription: null } });
        const active = providerMode !== 'ended';
        const planHandle = providerMode === 'unrecognized' ? 'plan.unknown' : 'plan.m5';
        return Response.json({
          data: {
            activeSubscription: {
              app: { id: appId },
              shop: { id: shopId },
              billingPeriod: 'EVERY_30_DAYS',
              cancelAtEndOfCycle: providerMode === 'cancelled',
              trialEndsAt: null,
              currentBillingCycle: { startTime: '2026-09-01T00:00:00Z', endTime: '2026-10-01T00:00:00Z' },
              items: [
                {
                  handle: planHandle,
                  price: { __typename: 'FlatRatePrice', active, currency: 'USD', amount: '29.00' },
                  discount: null,
                  usage: null,
                },
                ...(unexpectedUsageItem
                  ? [
                      {
                        handle: 'meter.m5',
                        price: {
                          __typename: 'TieredPrice',
                          active,
                          currency: 'USD',
                          tiersMode: 'GRADUATED',
                          tiers: [{ upTo: null, amountPerUnit: '0.00', amount: '0.00' }],
                        },
                        discount: null,
                        usage: { quantity: 0, cost: { amount: '0.00', currencyCode: 'USD' } },
                      },
                    ]
                  : []),
              ],
              pendingUpdate:
                providerMode === 'pending'
                  ? { billingPeriod: 'EVERY_30_DAYS', items: [{ handle: 'plan.future' }] }
                  : null,
            },
          },
        });
      }
      assert.equal(address, `https://${shop}/admin/api/2026-10/graphql.json`);
      if (down) return new Response('unavailable', { status: 503 });
      // A publish that provisions signing must adopt the signing exchange's grant, not reuse its revoked one.
      if (
        new Headers(required(init).headers).get('x-shopify-access-token') !== `synthetic-online-grant-${sdkExchanges}`
      )
        return new Response('revoked', { status: 401 });
      if (/^mutation\b/.test(query)) {
        if (query.includes('InsigniaSet')) {
          down = ++fieldWrites === stopAtWrite;
          if (down) return new Response('unavailable', { status: 503 });
          const input = variables.metafields[0];
          const field = {
            owner: { id: input.ownerId },
            namespace: `app--${PRODUCTION.app.appId}`,
            key: input.key,
            type: input.type,
            value: input.value,
            compareDigest: '1'.repeat(64),
          };
          if (input.ownerId === shopId) publicConfig = input.value;
          else productFields.set(input.key, field);
          return Response.json({ data: { metafieldsSet: { userErrors: [], metafields: [field] } } });
        }
        throw new Error('Synthetic store refuses Function changes');
      }
      if (query.includes('M5001StaffInstallation'))
        return Response.json({
          data: {
            shop: { id: shopId, myshopifyDomain: shop, ianaTimezone: 'America/New_York' },
            currentAppInstallation: {
              id: STORE_INSTALLATION_ID,
              accessScopes: ['read_products', 'write_products', 'read_cart_transforms', 'read_validations'].map(
                (handle) => ({ handle }),
              ),
            },
          },
        });
      // #713: draft save and create read only the product identity and shop currency.
      if (query.includes('M5001ProductIdentity'))
        return Response.json({ data: { product: { id: productId }, shop: { currencyCode: 'USD' } } });
      if (query.includes('M5001Product'))
        return Response.json({
          data: {
            product: {
              id: productId,
              title: 'Synthetic shirt',
              status: 'ACTIVE',
              featuredMedia: null,
              variants: { nodes: [], pageInfo: { hasNextPage: false } },
            },
          },
        });
      if (query.includes('M5001ShopCurrency')) return Response.json({ data: { shop: { currencyCode: 'USD' } } });
      if (query.includes('InsigniaReadPublicConfig'))
        return Response.json({
          data: {
            shop: {
              id: shopId,
              field:
                publicConfig === null
                  ? null
                  : {
                      owner: { id: shopId },
                      namespace: `app--${PRODUCTION.app.appId}`,
                      key: 'insignia_public_config_v2',
                      type: 'json',
                      value: publicConfig,
                      compareDigest: '1'.repeat(64),
                    },
            },
          },
        });
      if (query.includes('InsigniaOwnedFunctions')) {
        functionReads++;
        return Response.json({ data: store });
      }
      if (query.includes('InsigniaReadRegistration') || query.includes('InsigniaReadPolicy'))
        return Response.json({
          data: {
            node: {
              __typename: 'Product',
              id: productId,
              field:
                productFields.get(
                  query.includes('InsigniaReadRegistration') ? 'insignia_registration_v2' : 'insignia_policy_v2',
                ) ?? null,
            },
          },
        });
      throw new Error('Unexpected synthetic Admin document');
    };
    const policy = {
      policyVersion: 'synthetic-v1',
      maxAgeMs: 300000,
      plans: [
        {
          planHandle: 'plan.m5',
          billing: 'recurring-only',
          policyId: 'synthetic-plan',
          features: ['base', 'required', 'logo', 'options', 'pricing'],
        },
      ],
    };
    const features = {
      base: 'base',
      required: 'required',
      logoLater: 'logo',
      options: 'options',
      pricing: 'pricing',
    };
    const compose = () =>
      createProductionAdminServices(
        {
          DATABASE_URL: fixtureDatabase,
          SHOPIFY_CLIENT_ID: client,
          SHOPIFY_CLIENT_SECRET: secret,
          APP_URL: origin,
          INSIGNIA_SHOPIFY_APP_ID: PRODUCTION.app.appId,
          INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
          INSIGNIA_PARTNER_ORGANIZATION_ID: '12345',
          INSIGNIA_PARTNER_ACCESS_TOKEN: 'synthetic-partner-grant',
          INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify(policy),
          INSIGNIA_M5_FEATURES_JSON: JSON.stringify(features),
          INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED: '1',
          ARTWORK_STORAGE_PROFILE: previewProfile,
          ARTWORK_R2_ENDPOINT: 'http://127.0.0.1:1',
          ARTWORK_R2_BUCKET: 'synthetic-previews',
          ARTWORK_R2_PREFIX: 'synthetic',
        },
        runtimePool ?? pool,
        () => new Date(entitlementNow),
        undefined,
        signingConfiguration,
        createSignerClient(signerSocket ? { socketPath: signerSocket } : {}),
      );
    let services = compose();
    const actor = await services.authenticate(
      new Request(`${origin}/api/admin/products`, {
        headers: { Authorization: `Bearer ${staffToken(shop)}` },
      }),
    );
    assert.ok(actor?.canEdit && actor.tenantShopId === tenantId);
    const created = await services.configs.create(actor, productId, 'composition-create');
    assert.equal(created.kind, 'created');
    const saved = await services.configs.save(actor, productId, {
      configId: created.configId,
      draftVersion: '1',
      draft: validDraft(),
      idempotencyKey: 'composition-save',
    });
    assert.equal(saved.kind, 'saved');
    async function prepareCapturedPreviews(draftVersion: string, idempotencyKey: string) {
      await captureSyntheticPublicationPreviews(core, actor, { productId, draft: validDraft() }, (imageRevisionId) => {
        const hex = createHash('sha256')
          .update(
            JSON.stringify([
              'merchant-preview-v1',
              tenantId,
              '1',
              created.configId,
              draftVersion,
              idempotencyKey,
              '555',
              imageRevisionId,
            ]),
          )
          .digest('hex')
          .slice(0, 32);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      });
    }
    // This suite exercises store and signing composition, reusing explicitly captured synthetic preview facts.
    await prepareCapturedPreviews(saved.draftVersion, 'composition-publish');
    // Recurring-only entitlement rejects an unexpected provider usage item.
    unexpectedUsageItem = true;
    const meteredRead = await services.configs.read(actor, productId);
    assert.equal(meteredRead.config.publishEligibility.allowed, false, 'an added meter denies Lean publication');
    unexpectedUsageItem = false;
    for (const [mode, allowed] of [
      ['current', true],
      ['pending', true],
      ['cancelled', true],
      ['ended', false],
      ['unrecognized', false],
    ] as const) {
      providerMode = mode;
      const read = await services.configs.read(actor, productId);
      assert.equal(read.config.publishEligibility.allowed, allowed, mode);
    }
    providerMode = 'cancelled';
    for (const [instant, allowed] of [
      ['2026-09-30T23:59:59.999Z', true],
      ['2026-10-01T00:00:00.000Z', false],
      ['2026-10-01T00:00:00.001Z', false],
    ] as const) {
      await t.test(`scheduled cancellation boundary ${instant}: allowed=${allowed}`, async () => {
        entitlementNow = instant;
        const read = await services.configs.read(actor, productId);
        assert.equal(read.config.publishEligibility.allowed, allowed);
      });
    }
    entitlementNow = '2026-09-30T23:59:59.999Z';
    providerMode = 'current';
    const publish = (key: string, draftVersion: string) =>
      handleAdminRequest(
        new Request(`${origin}/api/admin/products/555/config`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${staffToken(shop)}`,
            Origin: origin,
            'Content-Type': 'application/json',
            'Idempotency-Key': key,
          },
          body: JSON.stringify({ action: 'publish', configId: created.configId, draftVersion }),
        }),
        services,
        { kind: 'config', productId },
      );
    const keys = async () =>
      (await pool.query('SELECT state FROM signing_keys WHERE shop_id=$1', [tenantId])).rows.map((row) => row.state);
    const effective = async () =>
      required(await core.configs.getConfig(tenantId, created.configId)).effectiveRevisionId;

    for (const [name, change] of STORE_MISMATCHES)
      await t.test(`a store with ${name} publishes nothing`, async () => {
        store = good();
        change(store);
        assert.equal((await publish('composition-publish', saved.draftVersion)).status, 422);
        assert.equal(fieldWrites, 0);
        assert.deepEqual(await keys(), []);
        assert.equal(await core.configs.getCurrentPublication(tenantId, created.configId), null);
      });

    store = good();
    const answers = await Promise.all([
      publish('composition-publish', saved.draftVersion),
      publish('composition-publish', saved.draftVersion),
    ]);
    const [published, twin] = await Promise.all(
      answers.map(async (answer) => {
        assert.equal(answer.status, 202, await answer.clone().text());
        return answer.json();
      }),
    );
    assert.equal(published.state, 'ACTIVE');
    assert.equal(twin.revisionId, published.revisionId);
    assert.equal(await effective(), published.revisionId);
    assert.deepEqual(await keys(), ['active']);
    assert.equal(fieldWrites, 4);
    assert.ok(partnerReads >= 7);

    // Without the owner's signing plan a later publish uses the key it finds, and one look at the store.
    signingConfiguration = undefined;
    services = compose();
    assert.equal(services.signingOwner, undefined);
    const currentActor = await services.authenticate(
      new Request(`${origin}/api/admin/products`, { headers: { Authorization: `Bearer ${staffToken(shop)}` } }),
    );
    const nextDraft = await services.configs.save(currentActor, productId, {
      configId: created.configId,
      draftVersion: saved.draftVersion,
      draft: validDraft(),
      idempotencyKey: 'composition-save-next',
    });
    assert.equal(nextDraft.kind, 'saved');
    await prepareCapturedPreviews(nextDraft.draftVersion, 'composition-publish-next');
    functionReads = 0;
    const next = await (await publish('composition-publish-next', nextDraft.draftVersion)).json();
    assert.equal(next.state, 'ACTIVE');
    assert.notEqual(next.revisionId, published.revisionId);
    assert.equal(await effective(), next.revisionId);
    assert.equal(functionReads, 1);
    assert.deepEqual(await keys(), ['active']);

    const lastDraft = await services.configs.save(currentActor, productId, {
      configId: created.configId,
      draftVersion: nextDraft.draftVersion,
      draft: validDraft(),
      idempotencyKey: 'composition-save-last',
    });
    await prepareCapturedPreviews(lastDraft.draftVersion, 'composition-publish-last');
    stopAtWrite = fieldWrites + 2;
    const interrupted = await publish('composition-publish-last', lastDraft.draftVersion);
    assert.equal(interrupted.status, 503);
    down = false;
    const written = fieldWrites;
    for (const [name, change] of STORE_MISMATCHES)
      await t.test(`continuing a stopped publish in a store with ${name} is refused, not failed`, async () => {
        store = good();
        change(store);
        const refused = await publish('composition-publish-last', lastDraft.draftVersion);
        assert.equal(refused.status, 422);
        const { code, noEffect } = await refused.json();
        assert.deepEqual([code, noEffect], ['PUBLICATION_UNAVAILABLE', undefined]);
        assert.equal(fieldWrites, written);
      });
    store = good();
    const continued = await (await publish('composition-publish-last', lastDraft.draftVersion)).json();
    assert.equal(continued.state, 'ACTIVE');
    assert.equal(await effective(), continued.revisionId);
  } finally {
    globalThis.fetch = oldFetch;
    setAbstractFetchFunc(oldSdkFetch);
    await runtimePool?.end();
    await closeSigner?.();
    await signerStore?.close();
    if (ownerDirectory) await rm(ownerDirectory, { recursive: true, force: true });
    if (previewDirectory) await rm(previewDirectory, { recursive: true, force: true });
    await pool.query(`DROP OWNED BY ${role}`).catch(() => {});
    await pool.query(`DROP ROLE ${role}`).catch(() => {});
    await pool.end();
    await isolated.close();
  }
});
