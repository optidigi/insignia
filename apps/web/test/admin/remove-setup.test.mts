import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { CONFIG_DRAFT_STORAGE_VERSION, createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { adminActor, createProductionConfigService, required } from './support/fixtures.mts';

const database = process.env.DATABASE_URL;
test('removing a setup empties its draft, keeps its record, and changes nothing while customization is live', {
  skip: !database,
  timeout: 15000,
}, async () => {
  const core = createDurableCore(new Pool({ connectionString: database }));
  const shopId = randomUUID();
  const productId = 'gid://shopify/Product/111';
  const actor = adminActor({
    tenantShopId: shopId,
    shop: `remove-${randomUUID().replaceAll('-', '')}.myshopify.com`,
    shopId: 'gid://shopify/Shop/124',
    installationGeneration: '1',
  });
  let live = true;
  const service = createProductionConfigService({
    core: { ...core, configs: { ...core.configs, isPublished: async () => live } },
    catalog: {
      get: async () => ({ id: productId, title: 'Mistake', status: 'ACTIVE', imageUrl: null, variants: [] }),
      shopCurrency: async () => 'USD',
    },
    eligibility: async () => ({ allowed: false, reason: 'Incomplete' }),
    publication: () => {
      throw new Error('Removing publishes nothing');
    },
  });
  const listed = () => core.configs.listProducts(shopId, { after: null, limit: 20 });
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain: actor.shop,
        shopifyShopId: '124',
        externalInstallationId: actor.installationId,
      }),
    );
    assert.equal(await service.remove(actor, productId, randomUUID()), 'removed', 'nothing to remove');
    await service.create(actor, productId, randomUUID());
    const created = required(await core.configs.getByProduct(shopId, '111'));
    const draftValue = {
      ...MerchantDraftSchema.parse(created.draftValue),
      methods: [{ id: 'print' }],
    };
    await core.transactions.run((tx) =>
      core.configs.updateDraft(tx, {
        shopId,
        configId: created.configId,
        expectedVersion: created.draftVersion,
        schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
        draftValue,
      }),
    );
    assert.deepEqual(await listed(), ['111']);

    assert.equal(await service.remove(actor, productId, randomUUID()), 'live');
    assert.deepEqual(required(await core.configs.getByProduct(shopId, '111')).draftValue, draftValue);

    live = false;
    const key = randomUUID();
    assert.equal(await service.remove(actor, productId, key), 'removed');
    const removed = required(await core.configs.getByProduct(shopId, '111'));
    assert.equal(removed.configId, created.configId, 'the record that orders and revisions refer to stays');
    assert.deepEqual(removed.draftValue, created.draftValue, 'the blank draft a new setup starts with');
    assert.equal(removed.draftVersion, '3', 'a page still open on the old draft can’t save over this');
    assert.deepEqual(await listed(), []);
    assert.equal(await service.remove(actor, productId, key), 'removed');
    assert.equal(
      required(await core.configs.getByProduct(shopId, '111')).draftVersion,
      '3',
      'a repeat changes nothing',
    );
  } finally {
    await core.close();
  }
});
