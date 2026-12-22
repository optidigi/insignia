import { randomBytes, randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../../src/client/database.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../../src/repositories/config.js';
import { createCustomerPrivacyRepository } from '../../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../../src/repositories/tenant.js';
import { createUninstallPrivacyRepository } from '../../src/repositories/uninstall-privacy.js';

type Topic = 'app/uninstalled' | 'shop/redact' | 'customers/data_request';
export type WindowShop = { shopId: string; shopDomain: string; shopifyShopId: string };
export type WindowCase = { shop: WindowShop; request: string; generic: string | null; uninstall: string };
export type Timeline = {
  /** PostgreSQL intervals relative to the request's collection time. */
  generic?: string;
  uninstall?: string;
  inactiveHours?: number;
};

/**
 * Synthetic reinstalled shops for the #1032 order: generic app/uninstalled, then shop/redact, then the
 * generation-private app/uninstalled. Every receipt goes through the real ingress; only the clock is moved.
 */
export function uninstallWindowFixture(db: Kysely<Database>) {
  const webhooks = createShopifyWebhookRepository(db);
  const tenant = createTenantRepository(db);
  const installation = (shop: WindowShop, generation: number) =>
    `gid://shopify/AppInstallation/${shop.shopifyShopId}${generation}`;

  async function createShop(): Promise<WindowShop> {
    const shop = {
      shopId: randomUUID(),
      shopDomain: `s${randomBytes(12).toString('hex')}.myshopify.com`,
      shopifyShopId: BigInt(`0x1${randomBytes(5).toString('hex')}`).toString(),
    };
    await db
      .transaction()
      .execute((tx) => tenant.createShop(tx, { ...shop, externalInstallationId: installation(shop, 1) }));
    return shop;
  }
  async function receive(
    shop: WindowShop,
    topic: Topic,
    options: { digest?: string; deliveryId?: string; signedShopId?: string } = {},
  ) {
    const id = options.signedShopId ?? shop.shopifyShopId;
    const body = {
      'app/uninstalled': { id, myshopify_domain: shop.shopDomain },
      'shop/redact': { shop_id: id, shop_domain: shop.shopDomain },
      'customers/data_request': { shop_id: id, customer: { id: 1 }, data_request: { id: 42 }, orders_requested: [] },
    }[topic];
    const received = await webhooks.receive({
      shopDomain: shop.shopDomain,
      topic,
      apiVersion: '2026-10',
      deliveryId: options.deliveryId ?? randomUUID(),
      triggeredAt: new Date(0),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify(body)),
      ...(options.digest ? { uninstallCapabilityDigest: options.digest } : {}),
    });
    return received.id;
  }
  async function destination(shop: WindowShop, generation: number) {
    const digest = randomBytes(32).toString('hex');
    await sql`INSERT INTO uninstall_destinations(capability_digest,shop_id,installation_generation,external_installation_id,state)
      VALUES(${digest},${shop.shopId},${generation}::bigint,${installation(shop, generation)},'prepared')`.execute(db);
    await sql`UPDATE uninstall_destinations SET state='dispatched',dispatched_at=clock_timestamp()
      WHERE capability_digest=${digest}`.execute(db);
    return digest;
  }
  async function privateUninstall(shop: WindowShop, generation: number) {
    const id = await receive(shop, 'app/uninstalled', { digest: await destination(shop, generation) });
    await webhooks.processUninstall(id);
    return id;
  }
  async function redact(shop: WindowShop) {
    const id = await receive(shop, 'shop/redact');
    await createCustomerPrivacyRepository(db).processInbox(id);
    return id;
  }
  const reinstall = (shop: WindowShop, generation: number) =>
    db.transaction().execute((tx) => tenant.startInstallation(tx, shop.shopId, installation(shop, generation)));

  /** Superuser-only fixture clock: collection times are immutable for every ordinary writer. */
  async function collect(inbox: string, at: string) {
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
      await sql`UPDATE inbox_messages SET collected_at=${at}::timestamptz,received_at=${at}::timestamptz,
        purge_after=${at}::timestamptz+interval '7 days' WHERE id=${inbox}::uuid`.execute(tx);
    });
  }
  /** `at` shifted by an interval, at PostgreSQL's microsecond precision. */
  const shift = async (at: string, interval: string) =>
    (await sql<{ at: string }>`SELECT (${at}::timestamptz+${interval}::interval)::text AS at`.execute(db)).rows[0]!.at;

  async function credential(shop: WindowShop, generation: number) {
    await sql`INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,wrapping_key_id,access_envelope,refresh_envelope)
      VALUES(${shop.shopId},${generation}::bigint,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','synthetic','{"synthetic":true}','{"synthetic":true}')`.execute(
      db,
    );
  }
  /** The shared rows #1032 describes: one configuration with one revision, two methods, preferences, eight idempotency rows. */
  async function seedShared(shop: WindowShop) {
    const configId = randomUUID();
    const revisionId = randomUUID();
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
    await sql`INSERT INTO method_catalog(shop_id,method_id,name)
      VALUES(${shop.shopId},gen_random_uuid(),'Synthetic one'),(${shop.shopId},gen_random_uuid(),'Synthetic two')`.execute(
      db,
    );
    await sql`INSERT INTO merchant_preferences(shop_id,guidance_version,wording_version)
      VALUES(${shop.shopId},5,7) ON CONFLICT DO NOTHING`.execute(db);
    await sql`INSERT INTO idempotency_records(shop_id,namespace,idempotency_key,request_digest,status,result_ref,completed_at)
      SELECT ${shop.shopId},'merchant-config-save','k'||n,${'d'.repeat(64)},'completed','{}',clock_timestamp()
      FROM generate_series(1,8) n`.execute(db);
  }

  /** Two inactive generations; the request sits between generation 2's generic and private callbacks. */
  async function window(
    timeline: Timeline = {},
    between: {
      /** While generation 1 is installed. */
      installed?: (shop: WindowShop) => Promise<unknown>;
      /** Replaces generation 1's own generic callback. */
      firstGeneric?: (shop: WindowShop) => Promise<unknown>;
      /** Replaces generation 2's generic callback; null sends none. */
      generic?: ((shop: WindowShop) => Promise<string | null>) | null;
    } = {},
  ): Promise<WindowCase> {
    const shop = await createShop();
    await seedShared(shop);
    await between.installed?.(shop);
    const first = between.firstGeneric
      ? (await between.firstGeneric(shop), null)
      : await receive(shop, 'app/uninstalled');
    const firstUninstall = await privateUninstall(shop, 1);
    await reinstall(shop, 2);
    await credential(shop, 2);
    const generic =
      between.generic === null ? null : await (between.generic ?? ((s) => receive(s, 'app/uninstalled')))(shop);
    const request = await redact(shop);
    const uninstall = await privateUninstall(shop, 2);
    const requested = await schedule({ shop, request, generic, uninstall }, timeline);
    for (const [id, offset] of [
      [first, '-48 hours -143 milliseconds'],
      [firstUninstall, '-48 hours'],
    ] as const)
      if (id) await collect(id, await shift(requested, offset));
    // Production recovered generation 1 within a minute; only generation 2 is still held.
    await createUninstallPrivacyRepository(db).recover(request, firstUninstall);
    return { shop, request, generic, uninstall };
  }
  /** Places the three receipts and both installation windows; generation 2 ends with its private callback. */
  async function schedule(window: WindowCase, timeline: Timeline = {}) {
    const { generic = '-143 milliseconds', uninstall = '120 milliseconds', inactiveHours = 49 } = timeline;
    const { at } = (
      await sql<{ at: string }>`SELECT
        (clock_timestamp()-make_interval(hours=>${inactiveHours})-${uninstall}::interval)::text AS at`.execute(db)
    ).rows[0]!;
    await collect(window.request, at);
    if (window.generic) await collect(window.generic, await shift(at, generic));
    await collect(window.uninstall, await shift(at, uninstall));
    await sql`UPDATE installation_generations SET
        activated_at=${at}::timestamptz-CASE generation WHEN 1 THEN interval '72 hours' ELSE interval '24 hours' END,
        deactivated_at=${at}::timestamptz+CASE generation WHEN 1 THEN interval '-48 hours' ELSE ${uninstall}::interval END
      WHERE shop_id=${window.shop.shopId} AND generation<=2`.execute(db);
    return at;
  }

  /**
   * Three inactive generations, each uninstalled with a private proof. The request sits between generation 3's
   * generic and private callbacks; `middleGeneric: false` leaves generation 2 without its own generic callback.
   */
  async function threeGenerations(middleGeneric = true): Promise<WindowCase> {
    const shop = await createShop();
    await seedShared(shop);
    const times: [id: string, offset: string][] = [];
    times.push([await receive(shop, 'app/uninstalled'), '-72 hours -143 milliseconds']);
    times.push([await privateUninstall(shop, 1), '-72 hours']);
    await reinstall(shop, 2);
    if (middleGeneric) times.push([await receive(shop, 'app/uninstalled'), '-24 hours -143 milliseconds']);
    times.push([await privateUninstall(shop, 2), '-24 hours']);
    await reinstall(shop, 3);
    await credential(shop, 3);
    const generic = await receive(shop, 'app/uninstalled');
    const request = await redact(shop);
    const uninstall = await privateUninstall(shop, 3);
    times.push([generic, '-143 milliseconds'], [request, '0'], [uninstall, '120 milliseconds']);
    const { at } = (await sql<{ at: string }>`SELECT (clock_timestamp()-interval '49 hours')::text AS at`.execute(db))
      .rows[0]!;
    for (const [id, offset] of times) await collect(id, await shift(at, offset));
    await sql`UPDATE installation_generations SET
        activated_at=${at}::timestamptz-CASE generation WHEN 1 THEN interval '96 hours' WHEN 2 THEN interval '72 hours' ELSE interval '24 hours' END,
        deactivated_at=${at}::timestamptz+CASE generation WHEN 1 THEN interval '-72 hours' WHEN 2 THEN interval '-24 hours' ELSE interval '120 milliseconds' END
      WHERE shop_id=${shop.shopId}`.execute(db);
    return { shop, request, generic, uninstall };
  }

  const count = async (table: string, shopId: string) =>
    Number(
      (
        await sql<{
          n: string;
        }>`SELECT count(*)::text AS n FROM ${sql.table(table)} WHERE shop_id=${shopId}`.execute(db)
      ).rows[0]?.n,
    );
  const merchantRows = async (shopId: string) => ({
    shop_credentials: await count('shop_credentials', shopId),
    product_configs: await count('product_configs', shopId),
    config_revisions: await count('config_revisions', shopId),
    method_catalog: await count('method_catalog', shopId),
    merchant_preferences: await count('merchant_preferences', shopId),
    idempotency_records: await count('idempotency_records', shopId),
  });
  const decisions = async (shopId: string) =>
    (
      await sql<{ generation: string }>`SELECT installation_generation::text AS generation
        FROM shop_privacy_successor_decisions WHERE shop_id=${shopId} ORDER BY 1`.execute(db)
    ).rows.map((row) => row.generation);
  const drained = async (shopId: string) =>
    (
      await sql<{ generation: string }>`SELECT installation_generation::text AS generation
        FROM shop_privacy_finalization WHERE shop_id=${shopId} AND drained_at IS NOT NULL ORDER BY 1`.execute(db)
    ).rows.map((row) => row.generation);
  const finalize = async (shopId: string, generation: number) =>
    (
      await sql<{
        result: string;
      }>`SELECT public.finalize_shop_privacy_generation(${shopId},${generation}::bigint,20) AS result`.execute(db)
    ).rows[0]?.result;
  /** The worker confirms queue removal before compaction; this stands in for it. */
  const confirmQueueCleanup = (shopId: string) =>
    sql`UPDATE shopify_webhook_deliveries d SET queue_cleanup_pending=false
      FROM shop_privacy_transport_scope t JOIN inbox_messages i ON i.id=t.inbox_id
      WHERE d.inbox_id=t.inbox_id AND t.shop_id=${shopId} AND i.erasure_state='erased'`.execute(db);
  async function drain(shopId: string, generations = [2, 1]) {
    // Generations wait on each other, so only a round that repeats the last one has settled.
    for (let round = 0, last = ''; round < 200; round++) {
      await confirmQueueCleanup(shopId);
      const results: (string | undefined)[] = [];
      for (const generation of generations) results.push(await finalize(shopId, generation));
      if (!results.includes('progress') && results.join() === last) return results;
      last = results.join();
    }
    throw new Error('Shop erasure did not converge');
  }
  return {
    collect,
    confirmQueueCleanup,
    count,
    createShop,
    credential,
    decisions,
    destination,
    drain,
    drained,
    finalize,
    merchantRows,
    privateUninstall,
    receive,
    redact,
    reinstall,
    shift,
    threeGenerations,
    window,
  };
}

/** What `seedShared` plus one credential leaves before erasure. */
export const seededRows = {
  shop_credentials: 1,
  product_configs: 1,
  config_revisions: 1,
  method_catalog: 2,
  merchant_preferences: 1,
  idempotency_records: 8,
};
export const erasedRows = Object.fromEntries(Object.keys(seededRows).map((table) => [table, 0]));
