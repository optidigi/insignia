import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type Database, withTransaction } from '../src/client/database.js';
import type { DurableCore } from '../src/index.js';
import { markShopifyProductDeleted } from '../src/repositories/product-presence.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { openTestDatabase, openTestDurableCore } from './support/postgres.js';

type Scope = { shopId: string; installationGeneration: string };
type Sale = { product: string; quantity?: number; daysAgo?: number; cancelled?: boolean; test?: boolean };

describe.runIf(Boolean(process.env.DATABASE_URL))('#1332: the products a plan includes', () => {
  let database: Kysely<Database>;
  let core: DurableCore;
  beforeAll(async () => {
    database = await openTestDatabase();
    core = openTestDurableCore();
  });
  afterAll(async () => {
    await core?.close();
    await database?.destroy();
  });

  async function shop(): Promise<Scope> {
    const shopId = randomUUID();
    await withTransaction(database, (tx) =>
      createTenantRepository(tx).createShop(tx, {
        shopId,
        shopDomain: `i${shopId.replaceAll('-', '')}.myshopify.com`,
        shopifyShopId: BigInt(`0x${shopId.replaceAll('-', '').slice(0, 13)}`).toString(),
      }),
    );
    return { shopId, installationGeneration: '1' };
  }
  /** Published products, written as rows: their publication itself is tested elsewhere. */
  async function publish(scope: Scope, products: readonly string[], at = 'clock_timestamp()') {
    await withTransaction(database, async (tx) => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx);
      const revision = randomUUID();
      const list = sql`unnest(${[...products]}::text[]) WITH ORDINALITY AS p(id,n)`;
      const when = sql`${sql.raw(at)}+p.n*interval '1 microsecond'`;
      await sql`INSERT INTO config_revisions(shop_id,config_id,revision_id,schema_version,published_value,content_hash,created_at)
        SELECT ${scope.shopId},'c'||p.id,${revision}||p.id,'v','{}',repeat('a',64),${when} FROM ${list}`.execute(tx);
      await sql`INSERT INTO publication_operations(shop_id,config_id,operation_id,revision_id,installation_generation,operation_sequence,
          expected_projection,expected_projection_digest,status,acknowledged_at,observed_at,observed_projection,observed_projection_digest,activated_at)
        SELECT ${scope.shopId},'c'||p.id,${revision}||p.id,${revision}||p.id,${scope.installationGeneration}::bigint,1,
          '{"mode":"required"}',repeat('b',64),'activated',now(),now(),'{"mode":"required"}',repeat('b',64),now() FROM ${list}`.execute(
        tx,
      );
      await sql`INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value,publication_sequence,effective_revision_id,effective_operation_id)
        SELECT ${scope.shopId},'c'||p.id,p.id,'v','{}',1,${revision}||p.id,${revision}||p.id FROM ${list}`.execute(tx);
    });
  }
  let orders = 0;
  /** One order per sale, or one order of several sales. */
  async function sell(scope: Scope, ...sales: (Sale | Sale[])[]) {
    await withTransaction(database, async (tx) => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx);
      for (const order of sales) {
        const lines = Array.isArray(order) ? order : [order];
        const [first] = lines;
        const purchase = randomUUID();
        await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
          VALUES(${purchase}::uuid,${scope.shopId},1,${`gid://shopify/Order/${++orders}`},clock_timestamp()-${first?.daysAgo ?? 1}*interval '1 day','USD',1,${first?.test ?? false})`.execute(
          tx,
        );
        for (const [index, line] of lines.entries())
          await sql`INSERT INTO purchase_lines VALUES(${scope.shopId},1,${purchase}::uuid,${randomUUID()}::uuid,${`gid://shopify/LineItem/${index + 1}`},${index},${line.product},'1',${line.quantity ?? 1},1)`.execute(
            tx,
          );
        for (const [minutes, cancelled] of [
          [0, false],
          [1, first?.cancelled ?? false],
        ] as const)
          await sql`INSERT INTO purchase_observations VALUES(${randomUUID()}::uuid,${scope.shopId},1,${purchase}::uuid,
            now()+${minutes}*interval '1 minute',now(),repeat(${minutes ? 'd' : 'c'},64),'PAID',${cancelled ? new Date() : null},NULL)`.execute(
            tx,
          );
      }
    });
  }
  const included = async (scope: Scope, places: number) => (await core.includedProducts.read(scope, places)).productIds;
  /** As a publish command does it: under the shop's lock. */
  const take = (scope: Scope, places: number, product: string, gone?: string[]) =>
    core.transactions.run(async (tx) => {
      await core.tenants.lockActiveAuthorizationScope(tx, scope);
      return core.includedProducts.take(tx, scope, places, product, gone);
    });
  const chooseOver = (scope: Scope, places: number, products: string[], version: string) =>
    core.transactions.run(async (tx) => {
      await core.tenants.lockActiveAuthorizationScope(tx, scope);
      return core.includedProducts.choose(tx, scope, places, products, version);
    });
  const seen = async (scope: Scope, places: number) => (await core.includedProducts.upcoming(scope, places)).version;
  const choose = async (scope: Scope, places: number, products: string[]) =>
    expect(await chooseOver(scope, places, products, await seen(scope, places))).toBe('chosen');
  const freeProduct = async (scope: Scope) =>
    (
      await sql<{ free_product_id: string | null }>`SELECT free_product_id FROM merchant_preferences
        WHERE shop_id=${scope.shopId} AND free_product_generation=${scope.installationGeneration}::bigint`.execute(
        database,
      )
    ).rows[0]?.free_product_id ?? null;
  /** What an image from before this migration writes for a choice or a Free publish. */
  const olderImageChooses = (scope: Scope, product: string) =>
    sql`INSERT INTO merchant_preferences (shop_id, free_product_id, free_product_generation)
      VALUES (${scope.shopId}, ${product}, ${scope.installationGeneration}::bigint) ON CONFLICT(shop_id) DO UPDATE
      SET free_product_id=excluded.free_product_id, free_product_generation=excluded.free_product_generation,
        updated_at=clock_timestamp()`.execute(database);
  const numbers = (count: number) => Array.from({ length: count }, (_, index) => String(1001 + index));

  test.each([4, 60, 800])('plans of 1, 3 and 25 keep the best sellers of %i products', async (count) => {
    const scope = await shop();
    const products = numbers(count);
    await publish(scope, products);
    const [a = '', b = '', c = '', d = ''] = products.slice(-4);
    await sell(
      scope,
      ...[d, d, d].map((product) => ({ product })),
      // The same number of orders: more items go first.
      ...[c, c].map((product) => ({ product, quantity: 5 })),
      ...[b, b].map((product) => ({ product, quantity: 1 })),
    );
    // One statement for the order of all products, whatever their number.
    expect(await included(scope, 1)).toEqual([d]);
    expect(await included(scope, 3)).toEqual([d, c, b]);
    const fill = products.filter((id) => ![b, c, d].includes(id)).slice(0, 22);
    expect(await included(scope, 25)).toEqual([d, c, b, ...fill]);
    if (count === 4) expect(await included(scope, 25)).toContain(a);
  });

  test('best sellers: 30 days, test orders count, cancelled ones and repeated lines do not', async () => {
    const scope = await shop();
    await publish(scope, ['11', '12', '13', '14', '15']);
    await sell(
      scope,
      ...['15', '15', '15'].map((product) => ({ product, daysAgo: 31 })),
      ...['14', '14', '14'].map((product) => ({ product, cancelled: true })),
      // Two lines of one order are one order.
      [
        { product: '13', quantity: 9 },
        { product: '13', quantity: 9 },
      ],
      { product: 'gid://shopify/Product/12', test: true },
      { product: '12', test: true },
    );
    expect(await included(scope, 3)).toEqual(['12', '13', '11']);
    // Published at the same moment: the lower product number goes first, as a number.
    const tie = await shop();
    for (const id of ['1000', '999']) await publish(tie, [id], "'2026-12-01T00:00:00Z'::timestamptz");
    expect(await included(tie, 1)).toEqual(['999']);
  });

  test('the automatic choice is stored once and does not follow later sales', async () => {
    const scope = await shop();
    await publish(scope, ['21', '22', '23']);
    await sell(scope, { product: '22' });
    expect(await included(scope, 1)).toEqual(['22']);
    await sell(scope, { product: '23' }, { product: '23' });
    expect(await included(scope, 1)).toEqual(['22']);
    const { rows } = await sql<{ at: string }>`SELECT included_products->'1'->>'at' AS at FROM merchant_preferences
      WHERE shop_id=${scope.shopId}`.execute(database);
    await included(scope, 1);
    expect(
      (
        await sql<{ at: string }>`SELECT included_products->'1'->>'at' AS at FROM merchant_preferences
          WHERE shop_id=${scope.shopId}`.execute(database)
      ).rows,
    ).toEqual(rows);
  });

  test('without a published product nothing is stored, and first publishes take the free places', async () => {
    const scope = await shop();
    expect(await core.includedProducts.read(scope, 3)).toEqual({ productIds: [], freedIds: [], chosen: false });
    for (const id of ['31', '32', '33']) expect(await take(scope, 3, id)).toBe('included');
    expect(await take(scope, 3, '34')).toBe('full');
    expect(await take(scope, 3, '32')).toBe('included');
    expect(await included(scope, 3)).toEqual(['31', '32', '33']);
  });

  test('after a bigger plan the best sellers stay, not the first publish; the owner’s choice does stay', async () => {
    const scope = await shop();
    const chosen = await shop();
    for (const target of [scope, chosen]) {
      expect(await take(target, 1, '41')).toBe('included');
      await publish(target, ['41'], "clock_timestamp()-interval '1 hour'");
      if (target === chosen) await choose(target, 1, ['41']);
      expect(await included(target, 1)).toEqual(['41']);
      // On a plan without a number nothing is asked here, and other products are published.
      await publish(target, ['42', '43']);
      await sell(target, { product: '43' });
    }
    expect(await core.includedProducts.upcoming(scope, 1)).toEqual({
      productIds: ['43'],
      freedIds: [],
      chosen: false,
      version: expect.any(String),
    });
    expect(await included(scope, 1)).toEqual(['43']);
    expect(await included(chosen, 1)).toEqual(['41']);
  });

  test('a choice for a coming plan changes nothing on the current one', async () => {
    const scope = await shop();
    await publish(scope, ['51', '52', '53', '54']);
    await choose(scope, 3, ['51', '52', '53']);
    await choose(scope, 1, ['54']);
    expect(await included(scope, 3)).toEqual(['51', '52', '53']);
    expect(await included(scope, 1)).toEqual(['54']);
    // Back on the bigger plan: the same products again, without publishing.
    expect(await included(scope, 3)).toEqual(['51', '52', '53']);
    // An installation sees nothing of an earlier one.
    expect(await core.includedProducts.upcoming({ ...scope, installationGeneration: '2' }, 3)).toMatchObject({
      chosen: false,
      version: 'none',
    });
  });

  test('a choice ends once a plan is in force that every product fits, and the next smaller plan asks again', async () => {
    const scope = await shop();
    const other = await shop();
    const over = (target: Scope, ago = 0) =>
      core.includedProducts.endChoices(target, null, new Date(Date.now() - ago).toISOString());
    await over(scope);
    await publish(scope, ['41', '42', '43'], "clock_timestamp()-interval '1 hour'");
    await choose(scope, 1, ['42']);
    await choose(scope, 2, ['41', '42']);
    await publish(other, ['41', '42']);
    await choose(other, 1, ['41']);
    const chosen = async (places: number, target = scope) => {
      const { productIds, chosen } = await core.includedProducts.read(target, places);
      return [productIds, chosen];
    };
    // An answer about the plan from before the choice says nothing about it.
    await over(scope, 60_000);
    expect(await chosen(1)).toEqual([['42'], true]);
    const version = await seen(scope, 1);
    await over(scope);
    // The same products, but nobody chose them for a later plan. The Free product of an older image stays, too.
    expect(await chosen(1)).toEqual([['42'], false]);
    expect(await chosen(2)).toEqual([['41', '42'], false]);
    expect(await seen(scope, 1)).toBe(version);
    expect(await freeProduct(scope)).toBe('42');
    expect(await chosen(1, other)).toEqual([['41'], true]);
    // The choice for that later plan counts again.
    await choose(scope, 1, ['43']);
    expect(await chosen(1)).toEqual([['43'], true]);
  });

  test('a choice of an older image ends in the same way', async () => {
    const scope = await shop();
    await publish(scope, ['91', '92'], "clock_timestamp()-interval '1 hour'");
    await olderImageChooses(scope, '92');
    await core.includedProducts.endChoices(scope, null, new Date(Date.now() + 1000).toISOString());
    expect(await core.includedProducts.read(scope, 1)).toEqual({ productIds: ['92'], freedIds: [], chosen: false });
    expect(await freeProduct(scope)).toBe('92');
  });

  test('a choice stays while a product outside it is being taken off, because that can be undone', async () => {
    const scope = await shop();
    const seenNow = () => core.includedProducts.endChoices(scope, 1, new Date().toISOString());
    await publish(scope, ['41', '42']);
    await choose(scope, 1, ['41']);
    await command(scope, '42', 'optional', 'working');
    expect(await core.includedProducts.published(scope.shopId)).toEqual([{ productId: '41', orders: 0 }]);
    await seenNow();
    expect((await core.includedProducts.read(scope, 1)).chosen).toBe(true);
    await command(scope, '42', 'optional', 'done');
    await seenNow();
    expect(await core.includedProducts.read(scope, 1)).toEqual({ productIds: ['41'], freedIds: [], chosen: false });
  });

  test('a choice is saved only over the one that was seen', async () => {
    const scope = await shop();
    await publish(scope, ['151', '152', '153', '154']);
    // Before the plan starts nothing is stored, and looking stores nothing.
    const opened = await seen(scope, 2);
    expect(opened).toBe('none');
    expect(await seen(scope, 2)).toBe('none');
    expect(await chooseOver(scope, 2, ['151', '152'], opened)).toBe('chosen');
    // A second window, opened before that, changes nothing. The first one sent again is no conflict.
    expect(await chooseOver(scope, 2, ['153'], opened)).toBe('changed');
    expect(await chooseOver(scope, 2, ['152', '151'], opened)).toBe('chosen');
    expect(await included(scope, 2)).toEqual(['151', '152']);
    // A publish that filled a place counts too, and so does a choice by an older image.
    const one = await seen(scope, 1);
    await olderImageChooses(scope, '154');
    expect(await chooseOver(scope, 1, ['153'], one)).toBe('changed');
    // A product without a setup can't be chosen.
    expect(await chooseOver(scope, 1, ['999'], await seen(scope, 1))).toBe('changed');
    await choose(scope, 1, ['153']);
    expect(await included(scope, 1)).toEqual(['153']);
  });

  test('a product deleted in Shopify holds no place', async () => {
    const scope = await shop();
    await publish(scope, ['61', '62', '63', '64']);
    expect(await included(scope, 2)).toEqual(['61', '62']);
    await markShopifyProductDeleted(database, scope.shopId, '61');
    // Nobody chose: the next best seller takes the place, and the other one stays.
    await sell(scope, { product: '64' });
    expect(await included(scope, 2)).toEqual(['62', '64']);
    // The owner's choice is only filled by a publish.
    await choose(scope, 3, ['62', '63', '64']);
    await markShopifyProductDeleted(database, scope.shopId, '63');
    expect(await core.includedProducts.read(scope, 3)).toEqual({
      productIds: ['62', '64'],
      freedIds: ['63'],
      chosen: true,
    });
    expect(await take(scope, 3, '65')).toBe('included');
    expect(await take(scope, 3, '66')).toBe('full');
    // Deleted, but Insignia only just heard it: the publish that needs the place takes it and marks the setup.
    expect(await take(scope, 3, '66', ['62', '999'])).toBe('included');
    expect(await included(scope, 3)).toEqual(['64', '65', '66']);
    expect(await core.configs.isShopifyDeleted(scope.shopId, '62')).toBe(true);
    // A chosen product that is there again after the publish was checked keeps its place.
    expect(await take(scope, 3, '67', ['61'])).toBe('full');
  });

  /** The next publish (`required`) or take-off (`optional`) of a product, written as rows, as far as `stage`: recorded,
   * working in Shopify, final but still being put back on sale, done, stopped for support, or undone. */
  type Stage = 'recorded' | 'working' | 'restoring' | 'done' | 'stopped' | 'undone';
  async function command(scope: Scope, product: string, mode: 'required' | 'optional', stage: Stage) {
    const { shopId, installationGeneration } = scope;
    const config = `c${product}`;
    const id = randomUUID();
    const final = stage === 'restoring' || stage === 'done';
    const kind = { working: 'HELD', restoring: 'RESTORATION_PENDING', done: 'RESTORED', stopped: 'OPERATOR_HOLD' };
    const hold = JSON.stringify({
      version: 'm5-availability-hold-v1',
      operationId: id,
      before: { scope: { shopId } },
    });
    const projection = JSON.stringify({ mode });
    await withTransaction(database, async (tx) => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx);
      await sql`INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value,publication_sequence)
        VALUES(${shopId},${config},${product},'v','{}',0) ON CONFLICT DO NOTHING`.execute(tx);
      await sql`DELETE FROM m5_current_publication_pointer WHERE shop_id=${shopId} AND config_id=${config}`.execute(tx);
      await sql`INSERT INTO config_revisions(shop_id,config_id,revision_id,schema_version,published_value,content_hash)
        VALUES(${shopId},${config},${id},'v','{}',repeat('a',64))`.execute(tx);
      await sql`INSERT INTO config_revision_geometry(shop_id,config_id,revision_id,schema_version,geometry_value,content_hash,mode)
        VALUES(${shopId},${config},${id},'v','{}',repeat('a',64),${mode})`.execute(tx);
      if (stage !== 'undone')
        await sql`INSERT INTO m5_current_publication_pointer(shop_id,config_id,revision_id,installation_generation,source_draft_version,idempotency_key)
          VALUES(${shopId},${config},${id},${installationGeneration}::bigint,1,${id})`.execute(tx);
      if (stage === 'recorded') return;
      await sql`UPDATE product_configs SET publication_sequence=publication_sequence+1
        WHERE shop_id=${shopId} AND config_id=${config}`.execute(tx);
      await sql`INSERT INTO publication_operations(shop_id,config_id,operation_id,revision_id,installation_generation,operation_sequence,
          expected_projection,expected_projection_digest,status,acknowledged_at,observed_at,observed_projection,observed_projection_digest,
          activated_at,failed_at,failure_class,availability_resolved_at)
        SELECT ${shopId},${config},${id},${id},${installationGeneration}::bigint,publication_sequence,${projection}::jsonb,repeat('b',64),
          ${final ? 'activated' : stage === 'undone' ? 'failed' : 'requested'},
          ${final ? sql`now(),now(),${projection}::jsonb,repeat('b',64),now()` : sql`NULL,NULL,NULL,NULL,NULL`},
          ${stage === 'undone' ? sql`now(),'publication-abandoned',now()` : sql`NULL,NULL,NULL`}
        FROM product_configs WHERE shop_id=${shopId} AND config_id=${config}`.execute(tx);
      await sql`INSERT INTO m4_publication_progress(shop_id,config_id,operation_id,phase,mode,activation_evidence)
        VALUES(${shopId},${config},${id},${final ? 'active' : stage === 'undone' ? 'abandoned' : 'prepared'},${mode},'e')`.execute(
        tx,
      );
      if (stage === 'undone') return;
      await sql`INSERT INTO m5_activation_state(shop_id,config_id,operation_id,kind,hold,evidence_digest)
        VALUES(${shopId},${config},${id},${kind[stage]},${stage === 'done' ? null : hold}::jsonb,repeat('e',64))`.execute(
        tx,
      );
      if (final)
        await sql`UPDATE product_configs SET effective_revision_id=${id}, effective_operation_id=${id}
          WHERE shop_id=${shopId} AND config_id=${config}`.execute(tx);
    });
  }
  /** The recorded command's own request stopped this long ago, before its Shopify work existed. */
  const stoppedAgo = (scope: Scope, product: string, minutes: number) =>
    sql`UPDATE m5_current_publication_pointer SET updated_at=clock_timestamp()-${minutes}*interval '1 minute'
      WHERE shop_id=${scope.shopId} AND config_id=${`c${product}`}`.execute(database);

  test.each([1, 3, 25])('taking customization off frees one of %i places as soon as it is done', async (places) => {
    const scope = await shop();
    const products = numbers(places);
    const [mug = ''] = products;
    await publish(scope, products);
    // The other choice belongs to another number of products.
    const other = places === 3 ? 25 : 3;
    await choose(scope, places, products);
    await choose(scope, other, products.slice(0, 3));
    expect(await take(scope, places, '901')).toBe('full');
    for (const stage of ['recorded', 'working', 'restoring', 'stopped', 'undone'] as const) {
      // Each stage is a take-off of its own, in a store of its own.
      const running = await shop();
      await publish(running, products);
      await choose(running, places, products);
      await command(running, mug, 'optional', stage);
      expect(await included(running, places), stage).toEqual(products);
      expect(await take(running, places, '901'), stage).toBe('full');
    }
    await command(scope, mug, 'optional', 'done');
    expect(await core.includedProducts.read(scope, places)).toEqual({
      productIds: products.slice(1),
      freedIds: [mug],
      chosen: true,
    });
    expect(await included(scope, other)).toEqual(products.slice(1, 3));
    // Two publishes at once for the one place.
    const results = await Promise.all([take(scope, places, '901'), take(scope, places, '902')]);
    expect([...results].sort()).toEqual(['full', 'included']);
    expect(await included(scope, places)).toHaveLength(places);
    // The product itself needs a place again too.
    expect(await take(scope, places, mug)).toBe('full');
  });

  test('a product that is published again holds its place from the start, and loses it when that request stops', async () => {
    const scope = await shop();
    await publish(scope, ['81', '82']);
    await choose(scope, 2, ['81', '82']);
    await command(scope, '81', 'optional', 'done');
    expect(await take(scope, 2, '81')).toBe('included');
    await command(scope, '81', 'required', 'recorded');
    expect(await take(scope, 2, '83')).toBe('full');
    await stoppedAgo(scope, '81', 9);
    expect(await take(scope, 2, '83')).toBe('full');
    await stoppedAgo(scope, '81', 11);
    expect(await included(scope, 2)).toEqual(['82']);
    expect(await take(scope, 2, '83')).toBe('included');
    expect(await take(scope, 2, '81')).toBe('full');
  });

  test('with one place, the owner’s choice stays a choice when that product or another one is published', async () => {
    for (const published of ['81', '83']) {
      const scope = await shop();
      await publish(scope, ['81', '82']);
      await command(scope, '81', 'optional', 'done');
      await choose(scope, 1, ['81']);
      expect(await take(scope, 1, published)).toBe('included');
      await command(scope, published, 'required', 'recorded');
      expect(await core.includedProducts.read(scope, 1)).toMatchObject({ productIds: [published], chosen: true });
      if (published !== '81') continue;
      // That publish stopped: the place waits for the next publish, not for the best seller.
      await stoppedAgo(scope, published, 11);
      expect(await included(scope, 1)).toEqual([]);
    }
  });

  test('a first publish that was undone frees its place; a chosen product that was never published keeps it', async () => {
    const scope = await shop();
    expect(await take(scope, 1, '84')).toBe('included');
    expect(await included(scope, 1)).toEqual(['84']);
    await command(scope, '84', 'required', 'working');
    expect(await take(scope, 1, '85')).toBe('full');
    const undone = await shop();
    expect(await take(undone, 1, '84')).toBe('included');
    await command(undone, '84', 'required', 'undone');
    expect(await included(undone, 1)).toEqual([]);
    expect(await take(undone, 1, '85')).toBe('included');
  });

  test('a free place goes to the best seller that was left out, unless the owner chose', async () => {
    const scope = await shop();
    await publish(scope, ['86', '87', '88', '89']);
    await sell(scope, { product: '86' }, { product: '87' }, { product: '89' });
    expect(await included(scope, 2)).toEqual(['86', '87']);
    await command(scope, '86', 'optional', 'done');
    expect(await included(scope, 2)).toEqual(['87', '89']);
    await choose(scope, 2, ['87', '88']);
    await command(scope, '87', 'optional', 'done');
    expect(await included(scope, 2)).toEqual(['88']);
    expect(await take(scope, 2, '89')).toBe('included');
  });

  test('a choice of an older image follows the same rule', async () => {
    const scope = await shop();
    await publish(scope, ['91', '92']);
    await olderImageChooses(scope, '91');
    expect(await included(scope, 1)).toEqual(['91']);
    await command(scope, '91', 'optional', 'done');
    expect(await included(scope, 1)).toEqual([]);
    expect(await take(scope, 1, '92')).toBe('included');
    expect(await freeProduct(scope)).toBe('92');
  });

  test('the same choice sent twice stays saved when it contains a product that is off', async () => {
    const scope = await shop();
    await publish(scope, ['93', '94', '95']);
    await command(scope, '93', 'optional', 'done');
    const version = await seen(scope, 2);
    expect(await chooseOver(scope, 2, ['93', '94'], version)).toBe('chosen');
    expect(await chooseOver(scope, 2, ['93', '94'], version)).toBe('chosen');
    expect(await chooseOver(scope, 2, ['93', '95'], version)).toBe('changed');
    expect(await included(scope, 2)).toEqual(['94']);
  });

  test('two publishes at the same moment never both take the last place', async () => {
    const scope = await shop();
    expect(await take(scope, 2, '71')).toBe('included');
    // The first one holds its transaction open after it took the place.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let took = (_: string) => {};
    const first = new Promise<string>((resolve) => {
      took = resolve;
    });
    const one = core.transactions.run(async (tx) => {
      await core.tenants.lockActiveAuthorizationScope(tx, scope);
      took(await core.includedProducts.take(tx, scope, 2, '72'));
      await held;
    });
    expect(await first).toBe('included');
    let settled = false;
    const two = take(scope, 2, '73').finally(() => {
      settled = true;
    });
    await othersWait(1);
    expect(settled).toBe(false);
    release();
    await one;
    expect(await two).toBe('full');
    expect(await included(scope, 2)).toEqual(['71', '72']);
    // And without any help with the timing.
    for (const places of [1, 3, 25]) {
      const other = await shop();
      const results = await Promise.all(numbers(places + 6).map((id) => take(other, places, id)));
      expect(results.filter((result) => result === 'included')).toHaveLength(places);
      expect(await included(other, places)).toHaveLength(places);
    }
  });

  /** Until PostgreSQL itself says that this many connections wait for another one. */
  const othersWait = (count: number) =>
    expect
      .poll(
        async () =>
          (
            await sql<{ waiting: number }>`SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`.execute(database)
          ).rows[0]?.waiting,
        { timeout: 3000 },
      )
      .toBe(count);
  /** Runs `work` in a transaction that has the shop's lock, and keeps it open until `waiting` others wait for it. */
  async function whileLocked(
    scope: Scope,
    waiting: number,
    others: () => Promise<unknown>[],
    work: (tx: Parameters<Parameters<typeof core.transactions.run>[0]>[0]) => Promise<void> = async () => {},
  ) {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let begun = () => {};
    const working = new Promise<void>((resolve) => {
      begun = resolve;
    });
    const holder = core.transactions.run(async (tx) => {
      await core.tenants.lockActiveAuthorizationScope(tx, scope);
      await work(tx);
      begun();
      await held;
    });
    await Promise.race([working, holder]);
    const started = others();
    try {
      await othersWait(waiting);
    } finally {
      release();
      await Promise.allSettled([holder, ...started]);
    }
    await holder;
    return Promise.all(started);
  }

  test('two first reads at the same moment store one choice', async () => {
    const scope = await shop();
    await publish(scope, numbers(30));
    // Both see that a choice is due and wait for the shop's lock. The best seller changes between the two, so a choice
    // made before the lock would differ.
    const [one, two] = await whileLocked(scope, 2, () => [
      included(scope, 3),
      othersWait(1).then(async () => {
        await sell(scope, { product: '1030' });
        return included(scope, 3);
      }),
    ]);
    expect(one).toEqual(['1030', '1001', '1002']);
    expect(two).toEqual(one);
    expect(await included(scope, 3)).toEqual(one);
  });

  test('a first read during a publish keeps the place that the publish took', async () => {
    const scope = await shop();
    await publish(scope, ['75', '76']);
    const [read] = await whileLocked(
      scope,
      1,
      () => [included(scope, 3)],
      async (tx) => {
        expect(await core.includedProducts.take(tx, scope, 3, '77')).toBe('included');
      },
    );
    expect(read).toEqual(['75', '76', '77']);
    expect(await take(scope, 3, '78')).toBe('full');
  });

  test('a choice from before a reinstall does not count', async () => {
    const reinstalled = async (scope: Scope) => {
      await sql`INSERT INTO installation_generations(shop_id,generation) VALUES(${scope.shopId},2)`.execute(database);
      await sql`UPDATE shops SET current_generation=2 WHERE shop_id=${scope.shopId}`.execute(database);
      return { ...scope, installationGeneration: '2' };
    };
    const nothing = { productIds: [], freedIds: [], chosen: false };
    // Stored by an image from before this migration: only free_product_id.
    const older = await shop();
    await olderImageChooses(older, '96');
    expect(await included(older, 1)).toEqual(['96']);
    expect(await core.includedProducts.read(await reinstalled(older), 1)).toEqual(nothing);
    // Stored here: included_products. For more than one place it is the only column.
    const scope = await shop();
    for (const id of ['97', '98', '99']) await take(scope, 3, id);
    const next = await reinstalled(scope);
    expect(await core.includedProducts.read(next, 3)).toEqual(nothing);
    // A choice in the new installation removes the earlier ones.
    expect(await take(next, 1, '98')).toBe('included');
    expect(await core.includedProducts.read(next, 3)).toEqual(nothing);
    expect(await included(next, 1)).toEqual(['98']);
  });

  test('an older image beside this one, or after a rollback, sells the same one product', async () => {
    const scope = await shop();
    await publish(scope, ['81', '82', '83']);
    // This image tells the older one.
    expect(await included(scope, 1)).toEqual(['81']);
    expect(await freeProduct(scope)).toBe('81');
    await choose(scope, 1, ['82']);
    expect(await freeProduct(scope)).toBe('82');
    // The older one's choice counts here, and other numbers of products are not touched.
    await choose(scope, 3, ['81', '82']);
    await olderImageChooses(scope, '83');
    expect(await core.includedProducts.read(scope, 1)).toEqual({ productIds: ['83'], freedIds: [], chosen: true });
    expect(await included(scope, 3)).toEqual(['81', '82']);
    expect(await freeProduct(scope)).toBe('83');
    expect(await take(scope, 1, '81')).toBe('full');
    // A shop whose Free product was stored before the migration.
    const before = await shop();
    await publish(before, ['91', '92']);
    await olderImageChooses(before, '92');
    expect(await included(before, 1)).toEqual(['92']);
  });

  test('the migration rolls back only without choices for other numbers, keeps the Free product, and applies again', async () => {
    const scope = await shop();
    await publish(scope, ['85', '86']);
    await choose(scope, 1, ['85']);
    await choose(scope, 3, ['85', '86']);
    const [up, down] = (
      await readFile(new URL('../migrations/20261224000100_included_products.sql', import.meta.url), 'utf8')
    ).split('-- migrate:down');
    const rollback = new Error('rollback');
    await expect(
      database.transaction().execute(async (tx) => {
        await sql`SAVEPOINT refused`.execute(tx);
        await expect(sql.raw(down ?? '').execute(tx)).rejects.toThrow(
          'Retain included product selections during rollback',
        );
        await sql`ROLLBACK TO SAVEPOINT refused`.execute(tx);
        await sql`UPDATE merchant_preferences SET included_products=CASE WHEN included_products ? '1'
          THEN jsonb_build_object('1',included_products->'1') ELSE '{}'::jsonb END`.execute(tx);
        await sql.raw(down ?? '').execute(tx);
        const row = async () =>
          (
            await sql<
              Record<string, unknown>
            >`SELECT * FROM merchant_preferences WHERE shop_id=${scope.shopId}`.execute(tx)
          ).rows[0];
        expect(await row()).toMatchObject({ free_product_id: '85', free_product_generation: '1' });
        expect(await row()).not.toHaveProperty('included_products');
        await sql.raw(up ?? '').execute(tx);
        expect(await row()).toMatchObject({
          free_product_id: '85',
          included_products: {},
          included_products_generation: null,
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  test('an ended installation includes nothing', async () => {
    const scope = await shop();
    await publish(scope, ['95']);
    await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${scope.shopId}`.execute(
      database,
    );
    expect(await included(scope, 1)).toEqual([]);
  });
});
