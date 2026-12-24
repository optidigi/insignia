import type { DurableCore } from '@insignia/database';

type Remote = Parameters<DurableCore['productionPublications']['create']>[0]['remote'];
type Observed = NonNullable<Awaited<ReturnType<Remote['read']>>>;

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { CONFIG_DRAFT_STORAGE_VERSION, createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { createProductionConfigService, required } from './support/fixtures.mts';
import { captureSyntheticPublicationPreviews } from './support/publication-previews.mts';
import { createSyntheticActivation } from './support/synthetic-activation.mts';

const database = process.env.DATABASE_URL;
const productId = 'gid://shopify/Product/555';
const appId = '123456789';
function observed(target: Parameters<Remote['read']>[0], value: string): Observed {
  return {
    ownerId: target.field === 'public_config' ? target.shopifyShopId : required(target.productId),
    namespace: `app--${appId}`,
    key:
      target.field === 'public_config'
        ? 'insignia_public_config_v2'
        : target.field === 'registration'
          ? 'insignia_registration_v2'
          : 'insignia_policy_v2',
    type: target.field === 'public_config' ? 'json' : 'single_line_text_field',
    value,
    compareDigest: createHash('sha256').update(value).digest('hex'),
  };
}
function draft() {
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
      // Explicit synthetic production dimensions, independent of preview pixel geometry.
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 80, height: 60 } }],
    },
  };
}
async function run(mode: string) {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const actor = {
    shop,
    shopId: `gid://shopify/Shop/${shopifyShopId}`,
    tenantShopId: shopId,
    installationGeneration: '1',
    installationId: 'gid://shopify/AppInstallation/123',
    staffId: 'staff-1',
    sessionId: 'session-1',
    expiresAtMs: Date.now() + 60000,
    canRead: true,
    canEdit: true,
  };
  const fields = new Map<string, Observed>();
  let readPublic = 0;
  let remoteWrites = 0;
  let eligible = true;
  let preparations = 0;
  let draftPreparations = 0;
  let captures = 0;
  const remote: Remote = {
    async read(target) {
      if (target.field === 'public_config') readPublic++;
      if (mode === 'conflict' && target.field === 'public_config' && readPublic > 1)
        return observed(target, '{"foreign":"value"}');
      return fields.get(target.field) ?? null;
    },
    async set(target) {
      remoteWrites++;
      if (mode === 'hold') throw { kind: 'ambiguous_write' };
      const current = fields.get(target.field);
      assert.equal(current?.compareDigest ?? null, target.compareDigest);
      const result = observed(target, target.value);
      fields.set(target.field, result);
      return { observed: result };
    },
  };
  const activation = createSyntheticActivation({ core, appId, remote, shopId, shopifyShopId, productId });
  const free = mode === 'free-stale' || mode === 'free-rechosen';
  const publication =
    mode === 'pending' || free ? core.productionPublications.create({ appId, remote }) : activation.publications;
  const service = createProductionConfigService({
    core,
    catalog: {
      async get(_actor, id) {
        return id === productId
          ? { id, title: 'Synthetic shirt', status: 'ACTIVE', imageUrl: null, variants: [] }
          : null;
      },
      async shopCurrency() {
        return 'USD';
      },
    },
    async eligibility() {
      // #945: Free, with the chosen product 999 deleted in Shopify.
      if (free) return { allowed: true, reason: null, places: 1, goneProducts: ['999'] };
      return { allowed: eligible, reason: eligible ? null : 'Synthetic feature revoked' };
    },
    prepareDraft(staff) {
      assert.equal(staff, actor);
      draftPreparations++;
      // A failing start never changes the draft write's outcome (spec §6.2).
      if (mode === 'setup-waiting') throw new Error('Synthetic Function setup failure');
      return mode === 'hold' ? Promise.reject(new Error('Synthetic Function setup failure')) : Promise.resolve();
    },
    async preparePublication() {
      preparations++;
      if (mode === 'store-interrupted')
        return {
          ready: false,
          reason: 'Setup interrupted',
          code: 'STORE_SETUP_INTERRUPTED' as const,
        };
      if (mode === 'store-preparing')
        return {
          ready: false,
          reason: 'Store getting ready',
          code: 'STORE_PREPARING' as const,
          readyAt: '2026-12-13T17:14:27.000Z',
        };
      return {
        ready: mode !== 'setup-waiting',
        reason: mode === 'setup-waiting' ? 'Publication preparation unavailable' : null,
      };
    },
    async capturePublicationPreviews(staff, captured) {
      captures++;
      assert.equal(staff, actor);
      assert.equal(captured.productId, productId);
      assert.equal(captured.draftVersion, '2');
      assert.deepEqual(captured.draft, draft());
      // #945: another staff member chooses a live product after the decision, before the command.
      if (mode === 'free-rechosen')
        await core.transactions.run(async (tx) => {
          const scope = { shopId, installationGeneration: '1' };
          await core.configs.createConfig(tx, {
            shopId,
            configId: randomUUID(),
            externalProductId: '888',
            draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
            draftValue: draft(),
          });
          const { version } = await core.includedProducts.upcoming(scope, 1);
          assert.equal(await core.includedProducts.choose(tx, scope, 1, ['888'], version), 'chosen');
        });
      // A separate real transaction must be able to lock the tenant/config while
      // this hook runs. Capture must not hold the publication command's locks.
      await core.transactions.run(async (tx) => {
        await core.tenants.lockActiveAuthorizationScope(tx, {
          shopId,
          installationGeneration: actor.installationGeneration,
        });
        const row = await core.configs.getConfigForUpdate(tx, shopId, captured.configId);
        assert.equal(required(row).draftVersion, captured.draftVersion);
      });
      return captureSyntheticPublicationPreviews(core, staff, captured);
    },
    publication() {
      return publication;
    },
  });
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: shop,
        shopifyShopId,
        externalInstallationId: actor.installationId,
      }),
    );
    const keys = new Pool({ connectionString: database });
    try {
      const identity = await keys.query(
        'SELECT authorization_generation FROM installation_generations WHERE shop_id=$1 AND generation=1',
        [shopId],
      );
      const pair = generateKeyPairSync('ed25519');
      const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
      await keys.query(
        'INSERT INTO signing_keys (shop_id,installation_generation,authorization_generation,key_id,public_key,public_key_fingerprint,private_envelope,wrapping_key_id,state,first_valid_day,last_valid_day) VALUES ($1,1,$2,7,$3,$4,$5,$6,$7,20000,21000)',
        [
          shopId,
          identity.rows[0].authorization_generation,
          publicKey,
          createHash('sha256').update(publicKey).digest('hex'),
          { v: 1 },
          'synthetic',
          'pending',
        ],
      );
    } finally {
      await keys.end();
    }
    const created = await service.create(actor, productId, `create-${mode}`);
    assert.equal(created.kind, 'created');
    assert.equal(draftPreparations, 1, 'The first draft write starts the new-store Function wait');
    if (mode === 'invalid-default') {
      const rejected = await service.publish(actor, productId, {
        configId: created.configId,
        draftVersion: '1',
        idempotencyKey: 'publish-invalid-default',
      });
      assert.equal(rejected.kind, 'invalid');
      assert.equal(preparations, 0, 'An incomplete default draft cannot consume internal preparation');
      assert.equal(captures, 0);
      assert.equal(await core.configs.getCurrentPublication(shopId, created.configId), null);
      assert.equal(remoteWrites, 0);
      return;
    }
    const saved = await service.save(actor, productId, {
      configId: created.configId,
      draftVersion: '1',
      draft: draft(),
      idempotencyKey: `save-${mode}`,
    });
    assert.equal(saved.kind, 'saved');
    const staleSetup = async () => {
      const rows = new Pool({ connectionString: database });
      try {
        return (
          await rows.query(
            'SELECT draft_version::text,updated_at,shopify_deleted_at FROM product_configs WHERE shop_id=$1 AND external_product_id=$2',
            [shopId, '999'],
          )
        ).rows[0];
      } finally {
        await rows.end();
      }
    };
    if (free) {
      await core.transactions.run((tx) =>
        core.includedProducts.take(tx, { shopId, installationGeneration: '1' }, 1, '999'),
      );
      // The deleted Free product still has its stored setup.
      await core.transactions.run((tx) =>
        core.configs.createConfig(tx, {
          shopId,
          configId: randomUUID(),
          externalProductId: '999',
          draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
          draftValue: draft(),
        }),
      );
    }
    const staleBefore = free ? await staleSetup() : undefined;
    assert.equal(draftPreparations, 2, 'Each saved draft asks; the composition reads Shopify only until deployed');
    await service.read(actor, productId);
    assert.equal(draftPreparations, 2, 'A read never starts Function setup');
    assert.equal(preparations, 0, 'Create, save and status reads never prepare signing');
    const published = await service.publish(actor, productId, {
      configId: created.configId,
      draftVersion: saved.draftVersion,
      idempotencyKey: `publish-${mode}`,
    });
    if (mode === 'setup-waiting' || mode === 'store-preparing' || mode === 'store-interrupted') {
      // A refused preparation is a coded rejection with no effect, never an access denial. A new store whose
      // Functions do not block yet has its own code, so the admin shows it as getting ready (spec §6.2).
      assert.equal(published.kind, 'invalid');
      assert.equal(
        published.kind === 'invalid' && published.code,
        mode === 'setup-waiting'
          ? 'PUBLICATION_UNAVAILABLE'
          : mode === 'store-interrupted'
            ? 'STORE_SETUP_INTERRUPTED'
            : 'STORE_PREPARING',
      );
      // The admin tells the merchant when they can publish again.
      assert.equal(
        published.kind === 'invalid' && published.readyAt,
        mode === 'store-preparing' ? '2026-12-13T17:14:27.000Z' : undefined,
      );
      assert.equal(published.kind === 'invalid' && published.noEffect, true);
      assert.equal(preparations, 1);
      assert.equal(
        captures,
        1,
        'Complete previews are captured before signing preparation, without committing an intent',
      );
      assert.equal(await core.configs.getCurrentPublication(shopId, created.configId), null);
      assert.equal(remoteWrites, 0);
      return;
    }
    if (mode === 'free-rechosen') {
      // The decision named 999 as stale, but the choice is now a live product: the slot stays held.
      assert.equal(published.kind, 'invalid');
      assert.equal(published.kind === 'invalid' && published.code, 'FREE_PRODUCT_TAKEN');
      assert.equal(published.kind === 'invalid' && published.noEffect, true);
      assert.deepEqual((await core.includedProducts.read({ shopId, installationGeneration: '1' }, 1)).productIds, [
        '888',
      ]);
      assert.equal(await core.configs.getCurrentPublication(shopId, created.configId), null);
      assert.equal(remoteWrites, 0);
      // A refused publish writes nothing, so the deleted product's setup is not marked either.
      assert.equal(required(await staleSetup()).shopify_deleted_at, null);
      return;
    }
    assert.equal(published.kind, 'accepted');
    assert.equal(preparations, 1);
    assert.equal(captures, 1);
    if (mode === 'free-stale') {
      // The publish replaced the deleted Free product with this one ...
      assert.deepEqual((await core.includedProducts.read({ shopId, installationGeneration: '1' }, 1)).productIds, [
        '555',
      ]);
      // ... and marked that product's setup as deleted in Shopify, leaving its draft alone.
      const staleAfter = required(await staleSetup());
      assert.ok(staleAfter.shopify_deleted_at instanceof Date);
      assert.deepEqual(
        [staleAfter.draft_version, staleAfter.updated_at],
        [required(staleBefore).draft_version, required(staleBefore).updated_at],
      );
      assert.equal(await core.configs.isShopifyDeleted(shopId, '999'), true);
      return;
    }
    assert.ok(await core.configs.getRevisionGeometry(shopId, published.revisionId));
    if (mode !== 'pending') {
      const identity = { shopId, configId: created.configId, operationId: published.revisionId };
      assert.equal(remoteWrites, 0, 'First publication must wait for its owned hold');
      assert.equal((await activation.advance(identity)).kind, 'WAITING_HOLD');
      assert.equal((await activation.advance(identity)).kind, 'HELD');
      const held = required(await activation.read(identity));
      const hold = required(held.state.hold);
      assert.ok(hold.version === 'm5-availability-hold-v3');
      assert.equal(hold.operationId, published.revisionId);
      assert.equal(required(hold.held).productId, productId);
      assert.equal(required(hold.held).state, 'unavailable');
      const resumed = await service.publish(actor, productId, {
        configId: created.configId,
        draftVersion: saved.draftVersion,
        idempotencyKey: `publish-${mode}`,
      });
      assert.equal(resumed.kind, 'accepted');
      assert.equal(resumed.revisionId, published.revisionId);
    }
    if (mode === 'ready') {
      let phase: string | undefined;
      for (let attempt = 0; attempt < 6; attempt++) {
        const progress = await publication.advance(shopId, created.configId, published.revisionId);
        phase = progress.phase;
        if (phase === 'activation-pending') break;
      }
      assert.equal(phase, 'activation-pending');
      const view = await service.read(actor, productId);
      assert.equal(required(view.config).publication.state, 'HELD_ACTIVATION_PENDING');
      assert.equal(required(view.config).publication.functionReadiness, 'ACTIVATION_PENDING');
      assert.equal(required(view.config).publication.activeRevisionId, null);
    } else if (mode === 'conflict') {
      assert.equal((await publication.advance(shopId, created.configId, published.revisionId)).kind, 'CONFLICT');
      assert.equal(required((await service.read(actor, productId)).config).publication.state, 'CONFLICT');
    } else if (mode === 'pending') {
      assert.equal(required((await service.read(actor, productId)).config).publication.state, 'PUBLISH_REQUESTED');
      assert.equal(remoteWrites, 0, 'Missing admission must block every remote mutation');
    } else {
      await publication.advance(shopId, created.configId, published.revisionId);
      await publication.advance(shopId, created.configId, published.revisionId);
      assert.equal(required((await service.read(actor, productId)).config).publication.state, 'OPERATOR_HOLD');
    }
    const beforeReplayWrites = remoteWrites;
    eligible = false;
    const replay = await service.publish(actor, productId, {
      configId: created.configId,
      draftVersion: saved.draftVersion,
      idempotencyKey: `publish-${mode}`,
    });
    assert.equal(replay.kind, mode === 'pending' ? 'invalid' : 'accepted');
    assert.equal(remoteWrites, beforeReplayWrites, 'Revoked entitlement replay must not write remotely');
    assert.equal(preparations, 1, 'Immutable-request replay does not repeat preparation');
    assert.equal(captures, 1, 'Immutable-request replay does not recapture images');
  } finally {
    await core.close();
  }
}
test('actual M4 prepare/advance over immutable M5 revision reports ready, conflict and hold truthfully', {
  skip: !database,
  timeout: 30000,
}, async () => {
  for (const mode of ['ready', 'conflict', 'hold', 'pending']) await run(mode);
});

test('publication waits for internal signing preparation before durable intent or provider writes', {
  skip: !database,
  timeout: 30000,
}, async () => {
  await run('setup-waiting');
  await run('store-preparing');
  await run('store-interrupted');
});

test('#945: a publish on Free replaces a chosen product deleted in Shopify, unless the choice changed', {
  skip: !database,
  timeout: 30000,
}, async () => {
  await run('free-stale');
  await run('free-rechosen');
});

test('incomplete default draft never initiates internal signing preparation', { skip: !database }, async () => {
  await run('invalid-default');
});
