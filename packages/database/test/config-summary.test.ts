import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Database } from '../src/client/database.js';
import { withTransaction } from '../src/client/database.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../src/repositories/config.js';
import {
  firstPublishedAt,
  hasPublishedConfig,
  isConfigInEffect,
  listConfiguredProducts,
  publishedBefore,
  readConfigSummaries,
} from '../src/repositories/config-summary.js';
import { markShopifyProductDeleted } from '../src/repositories/product-presence.js';
import { createPublicationRepository } from '../src/repositories/publication.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { createTestShop, openTestDatabase } from './support/postgres.js';

let nextProduct = 700_000 + Math.floor(Math.random() * 100_000);
const productNumber = () => String(nextProduct++);

describe.runIf(Boolean(process.env.DATABASE_URL))('database-only published-product fact', () => {
  let database: Kysely<Database>;
  beforeAll(async () => {
    database = await openTestDatabase();
  });
  afterAll(async () => {
    await database?.destroy();
  });

  const blank = { methods: [], placements: [] };
  async function draftConfig(shop: { shopId: string }, productId = productNumber(), draftValue: unknown = {}) {
    const configId = randomUUID();
    await createConfigRepositoryInternal(database).createConfig({
      shopId: shop.shopId,
      configId,
      externalProductId: productId,
      draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
      draftValue,
    });
    return { configId, productId };
  }
  async function activate(
    shop: { shopId: string; generation: string },
    configId: string,
    productId: string,
    projection: Record<string, string> = { policy: 'optional', readiness: 'ready' },
  ) {
    const revisionId = randomUUID();
    const operationId = randomUUID();
    await createConfigRepositoryInternal(database).createRevision({
      shopId: shop.shopId,
      configId,
      revisionId,
      schemaVersion: 'm2-published-config-v1',
      publishedValue: {
        version: 'm2-published-config-v1',
        shopId: shop.shopId,
        productId,
        revisionId,
        shopCurrency: 'USD',
        methods: [],
        placements: [],
        productionOptions: [],
        pricingRules: [],
      },
    });
    await withTransaction(database, async (tx) => {
      const publication = createPublicationRepository(tx);
      await publication.request({
        shopId: shop.shopId,
        configId,
        operationId,
        revisionId,
        installationGeneration: shop.generation,
        expectedProjection: projection,
      });
      await publication.acknowledge(shop.shopId, configId, operationId);
      await publication.observe({ shopId: shop.shopId, configId, operationId, projection });
      expect(await publication.activate(shop.shopId, configId, operationId)).toBe('activated');
    });
    return revisionId;
  }

  test('a draft-only tenant has no published product', async () => {
    const shop = await createTestShop(database);
    const { productId } = await draftConfig(shop);
    expect(await hasPublishedConfig(database, shop.shopId)).toBe(false);
    expect((await readConfigSummaries(database, shop.shopId, [productId]))[0]?.published).toBe(false);
  });

  test('an activated publication counts, agrees with the catalog summaries and never crosses tenants', async () => {
    const shop = await createTestShop(database);
    const other = await createTestShop(database);
    const { configId, productId } = await draftConfig(shop);
    await draftConfig(other);
    expect(await hasPublishedConfig(database, shop.shopId)).toBe(false);
    await activate(shop, configId, productId);
    expect(await hasPublishedConfig(database, shop.shopId)).toBe(true);
    expect((await readConfigSummaries(database, shop.shopId, [productId]))[0]?.published).toBe(true);
    expect(await hasPublishedConfig(database, other.shopId)).toBe(false);
  });

  test('the configured products are the shop’s own setups, newest first, in pages and by state', async () => {
    const shop = await createTestShop(database);
    const other = await createTestShop(database);
    const list = (state?: 'draft' | 'published', after: string | null = null, limit = 101) =>
      listConfiguredProducts(database, shop.shopId, { ...(state ? { state } : {}), after, limit });
    expect(await list()).toEqual([]);
    const draft = await draftConfig(shop);
    expect(await list(), 'listed right after its first save').toEqual([draft.productId]);
    const live = await draftConfig(shop);
    const takenOff = await draftConfig(shop);
    const deleted = await draftConfig(shop);
    const foreign = await draftConfig(other);
    await activate(shop, live.configId, live.productId);
    await activate(shop, takenOff.configId, takenOff.productId, { mode: 'optional', readiness: 'ready' });
    await markShopifyProductDeleted(database, shop.shopId, deleted.productId);

    expect(await list()).toEqual([takenOff.productId, live.productId, draft.productId]);
    expect(await list('published')).toEqual([live.productId]);
    expect(await list('draft'), 'a setup that was taken off is a draft again').toEqual([
      takenOff.productId,
      draft.productId,
    ]);
    expect(await list(undefined, null, 2)).toEqual([takenOff.productId, live.productId]);
    expect(await list(undefined, live.productId, 2)).toEqual([draft.productId]);
    expect(await list(undefined, foreign.productId), 'another shop’s product is no place in this list').toEqual([]);

    await sql`UPDATE product_configs SET created_at='2026-01-01' WHERE shop_id=${shop.shopId}`.execute(database);
    const all = await list();
    expect(all).toHaveLength(3);
    expect([...(await list(undefined, null, 1)), ...(await list(undefined, all[0], 2))]).toEqual(all);
  });

  test('a removed setup is no setup: not listed and without a summary, unless it is live', async () => {
    const shop = await createTestShop(database);
    const list = (state?: 'draft' | 'published') =>
      listConfiguredProducts(database, shop.shopId, { ...(state ? { state } : {}), after: null, limit: 101 });
    const kept = await draftConfig(shop);
    const started = await draftConfig(shop, undefined, { ...blank, selectedSetup: {} });
    const removed = await draftConfig(shop, undefined, blank);
    const takenOff = await draftConfig(shop, undefined, blank);
    const live = await draftConfig(shop, undefined, blank);
    await activate(shop, takenOff.configId, takenOff.productId, { mode: 'optional', readiness: 'ready' });
    await activate(shop, live.configId, live.productId);

    expect(await list()).toEqual([live.productId, started.productId, kept.productId]);
    expect(await list('draft')).toEqual([started.productId, kept.productId]);
    const summaries = await readConfigSummaries(
      database,
      shop.shopId,
      [kept, started, removed, takenOff, live].map((item) => item.productId),
    );
    expect(summaries.map((item) => item.productId).sort()).toEqual(
      [kept, started, live].map((item) => item.productId).sort(),
    );
    expect(await isConfigInEffect(database, shop.shopId, live.configId)).toBe(true);
    expect(await isConfigInEffect(database, shop.shopId, takenOff.configId)).toBe(false);
    expect(await isConfigInEffect(database, shop.shopId, removed.configId)).toBe(false);
  });

  test('a reinstall makes the earlier publication stale', async () => {
    const shop = await createTestShop(database);
    const { configId, productId } = await draftConfig(shop);
    await activate(shop, configId, productId);
    expect(await hasPublishedConfig(database, shop.shopId)).toBe(true);
    await withTransaction(database, async (tx) => {
      expect(await createTenantRepository(tx).startInstallation(tx, shop.shopId)).toBe('2');
    });
    expect(await hasPublishedConfig(database, shop.shopId)).toBe(false);
    expect((await readConfigSummaries(database, shop.shopId, [productId]))[0]).toMatchObject({
      published: false,
      inEffect: false,
    });
  });

  test('the first time a product went live stays when it is published again, and starts over after a reinstall', async () => {
    const shop = await createTestShop(database);
    const other = await createTestShop(database);
    const first = await draftConfig(shop);
    const takenOff = await draftConfig(shop);
    const foreign = await draftConfig(other);
    await activate(other, foreign.configId, foreign.productId);
    await activate(shop, takenOff.configId, takenOff.productId, { mode: 'optional', readiness: 'ready' });
    expect(await firstPublishedAt(database, shop.shopId), 'customization that is off never counts').toBe(null);
    await activate(shop, first.configId, first.productId);
    const at = await firstPublishedAt(database, shop.shopId);
    expect(Math.abs(Date.now() - Date.parse(at ?? ''))).toBeLessThan(60_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await activate(shop, first.configId, first.productId);
    const second = await draftConfig(shop);
    await activate(shop, second.configId, second.productId);
    expect(await firstPublishedAt(database, shop.shopId)).toBe(at);
    await withTransaction(database, async (tx) => {
      await createTenantRepository(tx).startInstallation(tx, shop.shopId);
    });
    expect(await firstPublishedAt(database, shop.shopId)).toBe(null);
  });

  test('a setup was live before with another revision only, also before a reinstall', async () => {
    const shop = await createTestShop(database);
    const { configId, productId } = await draftConfig(shop);
    const off = await activate(shop, configId, productId, { mode: 'optional', readiness: 'ready' });
    const first = await activate(shop, configId, productId);
    expect(await publishedBefore(database, shop.shopId, configId, first), 'taking off is no publish').toBe(false);
    expect(await publishedBefore(database, shop.shopId, configId, off)).toBe(true);
    const other = await draftConfig(shop);
    expect(await publishedBefore(database, shop.shopId, other.configId, first)).toBe(false);
    await withTransaction(database, async (tx) => {
      await createTenantRepository(tx).startInstallation(tx, shop.shopId);
    });
    const again = await activate({ ...shop, generation: '2' }, configId, productId);
    expect(await publishedBefore(database, shop.shopId, configId, again)).toBe(true);
  });

  test('the published presentation is returned only while a newer draft differs from it', async () => {
    const shop = await createTestShop(database);
    const { configId, productId } = await draftConfig(shop);
    const revisionId = await activate(shop, configId, productId);
    const presentation = { version: 'm5-presentation-v1', labels: { placements: { front: 'Chest' } } };
    await sql`INSERT INTO config_revision_presentation
      (shop_id,config_id,revision_id,schema_version,presentation_value,content_hash,source_draft_version)
      VALUES (${shop.shopId},${configId},${revisionId},'m5-presentation-v1',${JSON.stringify(presentation)}::jsonb,
        ${'a'.repeat(64)},1)`.execute(database);
    const read = async () => (await readConfigSummaries(database, shop.shopId, [productId]))[0];
    expect(await read()).toMatchObject({ published: true, publishedPresentation: null });
    const saved = await createConfigRepositoryInternal(database).updateDraft({
      shopId: shop.shopId,
      configId,
      expectedVersion: '1',
      schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
      draftValue: { edited: true },
    });
    expect(saved.kind).toBe('updated');
    expect(await read()).toEqual({
      productId,
      draft: { edited: true },
      draftVersion: '2',
      published: true,
      inEffect: true,
      publishedPresentation: presentation,
    });
    await withTransaction(database, async (tx) => {
      await createTenantRepository(tx).startInstallation(tx, shop.shopId);
    });
    expect(await read()).toMatchObject({ published: false, publishedPresentation: null });
  });
});
