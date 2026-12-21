import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction } from '../src/client/database.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../src/repositories/config.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createPublicationRepository } from '../src/repositories/publication.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';
import { openTestDatabase } from './support/postgres.js';

// Successor installations (generation >= 2) qualify for shop erasure only by
// an exact uninstall proof collected no later than the generationless request.
describe.runIf(Boolean(process.env.DATABASE_URL))('shop privacy for reinstalled shops', { timeout: 60_000 }, () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  beforeAll(async () => {
    db = await openTestDatabase();
  });
  afterAll(async () => db?.destroy());

  const installation = (n: number | string) => `gid://shopify/AppInstallation/${n}`;
  const tenant = () => createTenantRepository(db);
  const repo = () => createUninstallPrivacyRepository(db);

  async function createShop() {
    const shopId = randomUUID();
    const shopDomain = `s${randomBytes(12).toString('hex')}.myshopify.com`;
    const shopifyShopId = BigInt(`0x${randomBytes(6).toString('hex')}`).toString();
    await db
      .transaction()
      .execute((tx) =>
        tenant().createShop(tx, { shopId, shopDomain, shopifyShopId, externalInstallationId: installation(1) }),
      );
    return { shopId, shopDomain, shopifyShopId };
  }
  type Shop = Awaited<ReturnType<typeof createShop>>;

  const receiveDataRequest = (shop: Shop) =>
    createShopifyWebhookRepository(db).receive({
      shopDomain: shop.shopDomain,
      topic: 'customers/data_request',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        `{"shop_id":${shop.shopifyShopId},"customer":{"id":1},"data_request":{"id":42},"orders_requested":[7]}`,
      ),
    });
  const requestLinks = async (inboxId: string) =>
    (await sql`SELECT 1 FROM customer_privacy_order_links WHERE inbox_id=${inboxId}::uuid`.execute(db)).rows.length;
  const receive = (shop: Shop, topic: 'app/uninstalled' | 'shop/redact') =>
    createShopifyWebhookRepository(db).receive({
      shopDomain: shop.shopDomain,
      topic,
      apiVersion: '2026-07',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        JSON.stringify(
          topic === 'shop/redact'
            ? { shop_id: shop.shopifyShopId, shop_domain: shop.shopDomain }
            : { id: shop.shopifyShopId, myshopify_domain: shop.shopDomain },
        ),
      ),
    });

  /** A generation-private callback: the exact destination proves which install ended. */
  async function privateUninstall(shop: Shop, generation: number) {
    const inbox = await receive(shop, 'app/uninstalled');
    const digest = randomBytes(32).toString('hex');
    await sql`INSERT INTO uninstall_destinations(capability_digest,shop_id,installation_generation,external_installation_id,state)
      VALUES(${digest},${shop.shopId},${generation}::bigint,${installation(generation)},'prepared')`.execute(db);
    await sql`UPDATE uninstall_destinations SET state='dispatched',dispatched_at=clock_timestamp()
      WHERE capability_digest=${digest}`.execute(db);
    await sql`INSERT INTO uninstall_delivery_authority(inbox_id,capability_digest)
      VALUES(${inbox.id}::uuid,${digest})`.execute(db);
    return inbox.id;
  }
  /** The app-wide callback names a shop only; production keeps one pending with live routing. */
  async function genericUninstall(shop: Shop) {
    const inbox = await receive(shop, 'app/uninstalled');
    await sql`SELECT public.snapshot_generic_uninstall_scope(${inbox.id}::uuid)`.execute(db);
    return inbox.id;
  }
  async function request(shop: Shop) {
    const inbox = await receive(shop, 'shop/redact');
    const result = await createCustomerPrivacyRepository(db).processInbox(inbox.id);
    return { id: inbox.id, result };
  }
  const deactivate = (shop: Shop, generation: number) =>
    db.transaction().execute((tx) => tenant().deactivateCurrent(tx, shop.shopId, String(generation)));
  const reinstall = (shop: Shop, generation: number) =>
    db.transaction().execute((tx) => tenant().startInstallation(tx, shop.shopId, installation(generation)));
  /** Move an inactive generation's window back so the 48-hour grace has elapsed. */
  const age = (shop: Shop, generation: number, hours = 72) =>
    sql`UPDATE installation_generations SET activated_at=activated_at-make_interval(hours=>${hours}),
      deactivated_at=deactivated_at-make_interval(hours=>${hours})
      WHERE shop_id=${shop.shopId} AND generation=${generation}::bigint AND deactivated_at IS NOT NULL`.execute(db);

  async function seedShopWide(shop: Shop) {
    await sql`INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value)
      VALUES(${shop.shopId},'shared','shared','test','{"merchantData":true}')`.execute(db);
    await sql`INSERT INTO merchant_preferences(shop_id,guidance_version,wording_version)
      VALUES(${shop.shopId},5,7) ON CONFLICT DO NOTHING`.execute(db);
    await sql`INSERT INTO method_catalog(shop_id,method_id,name) VALUES(${shop.shopId},gen_random_uuid(),'Embroidery')`.execute(
      db,
    );
    await sql`INSERT INTO idempotency_records(shop_id,namespace,idempotency_key,request_digest,status,result_ref,completed_at)
      VALUES(${shop.shopId},'merchant-config-save','k1',${'d'.repeat(64)},'completed','{}',clock_timestamp())`.execute(
      db,
    );
  }
  async function count(relation: string, shopId: string) {
    return Number(
      (
        await sql<{
          n: string;
        }>`SELECT count(*)::text AS n FROM ${sql.table(relation)} WHERE shop_id=${shopId}`.execute(db)
      ).rows[0]?.n,
    );
  }
  const shopWide = async (shopId: string) => ({
    product_configs: await count('product_configs', shopId),
    merchant_preferences: await count('merchant_preferences', shopId),
    method_catalog: await count('method_catalog', shopId),
    idempotency_records: await count('idempotency_records', shopId),
  });
  const decisions = async (shopId: string) =>
    (
      await sql<{
        generation: string;
      }>`SELECT installation_generation::text AS generation FROM shop_privacy_successor_decisions
        WHERE shop_id=${shopId} ORDER BY 1`.execute(db)
    ).rows.map((row) => row.generation);
  const targets = async (shopId: string) =>
    (
      await sql<{
        generation: string;
      }>`SELECT installation_generation::text AS generation FROM shop_privacy_finalization_targets
        WHERE shop_id=${shopId} ORDER BY 1`.execute(db)
    ).rows.map((row) => row.generation);
  async function finalize(shopId: string, generation: number) {
    return (
      await sql<{
        result: string;
      }>`SELECT public.finalize_shop_privacy_generation(${shopId},${generation}::bigint,20) AS result`.execute(db)
    ).rows[0]?.result;
  }
  /** The worker confirms queue removal before compaction; this fixture stands in for it. */
  const confirmQueueCleanup = (shopId: string) =>
    sql`UPDATE shopify_webhook_deliveries d SET queue_cleanup_pending=false
      FROM shop_privacy_transport_scope t JOIN inbox_messages i ON i.id=t.inbox_id
      WHERE d.inbox_id=t.inbox_id AND t.shop_id=${shopId} AND i.erasure_state='erased'`.execute(db);
  /** Round-robin like finalize_pending_shop_privacy, restricted to one shop. */
  async function drain(shopId: string, generations: number[]) {
    let results: string[] = [];
    for (let round = 0; round < 200; round++) {
      await confirmQueueCleanup(shopId);
      results = [];
      for (const generation of generations) results.push((await finalize(shopId, generation)) ?? 'missing');
      if (!results.includes('progress')) return results;
    }
    throw new Error(`Successor finalization did not converge: ${results.join(',')}`);
  }
  const drainedAt = async (shopId: string) =>
    (
      await sql<{
        generation: string;
        drained: boolean;
      }>`SELECT installation_generation::text AS generation,drained_at IS NOT NULL AS drained
        FROM shop_privacy_finalization WHERE shop_id=${shopId} ORDER BY 1`.execute(db)
    ).rows;
  const identity = async (shopId: string) =>
    (
      await sql<{
        shop_domain: string;
        shopify_shop_id: string | null;
      }>`SELECT shop_domain,shopify_shop_id FROM shops WHERE shop_id=${shopId}`.execute(db)
    ).rows[0];
  const unrecovered = async () => (await repo().status()).unrecoveredBlockedReceiptCount;

  /**
   * Production shape of the six stuck review shops: generation 1 uninstalled and
   * recovered; generation 2's private callback collected, then the request a moment
   * later while generation 2 was still marked active; generic callbacks for both.
   */
  async function stuckReviewShop() {
    const shop = await createShop();
    await seedShopWide(shop);
    await genericUninstall(shop);
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    const genericPending = await genericUninstall(shop);
    const uninstall = await privateUninstall(shop, 2);
    const privacy = await request(shop);
    expect(privacy.result).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    await deactivate(shop, 2);
    await repo().recoverPending(1000);
    expect(await targets(shop.shopId)).toEqual(['1']);
    return { shop, uninstall, privacy: privacy.id, genericPending };
  }

  it.each([
    { path: 'a new successor fence that fires the method-catalog trigger', existingFence: false },
    { path: 'an existing schema-72 successor fence', existingFence: true },
  ])('drains a reinstalled shop through $path', async ({ existingFence }) => {
    const baseline = await unrecovered();
    const { shop, uninstall, privacy, genericPending } = await stuckReviewShop();
    if (existingFence) {
      // Schema 72 wrote a generation-2 decision and fence before #611 narrowed recovery.
      await sql`INSERT INTO uninstall_privacy_recoveries(privacy_inbox_id,shop_id,installation_generation,uninstall_inbox_id,capability_digest,external_installation_id)
        SELECT ${privacy}::uuid,d.shop_id,d.installation_generation,${uninstall}::uuid,d.capability_digest,d.external_installation_id
        FROM uninstall_delivery_authority a JOIN uninstall_destinations d USING(capability_digest) WHERE a.inbox_id=${uninstall}::uuid`.execute(
        db,
      );
      await sql`INSERT INTO shop_privacy_fences(shop_id,installation_generation,source_inbox_id)
        VALUES(${shop.shopId},2,${privacy}::uuid)`.execute(db);
      expect((await shopWide(shop.shopId)).method_catalog).toBe(0);
      expect(await targets(shop.shopId)).toEqual(['1']);
    } else expect((await shopWide(shop.shopId)).method_catalog).toBe(1);
    // A non-qualifying successor is visible to the hourly authority alert either way.
    expect(await unrecovered()).toBe(baseline + 1);
    expect(await drain(shop.shopId, [1])).toEqual(['dependency_pending']);

    await age(shop, 2);
    expect(await repo().recoverPending(1000)).toBeGreaterThanOrEqual(1);
    expect(await decisions(shop.shopId)).toEqual(['2']);
    expect(await targets(shop.shopId)).toEqual(['1', '2']);
    expect(await unrecovered()).toBe(baseline);
    expect((await shopWide(shop.shopId)).method_catalog).toBe(0);
    expect(
      (
        await sql<{
          operation: string;
        }>`SELECT operation FROM customer_privacy_receipts WHERE inbox_id=${privacy}::uuid`.execute(db)
      ).rows,
    ).toEqual([{ operation: 'SHOP_ERASURE_BLOCKED' }]);

    expect(await drain(shop.shopId, [2, 1])).toEqual(['drained', 'drained']);
    expect(await drainedAt(shop.shopId)).toEqual([
      { generation: '1', drained: true },
      { generation: '2', drained: true },
    ]);
    expect(await shopWide(shop.shopId)).toEqual({
      product_configs: 0,
      merchant_preferences: 0,
      method_catalog: 0,
      idempotency_records: 0,
    });
    for (const relation of ['shop_credentials', 'uninstall_destinations', 'purchase_reconciliation_cursors'])
      expect(await count(relation, shop.shopId)).toBe(0);
    expect(await identity(shop.shopId)).toEqual({
      shop_domain: `${shop.shopId}.erased.invalid`,
      shopify_shop_id: null,
    });
    expect(
      (
        await sql<{
          tokenised: boolean;
        }>`SELECT bool_and(external_installation_id LIKE 'erased:%') AS tokenised FROM (
          SELECT external_installation_id FROM installation_generations WHERE shop_id=${shop.shopId}
          UNION ALL SELECT external_installation_id FROM shop_privacy_successor_decisions WHERE shop_id=${shop.shopId}
          UNION ALL SELECT external_installation_id FROM uninstall_privacy_recoveries WHERE shop_id=${shop.shopId}) ids`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ tokenised: true }]);
    expect(
      (await sql`SELECT state,erasure_state FROM inbox_messages WHERE id=${genericPending}::uuid`.execute(db)).rows,
    ).toEqual([{ state: 'processed', erasure_state: 'erased' }]);
    expect(
      (await sql`SELECT 1 FROM shopify_webhook_deliveries WHERE inbox_id=${genericPending}::uuid`.execute(db)).rows,
    ).toEqual([]);
    expect(await unrecovered()).toBe(baseline);

    // Idempotent: nothing new to decide, and finalization stays drained.
    expect(await repo().recoverPending(1000)).toBe(0);
    expect(await decisions(shop.shopId)).toEqual(['2']);
    expect(await drain(shop.shopId, [2, 1])).toEqual(['drained', 'drained']);
  });

  /** Hourly retention alert counts per category (counts are complete; samples are bounded). */
  async function obligationCounts() {
    const rows = (
      await sql<{
        id: string;
        topic: string | null;
        category_count: string;
      }>`SELECT id::text,topic,category_count::text FROM public.pending_shopify_webhook_obligations(100)`.execute(db)
    ).rows;
    const total = (match: (topic: string | null) => boolean) =>
      Number(rows.find((row) => match(row.topic))?.category_count ?? 0);
    return {
      rows,
      unknown: total((topic) => topic === null),
      uninstall: total((topic) => topic === 'app/uninstalled'),
    };
  }

  it('keeps a compacted receipt with retained obligation facts in its own alert category', async () => {
    const { shop, genericPending } = await stuckReviewShop();
    // Production shape: the pending generic callback outlived its byte deadline,
    // so expiration kept its minimal obligation facts before erasure began.
    await sql`UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds'
      WHERE id=${genericPending}::uuid`.execute(db);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      (await sql`SELECT public.expire_shopify_webhook_bytes(${genericPending}::uuid) AS erased`.execute(db)).rows,
    ).toEqual([{ erased: true }]);
    const before = await obligationCounts();
    expect(before.rows.find((row) => row.id === genericPending)?.topic).toBe('app/uninstalled');

    await age(shop, 2);
    await repo().recoverPending(1000);
    expect(await drain(shop.shopId, [2, 1])).toEqual(['drained', 'drained']);
    expect(
      (await sql`SELECT 1 FROM shopify_webhook_deliveries WHERE inbox_id=${genericPending}::uuid`.execute(db)).rows,
    ).toEqual([]);
    expect(
      (
        await sql`SELECT captured_fields,facts_erased_at IS NOT NULL AS erased FROM webhook_obligation_facts
          WHERE inbox_id=${genericPending}::uuid`.execute(db)
      ).rows,
    ).toEqual([{ captured_fields: {}, erased: true }]);

    // Compaction removes routing, not the receipt's known topic: no new unknown alert.
    const after = await obligationCounts();
    expect(after.unknown).toBe(before.unknown);
    expect(after.uninstall).toBe(before.uninstall);
    expect(after.rows.find((row) => row.id === genericPending)).toMatchObject({ topic: 'app/uninstalled' });
    // No shop correlation is kept for a processed receipt.
    expect(
      (
        await sql`SELECT topic,domain_digest FROM shopify_expired_transport WHERE inbox_id=${genericPending}::uuid`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ topic: 'app/uninstalled', domain_digest: null }]);
  });

  it('drains a successor whose request arrives after the ordinary delay', async () => {
    const shop = await createShop();
    await seedShopWide(shop);
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    expect((await request(shop)).result).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual(['2']);
    expect(await drain(shop.shopId, [2, 1])).toEqual(['drained', 'drained']);
    expect((await identity(shop.shopId))?.shopify_shop_id).toBeNull();
  });

  it('never grants a successor for a request collected before its uninstall callback', async () => {
    const baseline = await unrecovered();
    const shop = await createShop();
    await seedShopWide(shop);
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    expect((await request(shop)).result).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    // Reversed delivery order: the exact callback arrives after the request.
    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual([]);
    expect(await targets(shop.shopId)).toEqual(['1']);
    expect(await finalize(shop.shopId, 2)).toBe('no_authority');
    expect((await shopWide(shop.shopId)).product_configs).toBe(1);
    // The hold remains visible to the hourly alert.
    expect(await unrecovered()).toBe(baseline + 1);
  });

  it('never grants a successor from the generic uninstall callback alone', async () => {
    const shop = await createShop();
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    await genericUninstall(shop);
    await deactivate(shop, 2);
    await age(shop, 2);
    expect((await request(shop)).result).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual([]);
    expect(await finalize(shop.shopId, 2)).toBe('no_authority');
  });

  it('waits 48 hours after the successor deactivated', async () => {
    const shop = await createShop();
    await seedShopWide(shop);
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await request(shop);
    await age(shop, 2, 47);
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual([]);
    expect((await shopWide(shop.shopId)).method_catalog).toBe(1);
    await age(shop, 2, 2);
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual(['2']);
  });

  it('requires a frozen request scope that covers the successor', async () => {
    const shop = await createShop();
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    const uninstall = await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    // Legacy staging stores a receipt without a scope; a successor never snapshots one.
    const inbox = await receive(shop, 'shop/redact');
    await sql`SELECT public.stage_shop_privacy_inbox(${inbox.id}::uuid)`.execute(db);
    await sql`UPDATE inbox_messages SET payload=''::bytea,erasure_state='erased',state='processed'
      WHERE id=${inbox.id}::uuid`.execute(db);
    const recover = () =>
      sql`SELECT public.recover_successor_shop_privacy(${inbox.id}::uuid,${uninstall}::uuid)`.execute(db);
    await expect(recover()).rejects.toThrow('exceeds frozen privacy scope');
    await sql`INSERT INTO uninstall_privacy_scopes(privacy_inbox_id,shop_id,generation_ceiling,observation_kind)
      VALUES(${inbox.id}::uuid,${shop.shopId},1,'original_processing')`.execute(db);
    await expect(recover()).rejects.toThrow('exceeds frozen privacy scope');
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual([]);
  });

  it('holds both generations while a customer data request awaits processing, and only until then', async () => {
    const shop = await createShop();
    await seedShopWide(shop);
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    const dataRequest = await receiveDataRequest(shop);
    expect((await request(shop)).result).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    await repo().recoverPending(1000);
    expect(await targets(shop.shopId)).toEqual([]);
    expect(await decisions(shop.shopId)).toEqual([]);

    await createCustomerPrivacyRepository(db).processInbox(dataRequest.id);
    await repo().recoverPending(1000);
    expect(await targets(shop.shopId)).toEqual(['1', '2']);
    expect(await decisions(shop.shopId)).toEqual(['2']);
    expect(await drain(shop.shopId, [2, 1])).toEqual(['drained', 'drained']);
    expect(await requestLinks(dataRequest.id)).toBe(0);
    expect(await identity(shop.shopId)).toEqual({
      shop_domain: `${shop.shopId}.erased.invalid`,
      shopify_shop_id: null,
    });
  });

  it('erases an earlier installation while the active one can still export its own data request', async () => {
    const shop = await createShop();
    const customers = createCustomerPrivacyRepository(db);
    const earlier = await receiveDataRequest(shop);
    await customers.processInbox(earlier.id);
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    expect((await request(shop)).result).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    await repo().recoverPending(1000);
    expect(await targets(shop.shopId)).toEqual(['1']);
    const live = await receiveDataRequest(shop);
    await customers.processInbox(live.id);

    expect(await drain(shop.shopId, [1])).toEqual(['drained']);
    expect(await requestLinks(earlier.id)).toBe(0);
    const scope = { shopId: shop.shopId, installationGeneration: '2' };
    expect(await customers.readDataRequest(scope, earlier.id)).toBeNull();
    expect(await customers.readDataRequest(scope, live.id)).toMatchObject({
      orders: [{ orderId: 'gid://shopify/Order/7' }],
    });
  });

  const redactOrder7 = async (shop: Shop) => {
    const inbox = await createShopifyWebhookRepository(db).receive({
      shopDomain: shop.shopDomain,
      topic: 'customers/redact',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(`{"shop_id":${shop.shopifyShopId},"customer":{"id":1},"orders_to_redact":[7]}`),
    });
    await createCustomerPrivacyRepository(db).processInbox(inbox.id);
    return inbox.id;
  };
  const storeOrder = (shop: Shop, generation: number, order: number) =>
    sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
      VALUES(${randomUUID()}::uuid,${shop.shopId},${generation}::bigint,${`gid://shopify/Order/${order}`},clock_timestamp(),'USD',2001,true)`.execute(
      db,
    );

  it('keeps the order fence of a customer erasure until every installation of the shop is erased', async () => {
    const shop = await createShop();
    await storeOrder(shop, 1, 7);
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    const redact = await redactOrder7(shop);
    expect((await request(shop)).result).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    await reinstall(shop, 2);
    await storeOrder(shop, 2, 8);

    // Installed again: the earlier installation's order goes, the fence of the live shop stays.
    expect(await drain(shop.shopId, [1])).toEqual(['dependency_pending']);
    expect(await count('purchase_orders', shop.shopId)).toBe(1);
    expect(await requestLinks(redact)).toBe(1);
    expect(await count('customer_order_erasure_fences', shop.shopId)).toBe(1);

    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    expect(await drain(shop.shopId, [1])).toEqual(['dependency_pending']);
    expect(await count('customer_order_erasure_fences', shop.shopId)).toBe(1);

    await request(shop);
    await repo().recoverPending(1000);
    expect(await drain(shop.shopId, [2, 1])).toEqual(['drained', 'drained']);
    expect(await requestLinks(redact)).toBe(0);
    expect(await count('customer_order_erasure_fences', shop.shopId)).toBe(0);
    expect(await count('purchase_orders', shop.shopId)).toBe(0);
  });

  it('keeps the order fence while an earlier installation has no erasure authority', async () => {
    const shop = await createShop();
    // Only the generic callback: nothing proves the end of generation 1, so its orders are not fenced.
    await genericUninstall(shop);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    const redact = await redactOrder7(shop);
    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    await request(shop);
    await repo().recoverPending(1000);
    expect(await targets(shop.shopId)).toEqual(['2']);
    expect(await drain(shop.shopId, [2])).toEqual(['dependency_pending']);
    expect(await requestLinks(redact)).toBe(1);
    expect(await count('customer_order_erasure_fences', shop.shopId)).toBe(1);
    expect((await identity(shop.shopId))?.shopify_shop_id).toBe(shop.shopifyShopId);
  });

  it('erases a late request for a successor while a newer install stays live', async () => {
    const shop = await createShop();
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    // Generation 2 publishes a configuration and takes an order.
    const configId = randomUUID();
    const revisionId = randomUUID();
    const operationId = randomUUID();
    const configs = createConfigRepositoryInternal(db);
    await configs.createConfig({
      shopId: shop.shopId,
      configId,
      externalProductId: configId,
      draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
      draftValue: {},
    });
    await configs.createRevision({
      shopId: shop.shopId,
      configId,
      revisionId,
      schemaVersion: 'm2-published-config-v1',
      publishedValue: {
        version: 'm2-published-config-v1',
        shopId: shop.shopId,
        productId: configId,
        revisionId,
        shopCurrency: 'USD',
        methods: [],
        placements: [],
        productionOptions: [],
        pricingRules: [],
      },
    });
    await withTransaction(db, (tx) =>
      createPublicationRepository(tx).request({
        shopId: shop.shopId,
        configId,
        operationId,
        revisionId,
        installationGeneration: '2',
        expectedProjection: { synthetic: true },
      }),
    );
    await withTransaction(db, (tx) => createPublicationRepository(tx).acknowledge(shop.shopId, configId, operationId));
    await withTransaction(db, (tx) =>
      createPublicationRepository(tx).observe({
        shopId: shop.shopId,
        configId,
        operationId,
        projection: { synthetic: true },
      }),
    );
    expect(
      await withTransaction(db, (tx) => createPublicationRepository(tx).activate(shop.shopId, configId, operationId)),
    ).toBe('activated');
    const purchase = randomUUID();
    await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
      VALUES(${purchase}::uuid,${shop.shopId},2,'gid://shopify/Order/2',clock_timestamp(),'USD',2001,false)`.execute(
      db,
    );
    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    await request(shop);
    // The merchant reinstalls before the request is recovered.
    await reinstall(shop, 3);
    const live =
      await sql`SELECT config_id,effective_operation_id FROM product_configs WHERE shop_id=${shop.shopId}`.execute(db);
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual(['2']);
    expect(await finalize(shop.shopId, 3)).toBe('no_authority');
    expect(await drain(shop.shopId, [2])).toEqual(['dependency_pending']);
    // Generation 2's own rows are erased; shop-wide rows of the live install stay.
    expect((await sql`SELECT 1 FROM purchase_orders WHERE purchase_id=${purchase}::uuid`.execute(db)).rows).toEqual([]);
    expect(
      (
        await sql`SELECT 1 FROM publication_operations WHERE shop_id=${shop.shopId} AND installation_generation=2`.execute(
          db,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await sql`SELECT config_id,effective_operation_id FROM product_configs WHERE shop_id=${shop.shopId}`.execute(db))
        .rows,
    ).toEqual(live.rows);
    expect(await count('config_revisions', shop.shopId)).toBe(1);
    expect(await identity(shop.shopId)).toEqual({ shop_domain: shop.shopDomain, shopify_shop_id: shop.shopifyShopId });
    expect(await tenant().getCurrentAdminInstallation(shop.shopId)).toMatchObject({ generation: '3', active: true });
  });

  it('stops shop-wide erasure when the merchant reinstalls during finalization', async () => {
    const { shop } = await stuckReviewShop();
    await sql`INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value)
      SELECT ${shop.shopId},'more-'||n,'more-'||n,'test','{}' FROM generate_series(1,30) n`.execute(db);
    await age(shop, 2);
    await repo().recoverPending(1000);
    expect(await finalize(shop.shopId, 2)).toBe('progress');
    let partial = await shopWide(shop.shopId);
    for (let n = 0; n < 50 && partial.product_configs === 31; n++) {
      await confirmQueueCleanup(shop.shopId);
      await finalize(shop.shopId, 2);
      partial = await shopWide(shop.shopId);
    }
    expect(partial.product_configs).toBeGreaterThan(0);
    expect(partial.product_configs).toBeLessThan(31);
    await reinstall(shop, 3);
    await sql`INSERT INTO merchant_preferences(shop_id,guidance_version,wording_version)
      VALUES(${shop.shopId},1,1) ON CONFLICT DO NOTHING`.execute(db);
    const before = await shopWide(shop.shopId);
    expect(await drain(shop.shopId, [2, 1])).toEqual(['dependency_pending', 'dependency_pending']);
    expect(await finalize(shop.shopId, 3)).toBe('no_authority');
    // Consistent: no shop-wide row was removed after the reinstall, and the new
    // install keeps its identity, credentials row and preferences.
    expect(await shopWide(shop.shopId)).toEqual(before);
    expect(await identity(shop.shopId)).toEqual({ shop_domain: shop.shopDomain, shopify_shop_id: shop.shopifyShopId });
    expect(
      (
        await sql`SELECT c.config_id FROM product_configs c LEFT JOIN config_revisions r
          ON r.shop_id=c.shop_id AND r.config_id=c.config_id AND r.revision_id=c.effective_revision_id
          WHERE c.shop_id=${shop.shopId} AND c.effective_revision_id IS NOT NULL AND r.revision_id IS NULL`.execute(db)
      ).rows,
    ).toEqual([]);
    expect(await tenant().getCurrentAdminInstallation(shop.shopId)).toMatchObject({ generation: '3', active: true });
  });

  it('skips a successor whose shop is locked without blocking the batch', async () => {
    async function decidable() {
      const shop = await createShop();
      await privateUninstall(shop, 1);
      await deactivate(shop, 1);
      await reinstall(shop, 2);
      await privateUninstall(shop, 2);
      await deactivate(shop, 2);
      await request(shop);
      // Generation 1 recovers now; generation 2 waits for its grace period.
      await repo().recoverPending(1000);
      return shop;
    }
    const held = await decidable();
    const free = await decidable();
    await age(held, 2);
    await age(free, 2);
    await db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM shops WHERE shop_id=${held.shopId} FOR UPDATE`.execute(tx);
      // A blocking lock would wait for this transaction and hit the timeout.
      await db.connection().execute(async (conn) => {
        await sql`SET statement_timeout='5s'`.execute(conn);
        try {
          await sql`SELECT public.recover_pending_uninstall_privacy(1000)`.execute(conn);
        } finally {
          await sql`RESET statement_timeout`.execute(conn);
        }
      });
    });
    expect(await decisions(free.shopId)).toEqual(['2']);
    expect(await decisions(held.shopId)).toEqual([]);
    await repo().recoverPending(1000);
    expect(await decisions(held.shopId)).toEqual(['2']);
  });

  it('keeps successor decisions immutable outside finalizer tokenisation', async () => {
    const shop = await createShop();
    await privateUninstall(shop, 1);
    await deactivate(shop, 1);
    await reinstall(shop, 2);
    await privateUninstall(shop, 2);
    await deactivate(shop, 2);
    await age(shop, 2);
    await request(shop);
    await repo().recoverPending(1000);
    expect(await decisions(shop.shopId)).toEqual(['2']);
    await expect(
      sql`UPDATE shop_privacy_successor_decisions SET decided_at=clock_timestamp() WHERE shop_id=${shop.shopId}`.execute(
        db,
      ),
    ).rejects.toThrow();
    await expect(
      sql`DELETE FROM shop_privacy_successor_decisions WHERE shop_id=${shop.shopId}`.execute(db),
    ).rejects.toThrow();
  });
});
