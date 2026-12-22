import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { type Kysely, sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { type Database, withTransaction } from '../src/client/database.js';
import { createDurableCore } from '../src/index.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../src/repositories/config.js';
import {
  createLeftoverProductFieldsRepository,
  type LeftoverFieldsPage,
  leftoverFieldsFencedUntil,
} from '../src/repositories/leftover-product-fields.js';
import { createPublicationRepository } from '../src/repositories/publication.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { openTestDatabase } from './support/postgres.js';

/** After a reinstall the worker removes the product fields the earlier installation left; this is its place and fence. */
describe.runIf(Boolean(process.env.DATABASE_URL))('leftover product fields', () => {
  let database: Kysely<Database>;
  let leftovers: ReturnType<typeof createLeftoverProductFieldsRepository>;
  let nextProduct = 700_000 + Math.floor(Math.random() * 100_000);
  beforeAll(async () => {
    database = await openTestDatabase();
    leftovers = createLeftoverProductFieldsRepository(database);
  });
  afterAll(async () => {
    await database?.destroy();
  });
  beforeEach(async () => {
    // Shops other tests reinstalled would compete for the 5 shops of a pass.
    await leftovers.selectDue({ shops: 1 });
    await sql`UPDATE leftover_product_fields SET next_at=NULL`.execute(database);
  });

  type Shop = { shopId: string; shopifyShopId: string };
  async function shop(): Promise<Shop> {
    const shopId = randomUUID();
    const shopifyShopId = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 13)}`).toString();
    await withTransaction(database, (tx) =>
      createTenantRepository(tx).createShop(tx, {
        shopId,
        shopDomain: `m${shopId.replaceAll('-', '')}.myshopify.com`,
        shopifyShopId,
      }),
    );
    await credential(shopId, '1');
    return { shopId, shopifyShopId };
  }
  async function credential(shopId: string, generation: string) {
    await sql`INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
      VALUES(${shopId},${generation}::bigint,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_products','synthetic','{}','{}')`.execute(
      database,
    );
  }
  const uninstall = ({ shopId }: Shop) =>
    sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${shopId} AND deactivated_at IS NULL`.execute(
      database,
    );
  async function reinstall(target: Shop, generation: string) {
    await uninstall(target);
    await withTransaction(database, (tx) => createTenantRepository(tx).startInstallation(tx, target.shopId));
    await credential(target.shopId, generation);
  }
  const generationHex = async ({ shopId }: Shop, generation: number) =>
    (
      await sql<{
        hex: string;
      }>`SELECT replace(authorization_generation::text,'-','') AS hex FROM installation_generations
        WHERE shop_id=${shopId} AND generation=${generation}::bigint`.execute(database)
    ).rows[0]!.hex;
  const due = async ({ shopId }: Shop): Promise<LeftoverFieldsPage | undefined> =>
    (await leftovers.selectDue({ shops: 5 })).find((page) => page.shopId === shopId);
  const row = async ({ shopId }: Shop) =>
    (
      await sql<{
        generation: string;
        next_at: Date | null;
        after_cursor: string | null;
        skipped: boolean;
        rereads: number;
        fenced_products: string[];
      }>`SELECT installation_generation::text AS generation,next_at,after_cursor,skipped,rereads,fenced_products
        FROM leftover_product_fields WHERE shop_id=${shopId}`.execute(database)
    ).rows[0];
  const fencedUntil = (target: Shop, product: string) => leftoverFieldsFencedUntil(database, target.shopId, product);
  const expireFence = ({ shopId }: Shop) =>
    sql`UPDATE leftover_product_fields SET fenced_until=clock_timestamp()-interval '1 second' WHERE shop_id=${shopId}`.execute(
      database,
    );

  test('a first installation has nothing to remove; a reinstalled shop starts at its first product', async () => {
    const target = await shop();
    expect(await due(target)).toBeUndefined();
    expect(await row(target)).toBeUndefined();
    await reinstall(target, '2');
    expect(await due(target)).toEqual({
      shopId: target.shopId,
      installationGeneration: '2',
      shopGid: `gid://shopify/Shop/${target.shopifyShopId}`,
      after: null,
      rereads: 0,
      endedGenerations: [await generationHex(target, 1)],
    });
  });

  test('a shop whose credential is missing, or that is backing off, is not due', async () => {
    const target = await shop();
    await reinstall(target, '2');
    expect(
      (await leftovers.selectDue({ shops: 5, excludeShopIds: [target.shopId] })).map((p) => p.shopId),
    ).not.toContain(target.shopId);
    await sql`DELETE FROM shop_credentials WHERE shop_id=${target.shopId} AND installation_generation=2`.execute(
      database,
    );
    expect(await due(target)).toBeUndefined();
  });

  test('the place in the products survives a restart and ends after the last page', async () => {
    const target = await shop();
    await reinstall(target, '2');
    const first = (await due(target))!;
    await leftovers.advance(first, 'cursor-1');
    // A second worker still on the first page changes nothing.
    await leftovers.advance(first, 'cursor-other');
    const second = (await due(target))!;
    expect(second.after).toBe('cursor-1');
    expect(await leftovers.fence(first, ['1'])).toBeNull();
    await leftovers.advance(second, null);
    expect(await due(target)).toBeUndefined();
    expect(await row(target)).toMatchObject({ next_at: null, after_cursor: null });
  });

  test('a second reinstall starts over with both ended generations and never the live one', async () => {
    const target = await shop();
    await reinstall(target, '2');
    const old = (await due(target))!;
    await leftovers.advance(old, null);
    await reinstall(target, '3');
    // A pass of the second installation that is still running can fence nothing any more.
    expect(await leftovers.fence(old, ['1'])).toBeNull();
    const page = (await due(target))!;
    expect(page).toMatchObject({ installationGeneration: '3', after: null });
    expect(page.endedGenerations).toEqual([await generationHex(target, 1), await generationHex(target, 2)]);
    expect(page.endedGenerations).not.toContain(await generationHex(target, 3));
  });

  test('the row goes with the installation, without the worker and with its products', async () => {
    const target = await shop();
    await reinstall(target, '2');
    const page = (await due(target))!;
    expect((await leftovers.fence(page, ['1']))?.products).toEqual(['1']);
    expect(await row(target)).toMatchObject({ fenced_products: ['1'] });
    await uninstall(target);
    expect(await row(target)).toBeUndefined();
    // A pass that was still running brings nothing back.
    expect(await due(target)).toBeUndefined();
    expect(await leftovers.fence(page, ['1'])).toBeNull();
    await leftovers.advance(page, 'cursor-1');
    expect(await row(target)).toBeUndefined();
    await withTransaction(database, (tx) => createTenantRepository(tx).startInstallation(tx, target.shopId));
    await credential(target.shopId, '3');
    expect(await due(target)).toMatchObject({ installationGeneration: '3', after: null });
    // The app can be installed again before its uninstall was seen.
    expect((await leftovers.fence((await due(target))!, ['1']))?.products).toEqual(['1']);
    await withTransaction(database, (tx) => createTenantRepository(tx).startInstallation(tx, target.shopId));
    expect(await row(target)).toBeUndefined();
  });

  test('a worker that stalled lifts only its own fence', async () => {
    const target = await shop();
    await reinstall(target, '2');
    const page = (await due(target))!;
    const stalled = (await leftovers.fence(page, ['1']))!;
    await expireFence(target);
    const current = (await leftovers.fence(page, ['1']))!;
    await leftovers.release(page, stalled);
    expect(await fencedUntil(target, '1')).toBeInstanceOf(Date);
    // Its place may have moved on; the fence still ends with the worker that set it.
    await leftovers.advance(page, 'cursor-1');
    await leftovers.release(page, current);
    expect(await fencedUntil(target, '1')).toBeNull();
  });

  test('a fence names its products only, blocks a second pass, and ends by release or by time', async () => {
    const target = await shop();
    await reinstall(target, '2');
    const page = (await due(target))!;
    expect((await leftovers.fence(page, ['1', '2']))?.products).toEqual(['1', '2']);
    const until = await fencedUntil(target, '2');
    expect(until!.getTime() - Date.now()).toBeGreaterThan(100_000);
    expect(await fencedUntil(target, '3')).toBeNull();
    // As after a crash: nobody released it, so the page waits.
    expect(await due(target)).toBeUndefined();
    expect(await leftovers.fence(page, ['1', '2'])).toBeNull();
    await expireFence(target);
    expect(await fencedUntil(target, '2')).toBeNull();
    expect(await due(target)).toEqual(page);
    const fence = (await leftovers.fence(page, ['1']))!;
    expect(fence.products).toEqual(['1']);
    await leftovers.release(page, fence);
    expect(await fencedUntil(target, '1')).toBeNull();
    expect(await due(target)).toEqual(page);
  });

  test('a product with an open publication is skipped and looked at again later, each time after a longer wait', async () => {
    const target = await shop();
    const products = [String(nextProduct++), String(nextProduct++), String(nextProduct++)] as const;
    await reinstall(target, '2');
    const configs = createConfigRepositoryInternal(database);
    const [open, recorded] = [randomUUID(), randomUUID()];
    for (const [configId, productId] of [
      [open, products[0]],
      [recorded, products[1]],
    ] as const) {
      await configs.createConfig({
        shopId: target.shopId,
        configId,
        externalProductId: productId,
        draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
        draftValue: {},
      });
      await configs.createRevision({
        shopId: target.shopId,
        configId,
        revisionId: configId,
        schemaVersion: 'm2-published-config-v1',
        publishedValue: {
          version: 'm2-published-config-v1',
          shopId: target.shopId,
          productId,
          revisionId: configId,
          shopCurrency: 'USD',
          methods: [],
          placements: [],
          productionOptions: [],
          pricingRules: [],
        },
      });
    }
    await withTransaction(database, (tx) =>
      createPublicationRepository(tx).request({
        shopId: target.shopId,
        configId: open,
        operationId: open,
        revisionId: open,
        installationGeneration: '2',
        expectedProjection: { policy: 'required', readiness: 'ready' },
      }),
    );
    // A publish that is recorded but has not prepared its first step yet.
    await withTransaction(database, async (tx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(tx);
      await sql`INSERT INTO m5_current_publication_pointer(shop_id,config_id,revision_id,installation_generation,source_draft_version,idempotency_key)
        VALUES(${target.shopId},${recorded},${recorded},2,1,'synthetic')`.execute(tx);
    });
    let page = (await due(target))!;
    for (const hours of [1, 2, 4, 8, 16, 24, 24]) {
      const fence = (await leftovers.fence(page, products))!;
      expect(fence.products).toEqual([products[2]]);
      await leftovers.release(page, fence);
      await leftovers.advance(page, null);
      const waiting = await row(target);
      expect(waiting).toMatchObject({ after_cursor: null, skipped: false });
      expect((waiting!.next_at!.getTime() - Date.now()) / 3_600_000).toBeCloseTo(hours, 1);
      expect(await due(target)).toBeUndefined();
      // A second worker that stalled in the same round leaves the next one planned, also once that is due.
      await leftovers.advance(page, null);
      expect(await row(target)).toEqual(waiting);
      await sql`UPDATE leftover_product_fields SET next_at=clock_timestamp() WHERE shop_id=${target.shopId}`.execute(
        database,
      );
      await leftovers.advance(page, null);
      page = (await due(target))!;
      expect(page).toBeDefined();
    }
    // A round that leaves nothing out is the last one.
    await leftovers.advance(page, null);
    expect(await row(target)).toMatchObject({ next_at: null });
  });

  test('the worker role from queue-roles.sql can run a whole page', async () => {
    const target = await shop();
    await reinstall(target, '2');
    const role = `leftover_worker_${randomUUID().replaceAll('-', '')}`;
    const grants = (await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8'))
      .split('-- Existing M3 uninstall/credential consumers, through the reviewed durable repositories.')[1]!
      .replace(/\nCOMMIT;\s*$/, '')
      .replaceAll('insignia_queue_consume', role);
    const owner = new Pool({ connectionString: process.env.DATABASE_URL });
    await owner.query(`CREATE ROLE ${role} NOLOGIN`);
    await owner.query(grants);
    const worker = createDurableCore(
      new Pool({ connectionString: process.env.DATABASE_URL, options: `-c role=${role}` }),
    );
    try {
      const store = worker.leftoverProductFields;
      const page = (await store.selectDue({ shops: 5 })).find((item) => item.shopId === target.shopId)!;
      const fence = (await store.fence(page, ['1']))!;
      expect(fence.products).toEqual(['1']);
      await store.release(page, fence);
      await store.advance(page, null);
      expect(await row(target)).toMatchObject({ next_at: null });
    } finally {
      await worker.close();
      await owner.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      await owner.end();
    }
  });
});
