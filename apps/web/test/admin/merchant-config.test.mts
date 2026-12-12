import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MerchantDraftSchema, PublishedConfigSchema } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import {
  CONFIG_DRAFT_STORAGE_VERSION,
  createDurableCore,
  PublicationAnchorConflictError,
  sha256CanonicalJson,
} from '@insignia/database';
import type { CatalogProductIdentity } from '@insignia/shopify';
import { Pool } from 'pg';
import { handleAdminRequest } from '../../src/server/admin/http.ts';
import { createMerchantConfigService } from '../../src/server/merchant-config.ts';
import { SelectedEditPermissionError, SelectedSetupAuthorityError } from '../../src/server/selected-product.ts';
import { fixtureCore } from './support/durable-core.mts';
import {
  adminServices,
  configRecord,
  createProductionConfigService,
  fixtureTransaction,
  record,
  required,
  unexpected,
} from './support/fixtures.mts';
import { type FixtureDraft, readConfig, readGeometry } from './support/merchant-draft.mts';
import { captureSyntheticPublicationPreviews } from './support/publication-previews.mts';

const database = process.env.DATABASE_URL;
const productA = 'gid://shopify/Product/111';
const productB = 'gid://shopify/Product/222';
const productC = 'gid://shopify/Product/333';
const productD = 'gid://shopify/Product/444';
const sharedId = 's'.repeat(128);
function baseDraft(): FixtureDraft {
  return {
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency: 'USD',
    methods: [{ id: sharedId }],
    placements: [{ id: sharedId, allowedMethodIds: [sharedId], allowedStepIds: [sharedId], logoLaterAllowed: true }],
    productionOptions: [
      { id: sharedId, allowedValueIds: [sharedId] },
      { id: 'second-option', allowedValueIds: [sharedId] },
    ],
    pricingRules: [],
    labels: {
      methods: { [sharedId]: 'Screen print' },
      placements: { [sharedId]: 'Front chest' },
      steps: { [sharedId]: 'Small' },
      views: { 'front-view': 'Front image' },
      options: { [sharedId]: 'Thread color', 'second-option': 'Ink color' },
      values: { [sharedId]: { [sharedId]: 'Navy thread' }, 'second-option': { [sharedId]: 'Navy ink' } },
    },
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front-view',
          image: { revisionId: 'product_111', width: 800, height: 1000 },
          variantImages: [{ variantId: 'variant_11', image: { revisionId: 'variant_11', width: 700, height: 900 } }],
          placements: [
            {
              id: sharedId,
              rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.3 },
              variantOverrides: [
                { variantId: 'variant_11', rect: { centerX: 0.4, centerY: 0.4, width: 0.2, height: 0.2 } },
              ],
            },
          ],
        },
      ],
      // Explicit synthetic production dimensions, independent of preview pixel geometry.
      steps: [{ id: sharedId, widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 75 } }],
    },
  };
}
function item(id: string) {
  return { id, title: 'Synthetic garment', status: 'ACTIVE', imageUrl: null, variants: [] };
}
function actor(shopId: string, shop: string, shopifyShopId: string) {
  return {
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
}
test('overlapping distinct-key M5 creates serialize before the command FK lock upgrade', {
  skip: !database,
  timeout: 15000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const staff = actor(shopId, shop, shopifyShopId);
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: shop,
        shopifyShopId,
        externalInstallationId: staff.installationId,
      }),
    );
    let arrivals = 0;
    let release: (() => void) | undefined;
    const bothReserved = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delayed: DurableCore = {
      ...core,
      commands: {
        ...core.commands,
        async reserve(tx, identity) {
          const result = await core.commands.reserve(tx, identity);
          if (++arrivals === 2) required(release)();
          // Bound a pause after reservation. The correct tenant-first path serializes
          // before the second reservation, so this gate must also release by time.
          await Promise.race([bothReserved, new Promise((resolve) => setTimeout(resolve, 100))]);
          return result;
        },
      },
    };
    const service = createProductionConfigService({
      core: delayed,
      catalog: { get: async (_actor, id) => (id === productA ? item(id) : null), shopCurrency: async () => 'USD' },
      eligibility: async () => ({ allowed: false, reason: 'Synthetic' }),
      publication: () => {
        throw new Error('create must not publish');
      },
    });
    const results = await Promise.all([
      service.create(staff, productA, 'overlap-one'),
      service.create(staff, productA, 'overlap-two'),
    ]);
    assert.deepEqual(results.map((result) => result.kind).sort(), ['conflict', 'created']);
    const created = results.find((result) => result.kind === 'created');
    assert.equal(required(await core.configs.getByProduct(shopId, '111')).configId, required(created).configId);
    assert.equal(required((await service.read(staff, productA)).config).draftVersion, '1');
  } finally {
    await core.close();
  }
});
test('currency precision rejects invalid saved and legacy publication amounts without rounding or durable intent', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    for (const [currency, valid, invalid] of [
      ['USD', '1.23', '1.230'],
      ['EUR', '1.23', '1.230'],
      ['GBP', '1.23', '1.230'],
    ] as const) {
      const shopId = randomUUID();
      const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
      const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
      const staff = actor(shopId, shop, shopifyShopId);
      await core.transactions.run((tx) =>
        core.tenants.createShop(tx, {
          shopId,
          shopDomain: shop,
          shopifyShopId,
          externalInstallationId: staff.installationId,
        }),
      );
      let prepares = 0;
      const service = createProductionConfigService({
        core,
        catalog: { get: async (_actor, id) => (id === productA ? item(id) : null), shopCurrency: async () => currency },
        eligibility: async () => ({ allowed: true, reason: null }),
        publication: () => ({
          prepare: async () => {
            prepares++;
            throw new Error('invalid draft must not prepare');
          },
          advance: async () => {
            throw new Error('invalid draft must not advance');
          },
        }),
      });
      const created = await service.create(staff, productA, 'create-money');
      assert.equal(created.kind, 'created');
      const draft = {
        ...baseDraft(),
        shopCurrency: String(currency),
        pricingRules: [
          {
            id: 'lean-unit',
            role: 'unit' as const,
            scope: { kind: 'step' as const, placementId: sharedId, methodId: sharedId, stepId: sharedId },
            rate: {
              kind: 'fixed' as const,
              amount: {
                shopDecimal: String(valid),
                presentmentOverrides: [] as { currency: string; decimal: string }[],
              },
            },
          },
        ],
      };
      const saved = await service.save(staff, productA, {
        configId: created.configId,
        draftVersion: '1',
        draft,
        idempotencyKey: 'valid-money',
      });
      assert.deepEqual(saved, { kind: 'saved', draftVersion: '2' });
      const badCases = [];
      const fixed = structuredClone(draft);
      required(fixed.pricingRules[0]).rate.amount.shopDecimal = invalid;
      badCases.push(fixed);
      for (const [overrideCurrency, decimal] of [
        ['USD', '1.230'],
        ['JPY', '1.0'],
        ['ZZZ', '0'],
      ] as const) {
        if (overrideCurrency === currency) continue;
        const override = structuredClone(draft);
        required(override.pricingRules[0]).rate.amount.presentmentOverrides = [{ currency: overrideCurrency, decimal }];
        badCases.push(override);
      }
      const tiers: FixtureDraft = structuredClone(draft);
      tiers.pricingRules = [
        {
          id: 'tier',
          role: 'unit',
          scope: { kind: 'placement', placementId: sharedId },
          rate: {
            kind: 'allUnits',
            tiers: [
              { minQuantity: 1, amount: { shopDecimal: '0', presentmentOverrides: [] } },
              { minQuantity: 100, amount: { shopDecimal: `-${invalid}`, presentmentOverrides: [] } },
            ],
          },
        },
      ];
      badCases.push(tiers);
      for (const [index, bad] of badCases.entries()) {
        const invalid = await service.save(staff, productA, {
          configId: created.configId,
          draftVersion: '2',
          draft: bad,
          idempotencyKey: `invalid-money-${index}`,
        });
        assert.equal(invalid.kind, 'invalid', `${currency} case ${index}`);
        assert.ok(required(invalid.validationIssues).some((issue) => issue.path.startsWith('pricingRules')));
      }
      assert.equal(required(await core.configs.getConfig(shopId, created.configId)).draftVersion, '2');
      // A draft written before the precision guard must also fail at the public publish command.
      const legacy = structuredClone(draft);
      required(legacy.pricingRules[0]).rate.amount.presentmentOverrides = [{ currency: 'JPY', decimal: '0.000' }];
      if (String(currency) === 'JPY')
        required(legacy.pricingRules[0]).rate.amount.presentmentOverrides = [{ currency: 'USD', decimal: '0.000' }];
      await core.transactions.run((tx) =>
        core.configs.updateDraft(tx, {
          shopId,
          configId: created.configId,
          expectedVersion: '2',
          schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
          draftValue: legacy,
        }),
      );
      assert.equal(required((await service.read(staff, productA)).config).publishEligibility.allowed, false);
      assert.equal(
        (
          await service.publish(staff, productA, {
            configId: created.configId,
            draftVersion: '3',
            idempotencyKey: 'publish-invalid-money',
          })
        ).kind,
        'invalid',
      );
      assert.equal(await core.configs.getCurrentPublication(shopId, created.configId), null);
      assert.equal(prepares, 0);
    }
  } finally {
    await core.close();
  }
});
test('durable editor CAS, exact-key replay, independent products, immutable geometry, and reinstall fence', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const staff = actor(shopId, shop, shopifyShopId);
  await core.transactions.run((tx) =>
    core.tenants.createShop(tx, {
      shopId,
      shopDomain: shop,
      shopifyShopId,
      externalInstallationId: staff.installationId,
    }),
  );
  let paused = false;
  let failPrepareOnce = false;
  let currentCurrency = 'USD';
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = createProductionConfigService({
    core,
    catalog: {
      async get(_actor, id) {
        if (paused) {
          required(entered)();
          await gate;
        }
        return [productA, productB, productC, productD].includes(id) ? item(id) : null;
      },
      async shopCurrency() {
        return currentCurrency;
      },
    },
    async eligibility() {
      return { allowed: true, reason: null };
    },
    capturePublicationPreviews: (actor, input) => captureSyntheticPublicationPreviews(core, actor, input),
    publication() {
      return {
        async prepare(input) {
          if (failPrepareOnce) {
            failPrepareOnce = false;
            throw new Error('synthetic crash after immutable intent commit');
          }
          return { operationId: input.operationId, phase: 'prepared' };
        },
        async advance() {
          return { kind: 'REMOTE_READY_ACTIVATION_PENDING', phase: 'activation-pending' };
        },
      };
    },
  });
  try {
    const created = await service.create(staff, productA, 'create-key-01');
    assert.equal(created.kind, 'created');
    assert.deepEqual(await service.create(staff, productA, 'create-key-01'), created);
    assert.equal((await service.create(staff, productA, 'create-key-02')).kind, 'conflict');
    const concurrent = await Promise.all([
      service.create(staff, productD, 'create-concurrent-01'),
      service.create(staff, productD, 'create-concurrent-02'),
    ]);
    assert.deepEqual(concurrent.map((item) => item.kind).sort(), ['conflict', 'created']);
    const draft = baseDraft();
    const saved = await service.save(staff, productA, {
      configId: created.configId,
      draftVersion: '1',
      draft,
      idempotencyKey: 'save-key-01',
    });
    assert.deepEqual(saved, { kind: 'saved', draftVersion: '2' });
    assert.deepEqual(
      await service.save(staff, productA, {
        configId: created.configId,
        draftVersion: '1',
        draft,
        idempotencyKey: 'save-key-01',
      }),
      saved,
    );
    const origin = 'https://synthetic-admin.example.test';
    const services = adminServices({
      appOrigin: origin,
      authenticate: async () => staff,
      catalog: { get: async (_actor, id) => (id === productA ? item(id) : null) },
      configs: service,
    });
    const saveThroughHttp = (value: unknown) =>
      handleAdminRequest(
        new Request(`${origin}/api/admin/products/111/config`, {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer synthetic',
            Origin: origin,
            'Content-Type': 'application/json',
            'Idempotency-Key': 'save-key-01',
          },
          body: JSON.stringify({ action: 'save', configId: created.configId, draftVersion: '1', draft: value }),
        }),
        services,
        { kind: 'config', productId: productA },
      );
    assert.equal((await saveThroughHttp(draft)).status, 200, 'exact durable request replays through HTTP');
    const changedKeyBody = structuredClone(draft);
    changedKeyBody.labels.methods[sharedId] = 'Different valid name';
    const keyConflict = await saveThroughHttp(changedKeyBody);
    assert.equal(keyConflict.status, 409, 'different valid body with the same command key is a conflict');
    assert.equal((await keyConflict.json()).kind, 'conflict');
    const unchanged = readConfig(await service.read(staff, productA));
    assert.equal(required(unchanged).draftVersion, '2');
    assert.equal(required(unchanged).draft.labels.methods[sharedId], 'Screen print');
    assert.equal(
      (
        await service.save(staff, productA, {
          configId: created.configId,
          draftVersion: '1',
          draft,
          idempotencyKey: 'save-stale-01',
        })
      ).kind,
      'conflict',
    );
    const invalid = structuredClone(draft);
    required(required(invalid.geometry.views[0]).placements[0]).rect.centerX = 0.99;
    assert.equal(
      (
        await service.save(staff, productA, {
          configId: created.configId,
          draftVersion: '2',
          draft: invalid,
          idempotencyKey: 'save-invalid-01',
        })
      ).kind,
      'invalid',
    );
    currentCurrency = 'EUR';
    assert.equal(
      (
        await service.save(staff, productA, {
          configId: created.configId,
          draftVersion: '2',
          draft,
          idempotencyKey: 'save-wrong-currency',
        })
      ).kind,
      'invalid',
    );
    assert.equal(
      (
        await service.publish(staff, productA, {
          configId: created.configId,
          draftVersion: '2',
          idempotencyKey: 'publish-wrong-currency',
        })
      ).kind,
      'invalid',
    );
    currentCurrency = 'USD';
    // A second product's own complete configuration, with its own preview, publishes independently.
    const second = await service.create(staff, productB, 'create-productB-key');
    assert.equal(second.kind, 'created');
    const secondDraft = baseDraft();
    required(required(secondDraft.geometry.views[0]).image).revisionId = 'product_222';
    required(secondDraft.geometry.views[0]).variantImages = [];
    required(required(secondDraft.geometry.views[0]).placements[0]).variantOverrides = [];
    const readySecond = await service.save(staff, productB, {
      configId: second.configId,
      draftVersion: '1',
      draft: secondDraft,
      idempotencyKey: 'save-productB-preview',
    });
    assert.equal(readySecond.kind, 'saved');
    const competing = await Promise.all([
      service.publish(staff, productB, {
        configId: second.configId,
        draftVersion: readySecond.draftVersion,
        idempotencyKey: 'publish-productB-race-01',
      }),
      service.publish(staff, productB, {
        configId: second.configId,
        draftVersion: readySecond.draftVersion,
        idempotencyKey: 'publish-productB-race-02',
      }),
    ]);
    assert.deepEqual(competing.map((result) => result.kind).sort(), ['accepted', 'conflict']);
    const winningKey = competing[0].kind === 'accepted' ? 'publish-productB-race-01' : 'publish-productB-race-02';
    const winningRevision = required(competing.find((result) => result.kind === 'accepted')).revisionId;
    const secondIntent = await core.configs.getCurrentPublication(shopId, second.configId);
    assert.equal(required(secondIntent).revisionId, winningRevision);
    assert.equal(required(secondIntent).requestKey, winningKey);
    const secondHistory = new Pool({ connectionString: database });
    try {
      const count = await secondHistory.query(
        'SELECT count(*)::int AS count FROM config_revisions WHERE shop_id=$1 AND config_id=$2',
        [shopId, second.configId],
      );
      assert.equal(count.rows[0].count, 1, 'different publish keys must commit only one immutable intent');
      // Retained synthetic history exercises the keyed current pointer without altering old rows.
      await secondHistory.query(
        `INSERT INTO config_revisions
          (shop_id, config_id, revision_id, schema_version, published_value, content_hash, created_by_ref)
          SELECT shop_id, config_id, 'retained-history-' || n::text || '-' || $3,
            schema_version, published_value, content_hash, created_by_ref
          FROM config_revisions CROSS JOIN generate_series(1, 128) AS n
          WHERE shop_id=$1 AND config_id=$2 AND revision_id=$3`,
        [shopId, second.configId, winningRevision],
      );
      assert.equal(
        required(await core.configs.getCurrentPublication(shopId, second.configId)).revisionId,
        winningRevision,
      );
    } finally {
      await secondHistory.end();
    }
    const recovered = await service.publish(staff, productB, {
      configId: second.configId,
      draftVersion: readySecond.draftVersion,
      idempotencyKey: winningKey,
    });
    assert.equal(recovered.kind, 'accepted');
    assert.equal(recovered.revisionId, winningRevision, 'same key must recover original immutable intent');
    const changed = { ...draft, mode: 'required' };
    assert.equal(
      (
        await service.save(staff, productA, {
          configId: created.configId,
          draftVersion: '2',
          draft: changed,
          idempotencyKey: 'save-key-02',
        })
      ).kind,
      'saved',
    );
    failPrepareOnce = true;
    await assert.rejects(
      service.publish(staff, productA, {
        configId: created.configId,
        draftVersion: '3',
        idempotencyKey: 'publish-key-01',
      }),
      /synthetic crash after immutable intent commit/,
    );
    const intent = required((await service.read(staff, productA)).config).publication;
    assert.equal(intent.state, 'PUBLISH_REQUESTED');
    assert.equal(intent.sourceDraftVersion, '3');
    assert.equal(intent.requestKey, 'publish-key-01');
    const durableIntents = await core.outbox.claim(
      shopId,
      new Date(),
      'm5-018-intent-proof',
      new Date(Date.now() + 30000),
      100,
    );
    const persistedIntent = durableIntents.filter(
      (event) => event.eventType === 'm5.publication.intent' && event.businessKey === intent.revisionId,
    );
    assert.equal(persistedIntent.length, 1, 'Immutable request and outbox commit before provider preparation');
    assert.deepEqual(required(persistedIntent[0]).payload, {
      configId: created.configId,
      revisionId: intent.revisionId,
      installationGeneration: '1',
      sourceDraftVersion: '3',
      idempotencyKey: 'publish-key-01',
    });
    assert.equal(
      (
        await service.save(staff, productA, {
          configId: created.configId,
          draftVersion: '3',
          draft: changed,
          idempotencyKey: 'save-after-intent',
        })
      ).kind,
      'saved',
    );
    const published = await service.publish(staff, productA, {
      configId: created.configId,
      draftVersion: '3',
      idempotencyKey: 'publish-key-01',
    });
    assert.equal(published.kind, 'accepted');
    assert.equal(published.revisionId, intent.revisionId);
    assert.equal(published.state, 'REMOTE_READY_ACTIVATION_PENDING');
    const geometry = await core.configs.getRevisionGeometry(shopId, published.revisionId);
    const presentation = await core.configs.getRevisionPresentation(shopId, published.revisionId);
    assert.equal(required(presentation).version, 'm5-presentation-v1');
    assert.equal(required(required(presentation).labels.methods)[sharedId], 'Screen print');
    assert.equal(required(required(required(presentation).labels.values)['second-option'])[sharedId], 'Navy ink');
    assert.equal(required(geometry).mode, 'required');
    assert.equal(required(required(readGeometry(required(geometry).value).views[0]).image).revisionId, 'product_111');
    assert.equal(
      PublishedConfigSchema.parse(required(await core.configs.getRevision(shopId, published.revisionId)).publishedValue)
        .version,
      'm2-published-config-v1',
    );
    const revision = await core.configs.getRevision(shopId, published.revisionId);
    await assert.rejects(
      core.transactions.run((tx) =>
        core.configs.createValidatedRevision(tx, {
          shopId,
          configId: created.configId,
          revisionId: randomUUID(),
          publishedValue: { ...record(required(revision).publishedValue), revisionId: randomUUID() },
          geometry: { version: 'm5-geometry-v1', value: invalid.geometry },
          presentation: { version: 'm5-presentation-v1', labels: invalid.labels ?? {} },
          sourceDraftVersion: '3',
          sourceInstallationGeneration: staff.installationGeneration,
          mode: 'required',
          createdByRef: 'staff-1',
        }),
      ),
    );
    const newerDraft = {
      ...changed,
      labels: { ...changed.labels, views: { ...changed.labels?.views, 'front-view': 'Updated draft view' } },
    };
    assert.equal(
      (
        await service.save(staff, productA, {
          configId: created.configId,
          draftVersion: '4',
          draft: newerDraft,
          idempotencyKey: 'save-key-03',
        })
      ).kind,
      'saved',
    );
    const sql = new Pool({ connectionString: database });
    try {
      await assert.rejects(
        sql.query('UPDATE config_revision_presentation SET presentation_value=$1 WHERE shop_id=$2 AND revision_id=$3', [
          { version: 'm5-presentation-v1', labels: {} },
          shopId,
          published.revisionId,
        ]),
        /immutable/,
      );
      const digest = '0'.repeat(64);
      await sql.query(
        'INSERT INTO publication_operations (shop_id,config_id,operation_id,revision_id,installation_generation,operation_sequence,expected_projection,expected_projection_digest,status,acknowledged_at,observed_at,observed_projection,observed_projection_digest,activated_at) VALUES ($1,$2,$3,$4,1,1,$5,$6,$7,now(),now(),$5,$6,now())',
        [shopId, created.configId, published.revisionId, published.revisionId, {}, digest, 'activated'],
      );
      await sql.query(
        'INSERT INTO m4_publication_progress (shop_id,config_id,operation_id,phase,mode,activation_evidence) VALUES ($1,$2,$3,$4,$5,$6)',
        [shopId, created.configId, published.revisionId, 'active', 'required', 'synthetic-reviewed-test'],
      );
      await sql.query(
        'UPDATE product_configs SET effective_revision_id=$1,effective_operation_id=$2,publication_sequence=1 WHERE shop_id=$3 AND config_id=$4',
        [published.revisionId, published.revisionId, shopId, created.configId],
      );
      const newer = await service.publish(staff, productA, {
        configId: created.configId,
        draftVersion: '5',
        idempotencyKey: 'publish-key-02',
      });
      assert.equal(newer.kind, 'accepted', 'an active older operation permits a newer revision');
      await sql.query(
        'INSERT INTO publication_operations (shop_id,config_id,operation_id,revision_id,installation_generation,operation_sequence,expected_projection,expected_projection_digest) VALUES ($1,$2,$3,$4,1,2,$5,$6)',
        [shopId, created.configId, newer.revisionId, newer.revisionId, {}, digest],
      );
      await sql.query(
        'INSERT INTO m4_publication_progress (shop_id,config_id,operation_id,phase,mode) VALUES ($1,$2,$3,$4,$5)',
        [shopId, created.configId, newer.revisionId, 'prepared', 'required'],
      );
      await sql.query('UPDATE product_configs SET publication_sequence=2 WHERE shop_id=$1 AND config_id=$2', [
        shopId,
        created.configId,
      ]);
      assert.equal(
        (
          await service.save(staff, productA, {
            configId: created.configId,
            draftVersion: '5',
            draft: {
              ...newerDraft,
              labels: { ...newerDraft.labels, methods: { ...newerDraft.labels?.methods, [sharedId]: 'New name' } },
            },
            idempotencyKey: 'save-key-after-publish',
          })
        ).kind,
        'saved',
      );
      const observed = required((await service.read(staff, productA)).config).publication;
      assert.equal(observed.state, 'PUBLISH_REQUESTED');
      assert.equal(observed.revisionId, newer.revisionId);
      assert.equal(observed.activeRevisionId, published.revisionId);
      assert.equal(observed.sourceDraftVersion, '5');
      assert.equal(required((await service.read(staff, productA)).config).draftVersion, '6');
    } finally {
      await sql.end();
    }
    const productDConfig = await core.configs.getByProduct(shopId, '444');
    const productDDraft = structuredClone(baseDraft());
    required(required(productDDraft.geometry.views[0]).image).revisionId = 'product_444';
    required(productDDraft.geometry.views[0]).variantImages = [];
    required(required(productDDraft.geometry.views[0]).placements[0]).variantOverrides = [];
    assert.equal(
      (
        await service.save(staff, productD, {
          configId: required(productDConfig).configId,
          draftVersion: '1',
          draft: productDDraft,
          idempotencyKey: 'save-productD',
        })
      ).kind,
      'saved',
    );
    failPrepareOnce = true;
    await assert.rejects(
      service.publish(staff, productD, {
        configId: required(productDConfig).configId,
        draftVersion: '2',
        idempotencyKey: 'publish-productD-before-prepare',
      }),
      /synthetic crash after immutable intent commit/,
    );
    assert.equal(
      required(await core.configs.getCurrentPublication(shopId, required(productDConfig).configId)).phase,
      'intent',
    );
    paused = true;
    const racing = service.create(staff, productC, 'create-key-race');
    await enteredPromise;
    await core.transactions.run((tx) =>
      core.tenants.startInstallation(tx, shopId, 'gid://shopify/AppInstallation/456'),
    );
    required(release)();
    await assert.rejects(racing, /Current tenant installation required/);
    assert.equal(await core.configs.getByProduct(shopId, '333'), null);
    assert.equal(
      await core.configs.getCurrentPublication(shopId, created.configId),
      null,
      'prior-generation M4 progress must not become the new installation current publication',
    );
    assert.equal(
      await core.configs.getCurrentPublication(shopId, required(productDConfig).configId),
      null,
      'old installation unprepared intent must disappear from current readback',
    );
    const reinstalledStaff = {
      ...staff,
      installationGeneration: '2',
      installationId: 'gid://shopify/AppInstallation/456',
    };
    assert.equal(
      (
        await service.publish(reinstalledStaff, productA, {
          configId: created.configId,
          draftVersion: '3',
          idempotencyKey: 'publish-key-01',
        })
      ).kind,
      'invalid',
      'an old-generation immutable intent must not resume in the new installation',
    );
  } finally {
    await core.close();
  }
});

async function waitForLockWait(pool: Pool) {
  for (let i = 0; i < 300; i++) {
    const waiting = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`,
    );
    if (waiting.rows[0]?.count !== '0') return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the publish command never waited for the config lock');
}

test('a committed publish that never prepared is abandoned after its bound and never wedges the product', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const sql = new Pool({ connectionString: database });
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const staff = actor(shopId, shop, shopifyShopId);
  await core.transactions.run((tx) =>
    core.tenants.createShop(tx, {
      shopId,
      shopDomain: shop,
      shopifyShopId,
      externalInstallationId: staff.installationId,
    }),
  );
  let failPrepare = false;
  let anchorConflict = false;
  const prepared: string[] = [];
  const service = createProductionConfigService({
    core,
    catalog: {
      async get(_actor, id) {
        return [productA, productB].includes(id) ? item(id) : null;
      },
      async shopCurrency() {
        return 'USD';
      },
    },
    async eligibility() {
      return { allowed: true, reason: null };
    },
    capturePublicationPreviews: (actor, input) => captureSyntheticPublicationPreviews(core, actor, input),
    publication() {
      return {
        async prepare(input) {
          // E.g. the reinstall anchor failure: the durable command committed, no operation exists.
          if (failPrepare) throw new Error('synthetic prepare failure after the command committed');
          if (anchorConflict)
            throw new PublicationAnchorConflictError(
              'Product enforcement anchors drifted or belong to another installation',
            );
          prepared.push(input.revisionId);
          return { operationId: input.operationId, phase: 'prepared' };
        },
        async advance() {
          return { kind: 'REMOTE_READY_ACTIVATION_PENDING', phase: 'activation-pending' };
        },
      };
    },
  });
  async function configured(productId: string, image: string) {
    const created = await service.create(staff, productId, `create-${image}`);
    assert.equal(created.kind, 'created');
    const draft = baseDraft();
    required(required(draft.geometry.views[0]).image).revisionId = image;
    required(draft.geometry.views[0]).variantImages = [];
    required(required(draft.geometry.views[0]).placements[0]).variantOverrides = [];
    const saved = await service.save(staff, productId, {
      configId: created.configId,
      draftVersion: '1',
      draft,
      idempotencyKey: `save-${image}`,
    });
    assert.equal(saved.kind, 'saved');
    return { configId: created.configId, draft, draftVersion: saved.draftVersion };
  }
  async function failedPublish(productId: string, configId: string, draftVersion: string, key: string) {
    failPrepare = true;
    await assert.rejects(
      service.publish(staff, productId, { configId, draftVersion, idempotencyKey: key }),
      /synthetic prepare failure/,
    );
    failPrepare = false;
    return required(await core.configs.getCurrentPublication(shopId, configId)).revisionId;
  }
  const age = (configId: string) =>
    sql.query(
      `UPDATE m5_current_publication_pointer SET updated_at=now()-interval '11 minutes'
        WHERE shop_id=$1 AND config_id=$2`,
      [shopId, configId],
    );
  const state = async (productId: string) => required(readConfig(await service.read(staff, productId))).publication;
  try {
    // Closed tab: the original key is gone; only fresh requests arrive.
    const a = await configured(productA, 'product_111');
    const publishA = (idempotencyKey: string) =>
      service.publish(staff, productA, { configId: a.configId, draftVersion: a.draftVersion, idempotencyKey });
    const stale = await failedPublish(productA, a.configId, a.draftVersion, 'publish-closed-tab-original');
    assert.equal((await state(productA)).state, 'PUBLISH_REQUESTED');
    // The bound is measured by the database clock alone: an application clock ahead of it never
    // abandons a request that may still be running.
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60_000;
    try {
      assert.equal((await state(productA)).state, 'PUBLISH_REQUESTED');
    } finally {
      Date.now = realNow;
    }
    assert.equal(
      (await publishA('publish-closed-tab-too-early')).kind,
      'conflict',
      'a fresh unprepared request may still be running: no second request',
    );
    await age(a.configId);
    const abandoned = await state(productA);
    assert.equal(abandoned.state, 'ABANDONED_RESTORED');
    assert.equal(abandoned.revisionId, stale);
    assert.equal(abandoned.requestKey, 'publish-closed-tab-original');
    const fresh = await publishA('publish-closed-tab-fresh');
    assert.equal(fresh.kind, 'accepted');
    assert.notEqual(fresh.revisionId, stale);
    assert.deepEqual(prepared, [fresh.revisionId]);
    assert.equal((await state(productA)).revisionId, fresh.revisionId);
    assert.deepEqual(
      await publishA('publish-closed-tab-original'),
      { kind: 'conflict', message: 'A newer publication request exists' },
      'the superseded original key never resumes',
    );
    assert.deepEqual(prepared, [fresh.revisionId]);

    // Reverse lock order: a prepare holding the config row lock creates the operation first; the
    // publish command waiting on that lock then sees a prepared request and is refused (409).
    await age(a.configId);
    const holder = await sql.connect();
    let blocked: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT config_id FROM product_configs WHERE shop_id=$1 AND config_id=$2 FOR UPDATE', [
        shopId,
        a.configId,
      ]);
      await holder.query(
        `INSERT INTO publication_operations (shop_id, config_id, operation_id, revision_id, installation_generation,
          operation_sequence, expected_projection, expected_projection_digest) VALUES ($1,$2,$3,$3,1,1,'{}',$4)`,
        [shopId, a.configId, fresh.revisionId, '0'.repeat(64)],
      );
      await holder.query(
        'INSERT INTO m4_publication_progress (shop_id, config_id, operation_id, phase, mode) VALUES ($1,$2,$3,$4,$5)',
        [shopId, a.configId, fresh.revisionId, 'prepared', 'required'],
      );
      blocked = publishA('publish-behind-prepare');
      await waitForLockWait(sql);
      await holder.query('COMMIT');
    } finally {
      holder.release();
    }
    assert.deepEqual(await blocked, { kind: 'conflict', message: 'A publication request is already in progress' });

    // Draft changed since the abandoned request: its own key reports the abandonment and never
    // prepares; the next publish of the current draft supersedes it.
    const b = await configured(productB, 'product_222');
    const old = await failedPublish(productB, b.configId, b.draftVersion, 'publish-changed-original');
    const changed = structuredClone(b.draft);
    changed.labels.methods[sharedId] = 'Embroidery';
    const resaved = await service.save(staff, productB, {
      configId: b.configId,
      draftVersion: b.draftVersion,
      draft: changed,
      idempotencyKey: 'save-changed-after-intent',
    });
    assert.equal(resaved.kind, 'saved');
    await age(b.configId);
    assert.deepEqual(
      await service.publish(staff, productB, {
        configId: b.configId,
        draftVersion: b.draftVersion,
        idempotencyKey: 'publish-changed-original',
      }),
      { kind: 'accepted', revisionId: old, state: 'ABANDONED_RESTORED' },
    );
    assert.equal(prepared.includes(old), false);
    const current = await service.publish(staff, productB, {
      configId: b.configId,
      draftVersion: resaved.draftVersion,
      idempotencyKey: 'publish-changed-current',
    });
    assert.equal(current.kind, 'accepted');
    const projected = await state(productB);
    assert.equal(projected.revisionId, current.revisionId);
    assert.equal(projected.sourceDraftVersion, resaved.draftVersion);

    // Another installation generation: its unprepared command never resumes, nor does it block.
    const again = await service.save(staff, productB, {
      configId: b.configId,
      draftVersion: resaved.draftVersion,
      draft: b.draft,
      idempotencyKey: 'save-before-reinstall',
    });
    assert.equal(again.kind, 'saved');
    await age(b.configId); // The synthetic prepare creates no operation: let the accepted intent lapse.
    await failedPublish(productB, b.configId, again.draftVersion, 'publish-before-reinstall');
    await core.transactions.run((tx) =>
      core.tenants.startInstallation(tx, shopId, 'gid://shopify/AppInstallation/456'),
    );
    const reinstalled = { ...staff, installationGeneration: '2', installationId: 'gid://shopify/AppInstallation/456' };
    const before = prepared.length;
    assert.equal(
      (
        await service.publish(reinstalled, productB, {
          configId: b.configId,
          draftVersion: again.draftVersion,
          idempotencyKey: 'publish-before-reinstall',
        })
      ).kind,
      'invalid',
      'an earlier generation command never resumes',
    );
    assert.equal(prepared.length, before);
    const afterReinstall = await service.publish(reinstalled, productB, {
      configId: b.configId,
      draftVersion: again.draftVersion,
      idempotencyKey: 'publish-after-reinstall',
    });
    assert.equal(afterReinstall.kind, 'accepted');
    assert.equal(prepared.at(-1), afterReinstall.revisionId);

    // Product anchors no publication can explain: a typed refusal the editor shows, never a 503.
    await age(b.configId);
    anchorConflict = true;
    const refused = await service.publish(reinstalled, productB, {
      configId: b.configId,
      draftVersion: again.draftVersion,
      idempotencyKey: 'publish-anchor-conflict',
    });
    assert.equal(refused.kind === 'invalid' && refused.code, 'PUBLICATION_ANCHOR_CONFLICT');
  } finally {
    await sql.end();
    await core.close();
  }
});

test('publish reports a changed shop currency before a denied plan and drains the plan read before a currency failure', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  try {
    const shopId = randomUUID();
    const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
    const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
    const staff = actor(shopId, shop, shopifyShopId);
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: shop,
        shopifyShopId,
        externalInstallationId: staff.installationId,
      }),
    );
    let currency: () => Promise<string> = async () => 'USD';
    let eligibility: () => Promise<{ allowed: boolean; reason: string | null }> = async () => ({
      allowed: true,
      reason: null,
    });
    const service = createProductionConfigService({
      core,
      catalog: { get: async (_actor, id) => (id === productA ? item(id) : null), shopCurrency: () => currency() },
      eligibility: () => eligibility(),
      publication: () => ({
        prepare: async () => {
          throw new Error('a rejected publish must not prepare');
        },
        advance: async () => {
          throw new Error('a rejected publish must not advance');
        },
      }),
    });
    const created = await service.create(staff, productA, 'create-ordering');
    assert.equal(created.kind, 'created');
    const draft = {
      ...baseDraft(),
      shopCurrency: 'USD',
      pricingRules: [
        {
          id: 'lean-unit',
          role: 'unit' as const,
          scope: { kind: 'step' as const, placementId: sharedId, methodId: sharedId, stepId: sharedId },
          rate: { kind: 'fixed' as const, amount: { shopDecimal: '1.23', presentmentOverrides: [] } },
        },
      ],
    };
    const saved = await service.save(staff, productA, {
      configId: created.configId,
      draftVersion: '1',
      draft,
      idempotencyKey: 'ordering-draft',
    });
    assert.deepEqual(saved, { kind: 'saved', draftVersion: '2' });

    // Both checks fail: the changed currency wins, as it did before the reads overlapped.
    currency = async () => 'EUR';
    eligibility = async () => ({ allowed: false, reason: 'Synthetic' });
    const changed = await service.publish(staff, productA, {
      configId: created.configId,
      draftVersion: '2',
      idempotencyKey: 'ordering-changed',
    });
    assert.equal(changed.kind, 'invalid');
    assert.equal((changed as { code?: string }).code, 'SHOP_CURRENCY_CHANGED');

    // The currency read fails while the plan read is still pending: the plan read settles first, then the
    // currency failure surfaces unchanged and nothing is left rejecting unhandled.
    let releasePlan: (() => void) | undefined;
    let planSettled = false;
    eligibility = () =>
      new Promise((resolve, reject) => {
        releasePlan = () => {
          planSettled = true;
          reject(new Error('plan read failed after the currency read'));
        };
        void resolve;
      });
    const currencyFailure = new Error('currency read unavailable');
    currency = async () => {
      setTimeout(() => required(releasePlan)(), 50);
      throw currencyFailure;
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(
        service.publish(staff, productA, {
          configId: created.configId,
          draftVersion: '2',
          idempotencyKey: 'ordering-failed',
        }),
        (error) => error === currencyFailure,
      );
      assert.equal(planSettled, true, 'the plan read is drained before the currency failure is reported');
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.equal(await core.configs.getCurrentPublication(shopId, created.configId), null);
  } finally {
    await core.close();
  }
});

// #713: save and create take the product's identity and the shop currency from one light read (the route's own,
// when it hands one over) and compare the currency inside the version-checked transaction, as before.
test('#713: save and create use one identity read; currency, product, retry and version checks are unchanged', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const staff = actor(shopId, shop, shopifyShopId);
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: shop,
        shopifyShopId,
        externalInstallationId: staff.installationId,
      }),
    );
    const calls: string[] = [];
    let currency = 'USD';
    const service = createProductionConfigService({
      core,
      catalog: {
        get: async () => assert.fail('save and create make no full product read'),
        shopCurrency: async () => assert.fail('the currency comes with the identity read'),
        identity: async (_actor, id) => {
          calls.push('identity');
          return { product: id === productA ? { id } : null, shopCurrency: currency };
        },
      },
      eligibility: async () => ({ allowed: false, reason: 'Synthetic' }),
      publication: () => assert.fail('save and create never publish'),
    });
    const routed = (shopCurrency: string, id = productA): CatalogProductIdentity => ({ product: { id }, shopCurrency });

    // A command handed the route's read reads nothing from Shopify; one without it reads the identity once.
    const created = await service.create(staff, productA, 'create-713', undefined, routed('USD'));
    assert.equal(created.kind, 'created');
    assert.deepEqual(calls, []);
    const configId = created.kind === 'created' ? created.configId : '';
    assert.equal(
      MerchantDraftSchema.parse(required(await core.configs.getConfig(shopId, configId)).draftValue).shopCurrency,
      'USD',
    );
    const draft = { ...baseDraft(), pricingRules: [] };
    const save = (key: string, draftVersion: string, source?: ReturnType<typeof routed>, value: unknown = draft) =>
      service.save(staff, productA, { configId, draftVersion, draft: value, idempotencyKey: key }, source);
    assert.deepEqual(await save('save-713', '1'), { kind: 'saved', draftVersion: '2' });
    assert.deepEqual(calls, ['identity']);
    calls.length = 0;

    // The exact retry replays its first answer, whatever the shop currency is now.
    assert.deepEqual(await save('save-713', '1', routed('EUR')), { kind: 'saved', draftVersion: '2' });
    // A stale draft version is a no-effect conflict.
    assert.deepEqual(await save('save-713-stale', '1', routed('USD')), {
      kind: 'conflict',
      noEffect: true,
      message: 'Draft changed. Reload and review the current version.',
    });
    // A shop currency that no longer matches the draft is refused inside the transaction, with no effect.
    const changed = await save('save-713-currency', '2', routed('EUR'));
    assert.equal(changed.kind, 'invalid');
    assert.equal(changed.kind === 'invalid' && changed.code, 'SHOP_CURRENCY_CHANGED');
    currency = 'EUR';
    const changedLight = await save('save-713-currency-light', '2');
    assert.equal(changedLight.kind === 'invalid' && changedLight.code, 'SHOP_CURRENCY_CHANGED');
    assert.equal(required(await core.configs.getConfig(shopId, configId)).draftVersion, '2');
    assert.deepEqual(calls, ['identity']);

    // A product missing from this shop, or an identity read for another product, is refused before any effect.
    await assert.rejects(save('save-713-missing', '2', { product: null, shopCurrency: 'USD' }), /does not belong/);
    await assert.rejects(save('save-713-other', '2', routed('USD', productB)), /does not belong/);
    await assert.rejects(service.create(staff, productB, 'create-713-missing'), /does not belong/);
    // Another tenant's actor is refused by the installation check before the product is considered.
    await assert.rejects(
      service.save(
        { ...staff, shop: 'other.myshopify.com' },
        productA,
        {
          configId,
          draftVersion: '2',
          draft,
          idempotencyKey: 'save-713-tenant',
        },
        routed('USD'),
      ),
      /Current tenant installation required/,
    );
    assert.equal(required(await core.configs.getConfig(shopId, configId)).draftVersion, '2');
    for (const key of ['save-713-missing', 'save-713-other', 'save-713-tenant'])
      assert.equal(await core.commands.lookup({ shopId, namespace: 'm5-save-draft', key }), null);

    // Created with a different currency, a new draft records the currency read with the identity.
    const euro = await service.create(staff, productC, 'create-713-eur', undefined, routed('EUR', productC));
    assert.equal(euro.kind, 'created');
    const euroDraft = required(await core.configs.getByProduct(shopId, '333')).draftValue;
    assert.equal(MerchantDraftSchema.parse(euroDraft).shopCurrency, 'EUR');
  } finally {
    await core.close();
  }
});

test('#713: create answers with the version and draft its transaction created; a same-key replay answers the same', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const staff = actor(shopId, shop, shopifyShopId);
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: shop,
        shopifyShopId,
        externalInstallationId: staff.installationId,
      }),
    );
    const service = createProductionConfigService({
      core,
      catalog: {
        get: async () => assert.fail('create makes no full product read'),
        shopCurrency: async () => assert.fail('the currency comes with the identity read'),
        identity: async () => assert.fail('the route hands its identity read'),
      },
      eligibility: async () => ({ allowed: false, reason: 'Synthetic' }),
      publication: () => assert.fail('create never publishes'),
    });
    const routed = (shopCurrency: string, id = productA): CatalogProductIdentity => ({ product: { id }, shopCurrency });
    const created = await service.create(staff, productA, 'create-713-version', undefined, routed('EUR'));
    assert.equal(created.kind, 'created');
    if (created.kind !== 'created') return;
    const stored = required(await core.configs.getByProduct(shopId, '111'));
    assert.deepEqual(created, {
      kind: 'created',
      configId: stored.configId,
      draftVersion: stored.draftVersion,
      installationGeneration: staff.installationGeneration,
      draft: stored.draftValue,
    });
    assert.equal(created.draftVersion, '1');
    assert.equal(MerchantDraftSchema.parse(created.draft).shopCurrency, 'EUR');

    // A save moves the draft on and the shop currency changes; the same create key still answers what it created.
    const draft = { ...baseDraft(), shopCurrency: 'EUR', pricingRules: [] };
    assert.deepEqual(
      await service.save(
        staff,
        productA,
        { configId: created.configId, draftVersion: '1', draft, idempotencyKey: 'save-713-version' },
        routed('EUR'),
      ),
      { kind: 'saved', draftVersion: '2' },
    );
    assert.deepEqual(await service.create(staff, productA, 'create-713-version', undefined, routed('USD')), created);
    // Another key is still a conflict.
    assert.equal(
      (await service.create(staff, productA, 'create-713-other', undefined, routed('EUR'))).kind,
      'conflict',
    );

    // A receipt recorded before #713 holds the bare config id; its replay answers with the id alone.
    const legacyId = randomUUID();
    const legacy = {
      shopId,
      namespace: 'm5-create-config',
      key: 'create-713-legacy',
      requestDigest: sha256CanonicalJson({ productId: productB }),
    };
    await core.transactions.run(async (tx) => {
      await core.configs.createConfig(tx, {
        shopId,
        configId: legacyId,
        externalProductId: '222',
        draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
        draftValue: {
          version: 'm5-merchant-draft-v1',
          mode: 'required',
          shopCurrency: 'EUR',
          methods: [],
          placements: [],
          productionOptions: [],
          pricingRules: [],
          geometry: {
            version: 'm5-geometry-v1',
            views: [{ id: 'front', variantImages: [], placements: [] }],
            steps: [],
          },
        },
      });
      assert.equal((await core.commands.reserve(tx, legacy)).kind, 'reserved');
      await core.commands.complete(tx, legacy, legacyId);
    });
    assert.deepEqual(await service.create(staff, productB, 'create-713-legacy', undefined, routed('EUR', productB)), {
      kind: 'created',
      configId: legacyId,
    });
  } finally {
    await core.close();
  }
});

test('#713: through the route, a save, a create and an editor read each make one Shopify catalog call', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const staff = actor(shopId, shop, shopifyShopId);
  const origin = 'https://app.example';
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: shop,
        shopifyShopId,
        externalInstallationId: staff.installationId,
      }),
    );
    const calls: string[] = [];
    const catalog = {
      get: async (_actor: unknown, id: string) => {
        calls.push('get');
        return id === productA ? item(id) : null;
      },
      shopCurrency: async () => {
        calls.push('currency');
        return 'USD';
      },
      identity: async (_actor: unknown, id: string) => {
        calls.push('identity');
        return { product: id === productA ? { id } : null, shopCurrency: 'USD' };
      },
    };
    const configs = createMerchantConfigService({
      core,
      catalog,
      eligibility: unexpected,
      readEligibility: async () => {
        calls.push('partner');
        return async () => ({ allowed: true, reason: null });
      },
      publication: unexpected,
    });
    const services = adminServices({
      appOrigin: origin,
      authenticate: async () => staff,
      catalog: { list: unexpected, get: catalog.get, identity: catalog.identity },
      configs: { read: configs.read, create: configs.create, save: configs.save },
    });
    let optIn = false;
    const send = (method: string, key: string, body?: unknown) =>
      handleAdminRequest(
        new Request(`${origin}/api/admin/products/111/config`, {
          method,
          headers: {
            Authorization: 'Bearer synthetic',
            ...(body ? { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': key } : {}),
            ...(optIn && (body as { action?: string } | undefined)?.action === 'create'
              ? { 'X-Insignia-Create-Result': 'version' }
              : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        services,
        { kind: 'config', productId: productA },
      );
    // Without the opt-in header the same create answers with the id alone, as an older editor expects.
    const plain = await send('POST', 'route-create-713', { action: 'create' });
    assert.equal(plain.status, 201);
    assert.deepEqual(calls.splice(0), ['identity']);
    const plainBody = record(await plain.json());
    assert.deepEqual(Object.keys(plainBody).sort(), ['configId', 'kind']);
    // The same key replays the same receipt, now in the opted-in shape.
    optIn = true;
    const created = await send('POST', 'route-create-713', { action: 'create' });
    assert.equal(created.status, 201);
    assert.deepEqual(calls.splice(0), ['identity']);
    const createdBody = record(await created.json());
    const { configId } = createdBody as { configId: string };
    // The create answer carries what the first save needs (#713).
    assert.equal(createdBody.draftVersion, '1');
    assert.equal(createdBody.installationGeneration, staff.installationGeneration);
    assert.equal(MerchantDraftSchema.parse(createdBody.draft).shopCurrency, 'USD');
    const saved = await send('PUT', 'route-save-713', {
      action: 'save',
      configId,
      draftVersion: '1',
      draft: { ...baseDraft(), pricingRules: [] },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(calls.splice(0), ['identity']);
    const read = await send('GET', '');
    assert.equal(read.status, 200);
    // The product once; the currency and the Partner subscription run alongside the database reads.
    assert.deepEqual(calls.splice(0).sort(), ['currency', 'get', 'partner']);
  } finally {
    await core.close();
  }
});

test('#713: an actor that cannot read or has expired is refused as a setup authority error before edit permission is considered', {
  skip: !database,
  timeout: 30000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const shop = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = String(BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n);
  const staff = actor(shopId, shop, shopifyShopId);
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: shop,
        shopifyShopId,
        externalInstallationId: staff.installationId,
      }),
    );
    const service = createProductionConfigService({
      core,
      catalog: {
        get: async () => assert.fail('a refused command reads no product'),
        shopCurrency: async () => assert.fail('a refused command reads no currency'),
        identity: async (_actor, id) => ({ product: { id }, shopCurrency: 'USD' }),
      },
      eligibility: async () => ({ allowed: false, reason: 'Synthetic' }),
      publication: () => assert.fail('a refused command never publishes'),
    });
    const refusedAs = (error: unknown) => {
      assert.ok(error instanceof SelectedSetupAuthorityError);
      assert.equal(error instanceof SelectedEditPermissionError, false, 'authority is judged before edit permission');
      return true;
    };
    await assert.rejects(
      service.create({ ...staff, canRead: false, canEdit: false }, productA, 'refuse-no-read'),
      refusedAs,
    );
    await assert.rejects(
      service.create({ ...staff, expiresAtMs: Date.now() - 1, canEdit: false }, productA, 'refuse-expired'),
      refusedAs,
    );
    // The same session that can read and only lacks edit permission is the permission refusal.
    await assert.rejects(
      service.create({ ...staff, canEdit: false }, productA, 'refuse-no-edit'),
      SelectedEditPermissionError,
    );
    for (const key of ['refuse-no-read', 'refuse-expired', 'refuse-no-edit'])
      assert.equal(await core.commands.lookup({ shopId, namespace: 'm5-create-config', key }), null);
    assert.equal(await core.configs.getByProduct(shopId, '111'), null);
  } finally {
    await core.close();
  }
});
