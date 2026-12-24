import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { type Kysely, sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Database } from '../src/client/database.js';
import { withTransaction } from '../src/client/database.js';
import { createDurableCore } from '../src/index.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../src/repositories/config.js';
import { hasPublishedConfig } from '../src/repositories/config-summary.js';
import {
  createProductPresenceRepository,
  isShopifyProductDeleted,
  markShopifyProductDeleted,
} from '../src/repositories/product-presence.js';
import { createPublicationRepository } from '../src/repositories/publication.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { openTestDatabase } from './support/postgres.js';

let nextProduct = 900_000 + Math.floor(Math.random() * 100_000);
const productNumber = () => String(nextProduct++);

/** #945: a stored setup whose Shopify product was deleted is marked, never removed, and live reads skip it. */
describe.runIf(Boolean(process.env.DATABASE_URL))('product presence in Shopify', () => {
  let database: Kysely<Database>;
  beforeAll(async () => {
    database = await openTestDatabase();
  });
  afterAll(async () => {
    await database?.destroy();
  });

  async function shop() {
    const shopId = randomUUID();
    const shopDomain = `m${shopId.replaceAll('-', '')}.myshopify.com`;
    const shopifyShopId = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 13)}`).toString();
    await withTransaction(database, (tx) =>
      createTenantRepository(tx).createShop(tx, { shopId, shopDomain, shopifyShopId }),
    );
    return { shopId, shopDomain, shopifyShopId, generation: '1' };
  }
  async function credential(target: { shopId: string; generation: string }, state = 'active') {
    await sql`INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
      VALUES(${target.shopId},${target.generation}::bigint,${state},clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_products','synthetic',
      ${state === 'reauth-required' ? null : '{}'},${state === 'reauth-required' ? null : '{}'})`.execute(database);
  }
  async function draftConfig(target: { shopId: string }, productId = productNumber(), draftValue: unknown = {}) {
    const configId = randomUUID();
    await createConfigRepositoryInternal(database).createConfig({
      shopId: target.shopId,
      configId,
      externalProductId: productId,
      draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
      draftValue,
    });
    return { configId, productId };
  }
  async function activate(target: { shopId: string; generation: string }, configId: string, productId: string) {
    const revisionId = randomUUID();
    const operationId = randomUUID();
    await createConfigRepositoryInternal(database).createRevision({
      shopId: target.shopId,
      configId,
      revisionId,
      schemaVersion: 'm2-published-config-v1',
      publishedValue: {
        version: 'm2-published-config-v1',
        shopId: target.shopId,
        productId,
        revisionId,
        shopCurrency: 'USD',
        methods: [],
        placements: [],
        productionOptions: [],
        pricingRules: [],
      },
    });
    const projection = { policy: 'optional', readiness: 'ready' };
    await withTransaction(database, async (tx) => {
      const publication = createPublicationRepository(tx);
      await publication.request({
        shopId: target.shopId,
        configId,
        operationId,
        revisionId,
        installationGeneration: target.generation,
        expectedProjection: projection,
      });
      await publication.acknowledge(target.shopId, configId, operationId);
      await publication.observe({ shopId: target.shopId, configId, operationId, projection });
      expect(await publication.activate(target.shopId, configId, operationId)).toBe('activated');
    });
  }
  async function row(shopId: string, productId: string) {
    return (
      await sql<{
        draft_version: string;
        updated_at: Date;
        shopify_deleted_at: Date | null;
        shopify_checked_at: Date | null;
      }>`SELECT draft_version::text,updated_at,shopify_deleted_at,shopify_checked_at FROM product_configs
        WHERE shop_id=${shopId} AND external_product_id=${productId}`.execute(database)
    ).rows[0];
  }
  async function deliver(
    target: { shopDomain: string },
    body: string,
    overrides: { apiVersion?: string; triggeredAt?: Date; deliveryId?: string; eventId?: string } = {},
  ) {
    return createShopifyWebhookRepository(database).receive({
      shopDomain: target.shopDomain,
      topic: 'products/delete',
      apiVersion: overrides.apiVersion ?? '2026-07',
      triggeredAt: overrides.triggeredAt ?? new Date(),
      deliveryId: overrides.deliveryId ?? randomUUID(),
      eventId: overrides.eventId ?? randomUUID(),
      name: null,
      rawBody: Buffer.from(body),
    });
  }
  const inboxState = async (id: string) =>
    (await sql<{ state: string }>`SELECT state FROM inbox_messages WHERE id=${id}::uuid`.execute(database)).rows[0]
      ?.state;

  test('the published-product fact skips a product deleted in Shopify', async () => {
    const target = await shop();
    const deleted = await draftConfig(target);
    await activate(target, deleted.configId, deleted.productId);
    expect(await hasPublishedConfig(database, target.shopId)).toBe(true);
    expect(await markShopifyProductDeleted(database, target.shopId, deleted.productId)).toBe(true);
    expect(await hasPublishedConfig(database, target.shopId)).toBe(false);
    const live = await draftConfig(target);
    await activate(target, live.configId, live.productId);
    expect(await hasPublishedConfig(database, target.shopId)).toBe(true);
  });

  test('method reconciliation does not select a deleted product’s setup', async () => {
    const target = await shop();
    const binding = { selectedSetup: { methodBindings: { a: { catalogMethodId: 'method-1' } } } };
    const deleted = await draftConfig(target, productNumber(), binding);
    const live = await draftConfig(target, productNumber(), binding);
    await markShopifyProductDeleted(database, target.shopId, deleted.productId);
    const selected = await withTransaction(database, (tx) =>
      createConfigRepositoryInternal(tx).listSelectedForMethod(target.shopId, 'method-1', true),
    );
    expect(selected.map((config) => config.externalProductId)).toEqual([live.productId]);
  });

  test('marking is idempotent, keeps the first time and leaves the draft version and update time alone', async () => {
    const target = await shop();
    const other = await shop();
    const { productId } = await draftConfig(target);
    await draftConfig(other, productId);
    const before = await row(target.shopId, productId);
    expect(await isShopifyProductDeleted(database, target.shopId, productId)).toBe(false);
    expect(await markShopifyProductDeleted(database, target.shopId, productId)).toBe(true);
    const first = await row(target.shopId, productId);
    expect(first?.shopify_deleted_at).toBeInstanceOf(Date);
    expect(await markShopifyProductDeleted(database, target.shopId, productId)).toBe(true);
    const again = await row(target.shopId, productId);
    expect(again?.shopify_deleted_at).toEqual(first?.shopify_deleted_at);
    expect([again?.draft_version, again?.updated_at]).toEqual([before?.draft_version, before?.updated_at]);
    expect(await isShopifyProductDeleted(database, target.shopId, productId)).toBe(true);
    // Another tenant's setup for the same product number is untouched; an unknown product marks nothing.
    expect((await row(other.shopId, productId))?.shopify_deleted_at).toBeNull();
    expect(await markShopifyProductDeleted(database, target.shopId, productNumber())).toBe(false);
  });

  test('marking works on a deactivated installation whose draft references an upload that is no longer usable', async () => {
    const target = await shop();
    const productId = productNumber();
    const draft = {
      selectedSetup: {
        product: {
          images: [
            {
              id: `upload_${randomUUID()}`,
              url: `https://app.example/api/admin/products/${productId}/media/upload_x`,
              width: 10,
              height: 10,
            },
          ],
        },
      },
    };
    // The fixture skips the row guards to create the state a retired upload leaves behind.
    await withTransaction(database, async (tx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(tx);
      await sql`INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value)
        VALUES(${target.shopId},${randomUUID()},${productId},${CONFIG_DRAFT_STORAGE_VERSION},${JSON.stringify(draft)}::jsonb)`.execute(
        tx,
      );
    });
    await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${target.shopId}`.execute(
      database,
    );
    // A draft rewrite is refused by the upload guard ...
    await expect(
      sql`UPDATE product_configs SET draft_value=jsonb_set(draft_value,'{changed}','true') WHERE shop_id=${target.shopId}`.execute(
        database,
      ),
    ).rejects.toThrow(/active merchant upload authority required/);
    // ... while marking fires none of the guards.
    expect(await markShopifyProductDeleted(database, target.shopId, productId)).toBe(true);
    expect(await isShopifyProductDeleted(database, target.shopId, productId)).toBe(true);
  });

  test('the migration rolls down and up, and up grants the worker role the two columns', async () => {
    const target = await shop();
    const { productId } = await draftConfig(target);
    await markShopifyProductDeleted(database, target.shopId, productId);
    const [up, down] = (
      await readFile(new URL('../migrations/20261214000100_product_shopify_presence.sql', import.meta.url), 'utf8')
    ).split('-- migrate:down');
    const rollback = new Error('rollback');
    const shape = async (tx: Kysely<Database>) => ({
      columns: (
        await sql<{ column_name: string }>`SELECT column_name FROM information_schema.columns
          WHERE table_schema='public' AND table_name='product_configs' AND column_name LIKE 'shopify_%' ORDER BY 1`.execute(
          tx,
        )
      ).rows.map((item) => item.column_name),
      index: (await sql`SELECT 1 FROM pg_indexes WHERE indexname='product_configs_presence_due'`.execute(tx)).rows
        .length,
    });
    await expect(
      database.transaction().execute(async (tx) => {
        await sql.raw(down ?? '').execute(tx);
        expect(await shape(tx)).toEqual({ columns: [], index: 0 });
        const roleExists = (await sql`SELECT 1 FROM pg_roles WHERE rolname='insignia_queue_consume'`.execute(tx)).rows
          .length;
        if (!roleExists) await sql`CREATE ROLE insignia_queue_consume NOLOGIN`.execute(tx);
        await sql.raw((up ?? '').replace('-- migrate:up', '')).execute(tx);
        expect(await shape(tx)).toEqual({ columns: ['shopify_checked_at', 'shopify_deleted_at'], index: 1 });
        const granted = await sql<{ deleted: boolean; checked: boolean; draft: boolean }>`SELECT
          has_column_privilege('insignia_queue_consume','public.product_configs','shopify_deleted_at','UPDATE') AS deleted,
          has_column_privilege('insignia_queue_consume','public.product_configs','shopify_checked_at','UPDATE') AS checked,
          has_column_privilege('insignia_queue_consume','public.product_configs','draft_value','UPDATE') AS draft`.execute(
          tx,
        );
        expect(granted.rows[0]).toEqual({ deleted: true, checked: true, draft: false });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await isShopifyProductDeleted(database, target.shopId, productId)).toBe(true);
  });

  describe('products/delete receipts', () => {
    test('a resolved receipt marks the product and ends processed; a duplicate delivery changes nothing', async () => {
      const target = await shop();
      const { productId } = await draftConfig(target);
      const presence = createProductPresenceRepository(database);
      const delivery = { deliveryId: randomUUID(), eventId: randomUUID(), triggeredAt: new Date() };
      const receipt = await deliver(target, `{"id":${productId}}`, delivery);
      expect(receipt.kind).toBe('received');
      expect(await presence.processDeleteInbox(receipt.id)).toBe('marked');
      expect(await inboxState(receipt.id)).toBe('processed');
      const marked = (await row(target.shopId, productId))?.shopify_deleted_at;
      expect(marked).toBeInstanceOf(Date);
      const duplicate = await deliver(target, `{"id":${productId}}`, delivery);
      expect(duplicate).toMatchObject({ id: receipt.id, kind: 'processed' });
      expect(await presence.processDeleteInbox(receipt.id)).toBe('already_processed');
      expect((await row(target.shopId, productId))?.shopify_deleted_at).toEqual(marked);
    });

    test('Shopify API 2026-10 deliveries are accepted as well as 2026-07', async () => {
      const target = await shop();
      const { productId } = await draftConfig(target);
      const receipt = await deliver(target, `{"id":${productId}}`, { apiVersion: '2026-10' });
      expect(await createProductPresenceRepository(database).processDeleteInbox(receipt.id)).toBe('marked');
    });

    test('an id above 2^53 is read exactly', async () => {
      const target = await shop();
      const exact = '9007199254740993';
      await draftConfig(target, exact);
      await draftConfig(target, '9007199254740992');
      const receipt = await deliver(target, `{"id":${exact}}`);
      expect(await createProductPresenceRepository(database).processDeleteInbox(receipt.id)).toBe('marked');
      expect((await row(target.shopId, exact))?.shopify_deleted_at).toBeInstanceOf(Date);
      expect((await row(target.shopId, '9007199254740992'))?.shopify_deleted_at).toBeNull();
    });

    test('unknown products, malformed bodies, unsupported versions and stale installations end processed with no effect', async () => {
      const target = await shop();
      const { productId } = await draftConfig(target);
      const presence = createProductPresenceRepository(database);
      const outcomes: Record<string, string> = {};
      for (const [name, body, apiVersion] of [
        ['unknown', `{"id":${productNumber()}}`, '2026-07'],
        ['string id', '{"id":"abc"}', '2026-07'],
        ['fraction', `{"id":${productId}.5}`, '2026-07'],
        ['no id', '{"title":"x"}', '2026-07'],
        ['array', `[${productId}]`, '2026-07'],
        ['not json', 'not json', '2026-07'],
        ['version', `{"id":${productId}}`, '2027-01'],
      ] as const) {
        const receipt = await deliver(target, body, { apiVersion });
        outcomes[name] = await presence.processDeleteInbox(receipt.id);
        expect([name, await inboxState(receipt.id)]).toEqual([name, 'processed']);
      }
      expect(outcomes).toEqual({
        unknown: 'unknown_product',
        'string id': 'malformed',
        fraction: 'malformed',
        'no id': 'malformed',
        array: 'malformed',
        'not json': 'malformed',
        version: 'unsupported_version',
      });
      expect((await row(target.shopId, productId))?.shopify_deleted_at).toBeNull();

      // A receipt resolved to generation 1 is stale once the shop reinstalls; it is processed, not deferred.
      const early = await deliver(target, `{"id":${productId}}`);
      await withTransaction(database, (tx) => createTenantRepository(tx).startInstallation(tx, target.shopId));
      expect(await presence.processDeleteInbox(early.id)).toBe('stale');
      expect(await inboxState(early.id)).toBe('processed');
      // A receipt for a shop Insignia does not know resolves to no tenant; it is processed too.
      const unknownShop = await deliver(
        { shopDomain: `m${randomUUID().replaceAll('-', '')}.myshopify.com` },
        `{"id":${productId}}`,
      );
      expect(await presence.processDeleteInbox(unknownShop.id)).toBe('unresolved');
      expect(await inboxState(unknownShop.id)).toBe('processed');
      expect((await row(target.shopId, productId))?.shopify_deleted_at).toBeNull();
    });

    test('a processed receipt raises no retention obligation after its bytes expire', async () => {
      const target = await shop();
      const { productId } = await draftConfig(target);
      const processed = await deliver(target, `{"id":${productId}}`);
      await createProductPresenceRepository(database).processDeleteInbox(processed.id);
      const unprocessed = await deliver(target, `{"id":${productId}}`);
      for (const id of [processed.id, unprocessed.id]) {
        await sql`UPDATE inbox_messages SET purge_after=clock_timestamp() WHERE id=${id}::uuid`.execute(database);
        expect(
          (await sql<{ erased: boolean }>`SELECT expire_shopify_webhook_bytes(${id}::uuid) AS erased`.execute(database))
            .rows[0]?.erased,
        ).toBe(true);
      }
      const pending = (
        await sql<{ id: string }>`SELECT id::text FROM pending_shopify_webhook_obligations(100)`.execute(database)
      ).rows.map((item) => item.id);
      expect(pending).not.toContain(processed.id);
      expect(pending).toContain(unprocessed.id);
    });
  });

  describe('presence sweep', () => {
    test('selects up to 5 shops and 100 due setups each, never checked first, and skips shops it cannot read', async () => {
      const presence = createProductPresenceRepository(database);
      // Older checks from other tests would compete for the 5 shops; mark them checked now.
      await sql`UPDATE product_configs SET shopify_checked_at=clock_timestamp() WHERE shopify_deleted_at IS NULL`.execute(
        database,
      );
      const busy = await shop();
      await credential(busy);
      const products: string[] = [];
      for (let i = 0; i < 102; i++) products.push((await draftConfig(busy)).productId);
      for (const [index, days] of [10, 9, 8].entries())
        await sql`UPDATE product_configs SET shopify_checked_at=clock_timestamp()-make_interval(days=>${days})
          WHERE shop_id=${busy.shopId} AND external_product_id=${products[index]}`.execute(database);
      await sql`UPDATE product_configs SET shopify_checked_at=clock_timestamp()-interval '1 day'
        WHERE shop_id=${busy.shopId} AND external_product_id=${products[3]}`.execute(database);
      await markShopifyProductDeleted(database, busy.shopId, products[4]!);
      const reauth = await shop();
      await credential(reauth, 'reauth-required');
      await draftConfig(reauth);
      const missing = await shop();
      await draftConfig(missing);
      const inactive = await shop();
      await credential(inactive);
      await draftConfig(inactive);
      await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${inactive.shopId}`.execute(
        database,
      );
      const due = await presence.selectDue();
      const ours = due.filter((batch) =>
        ([busy.shopId, reauth.shopId, missing.shopId, inactive.shopId] as string[]).includes(batch.shopId),
      );
      expect(ours.map((batch) => batch.shopId)).toEqual([busy.shopId]);
      const batch = ours[0]!;
      expect(batch).toMatchObject({ installationGeneration: '1', shopGid: `gid://shopify/Shop/${busy.shopifyShopId}` });
      expect(batch.productIds).toHaveLength(100);
      // Never checked first (97 of them), then the oldest checks; the day-old check and the marked setup are not due.
      expect(batch.productIds.slice(97)).toEqual(products.slice(0, 3));
      expect(batch.productIds).not.toContain(products[3]);
      expect(batch.productIds).not.toContain(products[4]);
      expect(due.length).toBeLessThanOrEqual(5);
      // An excluded shop is not selected.
      expect((await presence.selectDue({ excludeShopIds: [busy.shopId] })).map((item) => item.shopId)).not.toContain(
        busy.shopId,
      );
    });

    test('applies one batch: missing products are marked, present ones checked; a stale installation writes nothing', async () => {
      const presence = createProductPresenceRepository(database);
      const target = await shop();
      await credential(target);
      const gone = await draftConfig(target);
      const kept = await draftConfig(target);
      const before = await row(target.shopId, kept.productId);
      const batch = {
        shopId: target.shopId,
        installationGeneration: '1',
        shopGid: `gid://shopify/Shop/${target.shopifyShopId}`,
        productIds: [gone.productId, kept.productId],
      };
      expect(await presence.apply(batch, { deleted: [gone.productId], present: [kept.productId] })).toBe('applied');
      expect((await row(target.shopId, gone.productId))?.shopify_deleted_at).toBeInstanceOf(Date);
      const after = await row(target.shopId, kept.productId);
      expect(after?.shopify_deleted_at).toBeNull();
      expect(after?.shopify_checked_at).toBeInstanceOf(Date);
      expect([after?.draft_version, after?.updated_at]).toEqual([before?.draft_version, before?.updated_at]);
      // Ids outside the batch are refused.
      await expect(presence.apply(batch, { deleted: [productNumber()], present: [] })).rejects.toThrow();

      const reinstalled = await shop();
      const old = await draftConfig(reinstalled);
      await withTransaction(database, (tx) => createTenantRepository(tx).startInstallation(tx, reinstalled.shopId));
      expect(
        await presence.apply(
          {
            shopId: reinstalled.shopId,
            installationGeneration: '1',
            shopGid: `gid://shopify/Shop/${reinstalled.shopifyShopId}`,
            productIds: [old.productId],
          },
          { deleted: [old.productId], present: [] },
        ),
      ).toBe('stale');
      expect((await row(reinstalled.shopId, old.productId))?.shopify_deleted_at).toBeNull();
    });

    test('the worker role from queue-roles.sql can mark and check, and nothing else on the setup', async () => {
      const target = await shop();
      await credential(target);
      const { productId } = await draftConfig(target);
      const receiptProduct = await draftConfig(target);
      const receipt = await deliver(target, `{"id":${receiptProduct.productId}}`);
      const role = `presence_worker_${randomUUID().replaceAll('-', '')}`;
      const grants = (await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8'))
        .split('-- Existing M3 uninstall/credential consumers, through the reviewed durable repositories.')[1]!
        .replace(/\nCOMMIT;\s*$/, '')
        .replaceAll('insignia_queue_consume', role);
      const owner = new Pool({ connectionString: process.env.DATABASE_URL });
      await owner.query(`CREATE ROLE ${role} NOLOGIN`);
      await owner.query(grants);
      const workerPool = new Pool({ connectionString: process.env.DATABASE_URL, options: `-c role=${role}` });
      const worker = createDurableCore(workerPool);
      try {
        const privileges = await workerPool.query<{ column: string; update: boolean }>(
          `SELECT attname AS column, has_column_privilege(current_user,'public.product_configs',attname,'UPDATE') AS update
           FROM pg_attribute WHERE attrelid='public.product_configs'::regclass AND attnum>0 AND NOT attisdropped
           AND has_column_privilege(current_user,'public.product_configs',attname,'UPDATE') ORDER BY attname`,
        );
        expect(privileges.rows.map((item) => item.column)).toEqual([
          'effective_operation_id',
          'effective_revision_id',
          'publication_sequence',
          'shopify_checked_at',
          'shopify_deleted_at',
          'updated_at',
          'waiting_prices',
        ]);
        expect(await worker.productPresence.processDeleteInbox(receipt.id)).toBe('marked');
        const [batch] = (await worker.productPresence.selectDue()).filter((item) => item.shopId === target.shopId);
        expect(batch?.productIds).toEqual([productId]);
        expect(await worker.productPresence.apply(batch!, { deleted: [], present: [productId] })).toBe('applied');
        await expect(
          workerPool.query('UPDATE product_configs SET draft_version=draft_version WHERE shop_id=$1', [target.shopId]),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await worker.close();
        await owner.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
        await owner.end();
      }
      expect((await row(target.shopId, receiptProduct.productId))?.shopify_deleted_at).toBeInstanceOf(Date);
      expect((await row(target.shopId, productId))?.shopify_checked_at).toBeInstanceOf(Date);
    });
  });
});
