import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ARTWORK_POLICY, receiveVerifiedShopifyWebhook } from '@insignia/application';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createArtworkRepository } from '../src/repositories/artwork.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { markShopifyProductDeleted } from '../src/repositories/product-presence.js';
import { createPurchaseRepository } from '../src/repositories/purchase.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { openTestDatabase } from './support/postgres.js';
import { purchaseFixture, unverifiedCustomizedLine } from './support/purchase-fixture.js';

describe.runIf(Boolean(process.env.DATABASE_URL))('shop privacy finalizer', () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  beforeAll(async () => {
    db = await openTestDatabase();
  });
  afterAll(async () => db?.destroy());

  async function fixture() {
    const shopId = randomUUID();
    const shopDomain = `${shopId}.myshopify.com`;
    const shopifyShopId = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 14)}`).toString();
    const tenant = createTenantRepository(db);
    await db.transaction().execute((tx) =>
      tenant.createShop(tx, {
        shopId,
        shopDomain,
        shopifyShopId,
        externalInstallationId: 'gid://shopify/AppInstallation/1',
      }),
    );
    const deactivate = () =>
      sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${shopId} AND generation=1`.execute(
        db,
      );
    const receive = () => stage(shopDomain, shopifyShopId);
    return { shopId, shopDomain, shopifyShopId, deactivate, receive, tenant };
  }

  async function stage(shopDomain: string, shopifyShopId: string) {
    const receipt = await createShopifyWebhookRepository(db).receive({
      shopDomain: 'synthetic-routing.myshopify.com',
      topic: 'shop/redact',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ shop_id: shopifyShopId, shop_domain: shopDomain })),
    });
    return createCustomerPrivacyRepository(db).processInbox(receipt.id);
  }

  const insertConfig = (shopId: string, id: string) =>
    sql`INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value)
      VALUES(${shopId},${id},${id},'test','{"merchantData":true}')`.execute(db);
  const configs = async (shopId: string) =>
    (await sql<{ config_id: string }>`SELECT config_id FROM product_configs WHERE shop_id=${shopId}`.execute(db)).rows;
  async function finalize(shopId: string, generation = 1) {
    return (
      await sql<{
        result: string;
      }>`SELECT public.finalize_shop_privacy_generation(${shopId},${generation}::bigint,20) result`.execute(db)
    ).rows[0]?.result;
  }
  async function confirmFixtureQueueCleanup(shopId: string) {
    await sql`UPDATE shopify_webhook_deliveries d SET queue_cleanup_pending=false
      FROM shop_privacy_transport_scope t JOIN inbox_messages i ON i.id=t.inbox_id
      WHERE d.inbox_id=t.inbox_id AND t.shop_id=${shopId} AND i.erasure_state='erased'`.execute(db);
  }
  async function drain(shopId: string, cleanQueue = true) {
    for (let i = 0; i < 100; i++) {
      if (cleanQueue) await confirmFixtureQueueCleanup(shopId);
      const result = await finalize(shopId);
      if (result !== 'progress') return result;
    }
    throw new Error('Shop privacy finalizer did not converge');
  }

  it('holds a newly delivered generationless request after a reinstall has also deactivated', async () => {
    const f = await fixture();
    await f.deactivate();
    await db.transaction().execute((tx) => f.tenant.startInstallation(tx, f.shopId, 'gid://shopify/AppInstallation/2'));
    await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp()
      WHERE shop_id=${f.shopId} AND generation=2`.execute(db);

    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    expect(await finalize(f.shopId, 2)).toBe('no_authority');
  });

  /** Superuser-only fixture clock: collection times are immutable for every ordinary writer. */
  const collectedAgo = (inboxId: string, age: string) =>
    db.transaction().execute(async (tx) => {
      await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
      await sql`UPDATE inbox_messages SET collected_at=clock_timestamp()-${age}::interval,
        received_at=clock_timestamp()-${age}::interval,
        purge_after=clock_timestamp()-${age}::interval+interval '7 days' WHERE id=${inboxId}::uuid`.execute(tx);
    });
  const requestLinks = async (inboxId: string) =>
    (
      await sql<{
        order_id: string;
      }>`SELECT order_id FROM customer_privacy_order_links WHERE inbox_id=${inboxId}::uuid`.execute(db)
    ).rows.map((row) => row.order_id);

  async function receiveDataRequest(f: Awaited<ReturnType<typeof fixture>>) {
    return createShopifyWebhookRepository(db).receive({
      shopDomain: f.shopDomain,
      topic: 'customers/data_request',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        `{"shop_id":${f.shopifyShopId},"customer":{"id":1},"data_request":{"id":42},"orders_requested":[7]}`,
      ),
    });
  }

  it('holds shop staging while a customer data request awaits processing', async () => {
    const f = await fixture();
    await receiveDataRequest(f);
    await f.deactivate();
    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    expect(await finalize(f.shopId)).toBe('no_authority');
  });

  it('holds a staged fence while a customer data request awaits processing, and only until then', async () => {
    const f = await fixture();
    await insertConfig(f.shopId, 'retained');
    await f.deactivate();
    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    const inbox = await receiveDataRequest(f);
    const body = await sql`SELECT state, payload FROM inbox_messages WHERE id=${inbox.id}::uuid`.execute(db);
    expect(await drain(f.shopId)).toBe('dependency_pending');
    expect((await sql`SELECT state, payload FROM inbox_messages WHERE id=${inbox.id}::uuid`.execute(db)).rows).toEqual(
      body.rows,
    );
    expect(await configs(f.shopId)).toEqual([{ config_id: 'retained' }]);

    expect(await createCustomerPrivacyRepository(db).processInbox(inbox.id)).toMatchObject({
      kind: 'DATA_REQUEST_PENDING_EXPORT',
    });
    // Like any delivery collected after the fence, its raw routing stays until its seven-day deadline.
    expect(await drain(f.shopId)).toBe('dependency_pending');
    expect(await configs(f.shopId)).toEqual([]);
    expect(await requestLinks(inbox.id)).toEqual([]);
    await collectedAgo(inbox.id, '7 days 1 minute');
    await createShopifyWebhookRepository(db).cleanupExpiredQueueJobs(100, async () => true);
    await sql`UPDATE shopify_webhook_deliveries SET queue_cleanup_pending=false WHERE inbox_id=${inbox.id}::uuid`.execute(
      db,
    );
    await sql`SELECT public.expire_shopify_webhook_routes(100)`.execute(db);
    expect(await drain(f.shopId)).toBe('drained');
  });

  // The merchant can export a request only through the installation that received it, while that
  // installation is active, and nothing reactivates one. Erasure needs it inactive, so no age holds it.
  it.each(['0 seconds', '29 days 23 hours 59 minutes', '30 days 1 minute'])(
    'erases the shop once its customer data request is staged (request age %s)',
    async (age) => {
      const f = await fixture();
      await insertConfig(f.shopId, 'merchant');
      const inbox = await receiveDataRequest(f);
      const repo = createCustomerPrivacyRepository(db);
      expect(await repo.processInbox(inbox.id)).toMatchObject({ kind: 'DATA_REQUEST_PENDING_EXPORT' });
      const scope = { shopId: f.shopId, installationGeneration: '1' };
      await sql`UPDATE installation_generations SET activated_at=activated_at-interval '40 days'
        WHERE shop_id=${f.shopId}`.execute(db);
      await collectedAgo(inbox.id, age);
      expect(await repo.readDataRequest(scope, inbox.id)).not.toBeNull();
      await f.deactivate();
      expect(await repo.readDataRequest(scope, inbox.id)).toBeNull();

      expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
      expect(await drain(f.shopId)).toBe('drained');
      expect(await configs(f.shopId)).toEqual([]);
      expect(await requestLinks(inbox.id)).toEqual([]);
      expect(
        (await sql`SELECT shop_domain,shopify_shop_id FROM shops WHERE shop_id=${f.shopId}`.execute(db)).rows,
      ).toEqual([{ shop_domain: `${f.shopId}.erased.invalid`, shopify_shop_id: null }]);
      // The receipt stays as minimal proof.
      expect(
        (
          await sql`SELECT operation,request_id FROM customer_privacy_receipts WHERE inbox_id=${inbox.id}::uuid`.execute(
            db,
          )
        ).rows,
      ).toEqual([{ operation: 'DATA_REQUEST_PENDING_EXPORT', request_id: '42' }]);
    },
  );

  it('keeps the order links of a customer data request immutable outside shop erasure', async () => {
    const f = await fixture();
    const inbox = await receiveDataRequest(f);
    await createCustomerPrivacyRepository(db).processInbox(inbox.id);
    await f.deactivate();
    await expect(
      sql`DELETE FROM customer_privacy_order_links WHERE inbox_id=${inbox.id}::uuid`.execute(db),
    ).rejects.toMatchObject({ code: '23000' });
    expect(await requestLinks(inbox.id)).toEqual(['gid://shopify/Order/7']);
  });

  it('does not finalize a successor fence staged by schema 72', async () => {
    const f = await fixture();
    await f.deactivate();
    await db.transaction().execute((tx) => f.tenant.startInstallation(tx, f.shopId, 'gid://shopify/AppInstallation/2'));
    await insertConfig(f.shopId, 'successor');
    await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp()
      WHERE shop_id=${f.shopId} AND generation=2`.execute(db);
    const receipt = await createShopifyWebhookRepository(db).receive({
      shopDomain: f.shopDomain,
      topic: 'shop/redact',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ shop_id: f.shopifyShopId, shop_domain: f.shopDomain })),
    });
    const legacy = readFileSync(
      new URL('../migrations/20261113000100_batched_buyer_session_erasure.sql', import.meta.url),
      'utf8',
    );
    const stageDefinition = legacy.match(
      /CREATE OR REPLACE FUNCTION public\.stage_shop_privacy_inbox[\s\S]*?END \$\$;/,
    )?.[0];
    if (!stageDefinition) throw new Error('Expected schema-72 shop erasure staging function');
    // Isolate the legacy function body to this transaction. Rollback restores
    // the migrated definition and also keeps this test's fixture out of other cases.
    const rollback = new Error('rollback legacy erasure fixture');
    await assertLegacyHold();
    async function assertLegacyHold() {
      await expect(
        db.transaction().execute(async (tx) => {
          await sql.raw(stageDefinition as string).execute(tx);
          const { rows } = await sql<{ result: { kind: string } }>`
          SELECT public.process_customer_privacy_inbox(${receipt.id}::uuid) AS result
        `.execute(tx);
          expect(rows[0]?.result.kind).toBe('SHOP_ERASURE_STAGED');
          const { rows: proof } = await sql<{ result: string }>`
          SELECT public.finalize_shop_privacy_generation(${f.shopId},2,20) AS result
        `.execute(tx);
          expect(proof[0]?.result).toBe('no_authority');
          expect((await sql`SELECT config_id FROM product_configs WHERE shop_id=${f.shopId}`.execute(tx)).rows).toEqual(
            [{ config_id: 'successor' }],
          );
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    }
  });

  it('removes raw delivery routing once the queue is clean and acknowledges only exact retries', async () => {
    const f = await fixture();
    await f.deactivate();
    const hooks = createShopifyWebhookRepository(db);
    const delivery = {
      shopDomain: f.shopDomain,
      topic: 'shop/redact',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: randomUUID(),
      name: null,
      rawBody: Buffer.from(JSON.stringify({ shop_id: f.shopifyShopId, shop_domain: f.shopDomain })),
    };
    const receipt = await hooks.receive(delivery);
    await createCustomerPrivacyRepository(db).processInbox(receipt.id);
    expect(await drain(f.shopId, false)).toBe('dependency_pending');
    await confirmFixtureQueueCleanup(f.shopId);
    expect(await drain(f.shopId)).toBe('drained');
    expect(
      await receiveVerifiedShopifyWebhook(
        hooks,
        {
          async ensureEnqueued() {
            throw new Error('A completed retry must not send a job');
          },
        },
        delivery,
      ),
    ).toEqual({ kind: 'processed', inboxId: receipt.id, queue: 'not_needed' });
    await expect(hooks.receive({ ...delivery, eventId: randomUUID() })).rejects.toThrow('conflicts');
    expect(
      await hooks.withQueueHandoff(receipt.id, async () => {
        throw new Error('A compacted receipt must not reach the queue');
      }),
    ).toBe('expired');
    expect(
      (await sql`SELECT external_delivery_id FROM inbox_messages WHERE id=${receipt.id}::uuid`.execute(db)).rows,
    ).toEqual([{ external_delivery_id: null }]);
    expect(
      (await sql`SELECT 1 FROM shopify_webhook_deliveries WHERE inbox_id=${receipt.id}::uuid`.execute(db)).rows,
    ).toEqual([]);
    await sql`UPDATE shop_privacy_replays SET forget_at=clock_timestamp()-interval '1 second'
      WHERE inbox_id=${receipt.id}::uuid`.execute(db);
    await sql`SELECT public.finalize_pending_shop_privacy(1)`.execute(db);
    expect((await sql`SELECT 1 FROM shop_privacy_replays WHERE inbox_id=${receipt.id}::uuid`.execute(db)).rows).toEqual(
      [],
    );
  });

  it.each([
    { phase: 'before finalization', alreadyDrained: false },
    { phase: 'after finalization', alreadyDrained: true },
  ])('expires generationless routing $phase, then settles its unread obligation', async ({ alreadyDrained }) => {
    const f = await fixture();
    await f.deactivate();
    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    if (alreadyDrained) expect(await drain(f.shopId)).toBe('drained');
    const hooks = createShopifyWebhookRepository(db);
    const receipt = await hooks.receive({
      shopDomain: f.shopDomain,
      topic: 'orders/create',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: randomUUID(),
      name: 'late-route',
      rawBody: Buffer.from('{"id":247,"email":"not-retained@example.invalid"}'),
    });
    expect(receipt.installationGeneration).toBeNull();
    if (!alreadyDrained) expect(await drain(f.shopId)).toBe('dependency_pending');
    const routing = () => sql`SELECT 1 FROM shopify_webhook_deliveries WHERE inbox_id=${receipt.id}::uuid`.execute(db);
    await sql`SELECT public.finalize_pending_shop_privacy(3)`.execute(db);
    expect((await routing()).rows).toHaveLength(1);
    await sql`UPDATE inbox_messages SET purge_after=clock_timestamp() WHERE id=${receipt.id}::uuid`.execute(db);
    expect((await hooks.eraseExpiredPayloads(100)).blockedUnsupportedIds).toContain(receipt.id);
    expect(await hooks.cleanupExpiredQueueJobs(100, async () => false)).not.toContain(receipt.id);
    await sql`SELECT public.finalize_pending_shop_privacy(3)`.execute(db);
    expect((await routing()).rows).toHaveLength(1);
    expect(await hooks.cleanupExpiredQueueJobs(100, async () => true)).toContain(receipt.id);
    await sql`SELECT public.finalize_pending_shop_privacy(3)`.execute(db);
    expect((await routing()).rows).toHaveLength(0);
    expect((await hooks.eraseExpiredPayloads(100)).blockedUnsupportedIds).not.toContain(receipt.id);
    expect(
      (
        await sql`SELECT i.external_delivery_id,i.installation_generation,i.state,f.purpose,f.captured_fields
       FROM inbox_messages i JOIN webhook_obligation_facts f ON f.inbox_id=i.id WHERE i.id=${receipt.id}::uuid`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      {
        external_delivery_id: null,
        installation_generation: null,
        state: 'processed',
        purpose: 'UNQUALIFIED',
        captured_fields: {},
      },
    ]);
    expect(await finalize(f.shopId)).toBe('drained');
  });

  type Late = { topic: string; body: string; triggeredAt?: Date };
  const refusedRequest = (f: { shopifyShopId: string }) => ({
    topic: 'customers/data_request',
    body: `{"shop_id":${f.shopifyShopId},"customer":{"id":null},"data_request":{"id":42},"orders_requested":[7]}`,
  });
  const oversizedRequest = (f: { shopifyShopId: string }) => ({
    topic: 'customers/data_request',
    body: `{"shop_id":${f.shopifyShopId},"customer":{"id":4711},"data_request":{"id":42},"orders_requested":[${Array.from({ length: 1001 }, (_, i) => i + 1).join()}]}`,
  });
  const redactOrder7 = (f: { shopifyShopId: string }) => ({
    topic: 'customers/redact',
    body: `{"shop_id":${f.shopifyShopId},"customer":{"id":4711},"orders_to_redact":[7]}`,
  });
  const receiveLate = async (shopDomain: string, { topic, body, triggeredAt }: Late) =>
    (
      await createShopifyWebhookRepository(db).receive({
        shopDomain,
        topic,
        apiVersion: '2026-07',
        triggeredAt: triggeredAt ?? new Date(),
        deliveryId: randomUUID(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(body),
      })
    ).id;
  /** Seven days pass and the worker's own passes run: byte expiry, queue cleanup, finalization. */
  async function expireUnread(...inboxIds: string[]) {
    const hooks = createShopifyWebhookRepository(db);
    for (const id of inboxIds) await collectedAgo(id, '7 days 1 minute');
    while ((await hooks.eraseExpiredPayloads(100)).erasedIds.length);
    while ((await hooks.cleanupExpiredQueueJobs(100, async () => true)).length);
  }
  async function workerPasses() {
    // Shops that other tests left on hold share this database, so rotate until a whole round moved none of them.
    for (let still = 0, pending = 1; still < pending; ) {
      const row = (
        await sql<{ summary: Record<string, number>; pending: number }>`
          SELECT public.finalize_pending_shop_privacy(10) summary,
            (SELECT count(*)::integer FROM shop_privacy_finalization_targets t
             LEFT JOIN shop_privacy_finalization f USING(shop_id,installation_generation)
             WHERE f.drained_at IS NULL) pending`.execute(db)
      ).rows[0];
      if (!row) throw new Error('No finalizer summary');
      const { progress = 0, drained = 0, ...held } = row.summary;
      still = progress + drained ? 0 : still + Object.values(held).reduce((sum, count) => sum + count, 0);
      pending = row.pending;
    }
  }
  const receiptOf = async (inboxId: string) =>
    (
      await sql<{ state: string; captured_fields: unknown; correlated: boolean | null }>`
        SELECT i.state,w.captured_fields,r.domain_digest IS NOT NULL AS correlated FROM inbox_messages i
        LEFT JOIN webhook_obligation_facts w ON w.inbox_id=i.id
        LEFT JOIN shopify_expired_transport r ON r.inbox_id=i.id WHERE i.id=${inboxId}::uuid`.execute(db)
    ).rows[0];
  const settled = { state: 'processed', captured_fields: {}, correlated: false };
  const orderFences = async (shopId: string) =>
    (
      await sql<{
        order_id: string;
      }>`SELECT order_id FROM customer_order_erasure_fences WHERE shop_id=${shopId}`.execute(db)
    ).rows.map((row) => row.order_id);
  const identityOf = async (shopId: string) =>
    (await sql`SELECT shop_domain,shopify_shop_id FROM shops WHERE shop_id=${shopId}`.execute(db)).rows;
  const erasedIdentity = (shopId: string) => [{ shop_domain: `${shopId}.erased.invalid`, shopify_shop_id: null }];
  const reinstall = async (f: { shopDomain: string; shopifyShopId: string }, installation: number) => {
    const tenant = createTenantRepository(db);
    const identity = {
      shopDomain: f.shopDomain,
      shopifyShopId: f.shopifyShopId,
      externalInstallationId: `gid://shopify/AppInstallation/${installation}`,
    };
    const expected = await tenant.getManagedInstallationState(f.shopDomain);
    await db.transaction().execute((tx) =>
      tenant.ensureManagedInstallation(tx, {
        ...identity,
        expected,
        observationStartedAt: new Date(),
        confirmation: identity,
      }),
    );
  };

  it.each([
    { refused: 'a customer without an ID', body: refusedRequest },
    { refused: 'more than 1000 orders', body: oversizedRequest },
  ])('erases a shop whose customer data request was refused until it expired ($refused)', async ({ body }) => {
    const f = await fixture();
    await insertConfig(f.shopId, 'merchant');
    const request = await receiveLate(f.shopDomain, body(f));
    await expect(createCustomerPrivacyRepository(db).processInbox(request)).rejects.toThrow();
    await f.deactivate();
    await expireUnread(request);
    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    expect(await drain(f.shopId)).toBe('drained');
    expect(await configs(f.shopId)).toEqual([]);
    expect(await identityOf(f.shopId)).toEqual(erasedIdentity(f.shopId));
    expect(await receiptOf(request)).toEqual(settled);
  });

  it.each([
    { late: 'a refused customer data request', delivery: refusedRequest, holdsAll: true },
    {
      late: 'a refused customer erasure',
      delivery: (f: { shopifyShopId: string }) => ({ ...oversizedRequest(f), topic: 'customers/redact' }),
      holdsAll: false,
    },
    { late: 'an order update', delivery: () => ({ topic: 'orders/updated', body: '{"id":7}' }), holdsAll: false },
  ])('finishes an erasure that $late reached after deactivation', async ({ delivery, holdsAll }) => {
    const f = await fixture();
    await insertConfig(f.shopId, 'merchant');
    await f.deactivate();
    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    const late = await receiveLate(f.shopDomain, delivery(f));
    // Its body can still be read, so it holds: a data request before any deletion, another delivery at the end.
    expect(await drain(f.shopId)).toBe('dependency_pending');
    await workerPasses();
    expect(await configs(f.shopId)).toHaveLength(holdsAll ? 1 : 0);
    expect(await identityOf(f.shopId)).toEqual([{ shop_domain: f.shopDomain, shopify_shop_id: f.shopifyShopId }]);
    expect(await receiptOf(late)).toMatchObject({ state: 'pending', captured_fields: null });

    await expireUnread(late);
    await workerPasses();
    expect(await drain(f.shopId)).toBe('drained');
    expect(await configs(f.shopId)).toEqual([]);
    expect(await identityOf(f.shopId)).toEqual(erasedIdentity(f.shopId));
    expect(await receiptOf(late)).toEqual(settled);
  });

  it('forgets a customer erasure that arrives after the shop was erased, once it expires', async () => {
    const f = await fixture();
    await f.deactivate();
    await f.receive();
    expect(await drain(f.shopId)).toBe('drained');
    const late = await receiveLate(f.shopDomain, redactOrder7(f));
    await expect(createCustomerPrivacyRepository(db).processInbox(late)).rejects.toThrow('unknown');
    await workerPasses();
    expect(await receiptOf(late)).toMatchObject({ state: 'pending' });
    await expireUnread(late);
    expect(await receiptOf(late)).toMatchObject({ captured_fields: { customer: { id: '4711' } } });
    await workerPasses();
    expect(await receiptOf(late)).toEqual(settled);
  });

  it('keeps expired unread deliveries of a shop that is installed again, and of another shop', async () => {
    const f = await fixture();
    const other = await fixture();
    await f.deactivate();
    // The routing header is not signed; the body names the other shop.
    const foreign = await receiveLate(f.shopDomain, refusedRequest(other));
    const beforeReinstall = await receiveLate(f.shopDomain, refusedRequest(f));
    await expireUnread(foreign, beforeReinstall);
    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    await db.transaction().execute((tx) => f.tenant.startInstallation(tx, f.shopId, 'gid://shopify/AppInstallation/2'));
    const active = await receiveLate(f.shopDomain, refusedRequest(f));
    await expireUnread(active);
    await workerPasses();
    for (const id of [foreign, beforeReinstall, active])
      expect(await receiptOf(id)).toMatchObject({
        state: 'pending',
        captured_fields: { data_request: { id: '42' }, orders_requested: ['7'] },
      });

    const erased = await fixture();
    await erased.deactivate();
    const misrouted = await receiveLate(erased.shopDomain, refusedRequest(other));
    await expireUnread(misrouted);
    await erased.receive();
    await workerPasses();
    expect(await drain(erased.shopId)).toBe('drained');
    expect(await receiptOf(misrouted)).toMatchObject({
      state: 'pending',
      captured_fields: { shop_id: other.shopifyShopId },
    });
  });

  it('settles an expired delivery that the erased installation received, whatever shop its body names', async () => {
    const f = await fixture();
    const other = await fixture();
    const misrouted = await receiveLate(f.shopDomain, refusedRequest(other));
    await f.deactivate();
    await expireUnread(misrouted);
    await f.receive();
    await workerPasses();
    expect(await drain(f.shopId)).toBe('drained');
    expect(await receiptOf(misrouted)).toEqual(settled);
    expect(await identityOf(other.shopId)).toEqual([
      { shop_domain: other.shopDomain, shopify_shop_id: other.shopifyShopId },
    ]);
  });

  it.each([
    { when: 'before the uninstall', beforeUninstall: true, order: true },
    { when: 'before the uninstall, for an order Insignia never stored', beforeUninstall: true, order: false },
    { when: 'after the uninstall', beforeUninstall: false, order: true },
    { when: 'after the uninstall, for an order Insignia never stored', beforeUninstall: false, order: false },
  ])('erases a shop after a customer erasure that names an order ($when)', async ({ beforeUninstall, order }) => {
    const f = await fixture();
    const orderCreated = new Date().toISOString();
    if (order)
      await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
        VALUES(${randomUUID()}::uuid,${f.shopId},1,'gid://shopify/Order/7',${orderCreated}::timestamptz,'USD',2001,true)`.execute(
        db,
      );
    if (!beforeUninstall) await f.deactivate();
    const redact = await receiveLate(f.shopDomain, redactOrder7(f));
    expect(await createCustomerPrivacyRepository(db).processInbox(redact)).toMatchObject({ kind: 'ERASURE_STAGED' });
    if (beforeUninstall) await f.deactivate();
    expect(await requestLinks(redact)).toEqual(['gid://shopify/Order/7']);
    expect(await orderFences(f.shopId)).toEqual(['gid://shopify/Order/7']);
    // No shop erasure yet: nobody may take the redacted order out of its fence.
    for (const table of ['customer_privacy_order_links', 'customer_order_erasure_fences'])
      await expect(
        sql`DELETE FROM ${sql.table(table)} WHERE order_id='gid://shopify/Order/7'`.execute(db),
      ).rejects.toMatchObject({ code: '23000' });

    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    expect(await drain(f.shopId)).toBe('drained');
    expect(await requestLinks(redact)).toEqual([]);
    expect(await orderFences(f.shopId)).toEqual([]);
    expect(await identityOf(f.shopId)).toEqual(erasedIdentity(f.shopId));
    expect(
      (
        await sql`SELECT operation,requested_order_count FROM customer_privacy_receipts WHERE inbox_id=${redact}::uuid`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ operation: 'ERASURE_STAGED', requested_order_count: 1 }]);

    // Without its fence the order still cannot return: its installation is fenced for good.
    await reinstall(f, 2);
    const hook = await receiveLate(f.shopDomain, {
      topic: 'orders/updated',
      body: '{"id":7,"admin_graphql_api_id":"gid://shopify/Order/7"}',
    });
    const reconcile = (createdAt: string, inboxId?: string) =>
      createPurchaseRepository(db).reconcile({
        ...(inboxId ? { inboxId } : {}),
        order: {
          shopId: f.shopId,
          installationGeneration: '2',
          orderId: 'gid://shopify/Order/7',
          createdAt,
          updatedAt: new Date().toISOString(),
          observedAt: new Date().toISOString(),
          currency: 'USD',
          country: 'US',
          marketId: '1',
          totalPriceMinor: '2001',
          contextVerified: true,
          test: true,
          sourceApiVersion: '2026-07',
          edited: false,
          complete: true,
          financialStatus: 'PAID',
          cancelledAt: null,
          lines: [unverifiedCustomizedLine()],
          transactions: [],
          refunds: [],
        },
        bindings: [],
        exception: 'AUTHORIZATION_INCOMPLETE',
        firstPaidAt: null,
      });
    const { rows } = await sql<{ first: Date; gap: Date }>`
      SELECT early.activated_at-interval '1 day' AS first,
        early.deactivated_at+(later.activated_at-early.deactivated_at)/2 AS gap
      FROM installation_generations early JOIN installation_generations later USING(shop_id)
      WHERE early.shop_id=${f.shopId} AND early.generation=1 AND later.generation=2`.execute(db);
    const window = rows[0];
    if (!window) throw new Error('Expected both installation windows');
    expect(await reconcile(orderCreated, hook)).toEqual({ kind: 'not_customized' });
    for (const at of [window.first, window.gap])
      expect(await reconcile(at.toISOString())).toEqual({ kind: 'not_customized' });
    expect((await sql`SELECT 1 FROM purchase_orders WHERE shop_id=${f.shopId}`.execute(db)).rows).toEqual([]);

    // And a new customer erasure is fenced again for the new installation.
    const again = await receiveLate(f.shopDomain, redactOrder7(f));
    await createCustomerPrivacyRepository(db).processInbox(again);
    await workerPasses();
    expect(await finalize(f.shopId)).toBe('drained');
    expect(await finalize(f.shopId, 2)).toBe('no_authority');
    expect(await orderFences(f.shopId)).toEqual(['gid://shopify/Order/7']);
  });

  it('drops the order fences of a customer erasure in batches, links first', async () => {
    const f = await fixture();
    const other = await fixture();
    const ids = Array.from({ length: 45 }, (_, i) => i + 1);
    const redactAll = (shop: { shopifyShopId: string }) => ({
      topic: 'customers/redact',
      body: `{"shop_id":${shop.shopifyShopId},"customer":{"id":1},"orders_to_redact":[${ids.join()}]}`,
    });
    const redact = await receiveLate(f.shopDomain, redactAll(f));
    const otherRedact = await receiveLate(other.shopDomain, redactAll(other));
    for (const id of [redact, otherRedact]) await createCustomerPrivacyRepository(db).processInbox(id);
    await f.deactivate();
    await f.receive();
    const seen: string[] = [];
    for (let i = 0; i < 100; i++) {
      await confirmFixtureQueueCleanup(f.shopId);
      const result = await finalize(f.shopId);
      const step = `${(await requestLinks(redact)).length}/${(await orderFences(f.shopId)).length}`;
      if (seen.at(-1) !== step) seen.push(step);
      if (result !== 'progress') break;
    }
    expect(seen).toEqual(['45/45', '25/45', '5/45', '0/45', '0/25', '0/5', '0/0']);
    expect(await requestLinks(otherRedact)).toHaveLength(45);
    expect(await orderFences(other.shopId)).toHaveLength(45);
  });

  it('drains already-expired transport when its exact generation has erasure authority', async () => {
    const f = await fixture();
    const hooks = createShopifyWebhookRepository(db);
    const order = await hooks.receive({
      shopDomain: f.shopDomain,
      topic: 'orders/create',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: null,
      name: null,
      rawBody: Buffer.from('{"id":123}'),
    });
    await sql`UPDATE inbox_messages SET payload=''::bytea,erasure_state='erased'
      WHERE id=${order.id}::uuid`.execute(db);
    await f.deactivate();
    await f.receive();
    expect(await drain(f.shopId)).toBe('drained');
    expect(
      (await sql`SELECT state,external_delivery_id FROM inbox_messages WHERE id=${order.id}::uuid`.execute(db)).rows,
    ).toEqual([{ state: 'processed', external_delivery_id: null }]);
  });

  it('scrubs provider identity and requires a fresh confirmed installation before reconnecting the same tenant', async () => {
    const f = await fixture();
    await f.deactivate();
    await f.receive();
    expect(await drain(f.shopId)).toBe('drained');
    expect(
      (await sql`SELECT shop_domain,shopify_shop_id FROM shops WHERE shop_id=${f.shopId}`.execute(db)).rows,
    ).toEqual([{ shop_domain: `${f.shopId}.erased.invalid`, shopify_shop_id: null }]);
    const expected = await f.tenant.getManagedInstallationState(f.shopDomain);
    expect(expected).toMatchObject({ shopId: f.shopId, active: false, externalInstallationId: null });
    const install = (id: number) => {
      const identity = {
        shopDomain: f.shopDomain,
        shopifyShopId: f.shopifyShopId,
        externalInstallationId: `gid://shopify/AppInstallation/${id}`,
      };
      return db.transaction().execute((tx) =>
        f.tenant.ensureManagedInstallation(tx, {
          ...identity,
          expected,
          observationStartedAt: new Date(),
          confirmation: identity,
        }),
      );
    };
    await expect(install(1)).rejects.toMatchObject({ kind: 'state_changed' });
    expect(await install(2)).toMatchObject({
      outcome: 'REINSTALLED',
      state: { shopId: f.shopId, currentGeneration: '2', active: true },
    });
    expect(await finalize(f.shopId)).toBe('drained');
  });

  it('deletes shop-wide configuration only for a verified exact inactive current generation', async () => {
    const inactive = await fixture();
    await insertConfig(inactive.shopId, 'inactive');
    await inactive.deactivate();
    expect(await inactive.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });

    const blocked = await fixture();
    await insertConfig(blocked.shopId, 'blocked');
    expect(await blocked.receive()).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
    await blocked.deactivate();
    expect(await finalize(blocked.shopId)).toBe('no_authority');
    expect(await configs(blocked.shopId)).toEqual([{ config_id: 'blocked' }]);

    const reinstalled = await fixture();
    await insertConfig(reinstalled.shopId, 'shared');
    await reinstalled.deactivate();
    expect(await reinstalled.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    await db.transaction().execute(async (tx) => {
      await reinstalled.tenant.startInstallation(tx, reinstalled.shopId, 'gid://shopify/AppInstallation/2');
      await expect(finalize(reinstalled.shopId)).rejects.toMatchObject({ code: '55P03' });
    });
    expect(await finalize(reinstalled.shopId, 2)).toBe('no_authority');
    expect(await drain(reinstalled.shopId)).toBe('dependency_pending');
    expect(await configs(reinstalled.shopId)).toEqual([{ config_id: 'shared' }]);

    expect(await drain(inactive.shopId)).toBe('drained');
    expect(await configs(inactive.shopId)).toEqual([]);
    expect(await finalize(inactive.shopId)).toBe('drained');
  });

  it('#945: erases a setup marked as deleted in Shopify like any other', async () => {
    const shop = await fixture();
    await insertConfig(shop.shopId, '945001');
    await insertConfig(shop.shopId, '945002');
    expect(await markShopifyProductDeleted(db, shop.shopId, '945001')).toBe(true);
    await shop.deactivate();
    expect(await shop.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    expect(await drain(shop.shopId)).toBe('drained');
    expect(await configs(shop.shopId)).toEqual([]);
  });

  it('drains immutable purchase, quote and publication rows in FK order and scrubs a legacy private key first', async () => {
    const f = await purchaseFixture(db);
    const confirmed = randomUUID();
    const unconfirmed = randomUUID();
    await sql`INSERT INTO quote_authorization_sets(set_id,quote_id,shop_id,installation_generation,
      authorization_generation,authorization_epoch,key_id,public_key_fingerprint,first_valid_day,
      last_valid_day,valid_through_day,envelope_carrier,member_carriers,provisional_issuance_expires_at)
      SELECT ids.set_id,quote_id,shop_id,installation_generation,authorization_generation,authorization_epoch,
        key_id,public_key_fingerprint,first_valid_day,last_valid_day,valid_through_day,envelope_carrier,member_carriers,clock_timestamp()+interval '10 minutes'
      FROM quote_authorization_sets CROSS JOIN (VALUES (${confirmed}::uuid), (${unconfirmed}::uuid)) AS ids(set_id)
      WHERE quote_authorization_sets.set_id=${f.authorization.setId}::uuid`.execute(db);
    const confirmation = await sql`INSERT INTO quote_issuance_confirmations(set_id)
      VALUES (${confirmed}::uuid) RETURNING set_id`.execute(db);
    expect(confirmation.rows).toHaveLength(1);
    expect(await finalize(f.shopId)).toBe('no_authority');
    await expect(
      sql`DELETE FROM quote_authorization_sets WHERE set_id=${confirmed}::uuid`.execute(db),
    ).rejects.toMatchObject({ code: '23000' });
    const purchaseId = randomUUID();
    const orderCreated = new Date().toISOString();
    await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
      VALUES(${purchaseId}::uuid,${f.shopId},1,'gid://shopify/Order/101',${orderCreated}::timestamptz,'USD',2001,false)`.execute(
      db,
    );
    await sql`INSERT INTO purchase_bindings VALUES(${f.shopId},1,${purchaseId}::uuid,${f.quote.quoteId}::uuid,${f.authorization.setId}::uuid,'{}')`.execute(
      db,
    );
    await sql`INSERT INTO purchase_paid_facts(purchase_id,shop_id,installation_generation,occurred_at)
      VALUES(${purchaseId}::uuid,${f.shopId},1,${orderCreated}::timestamptz)`.execute(db);
    const usageDecision = JSON.stringify({
      kind: 'ELIGIBLE',
      units: 1,
      shopId: f.shopId,
      installationGeneration: '1',
      orderId: 'gid://shopify/Order/101',
      occurredAt: orderCreated,
      policy: { id: 'retired-plan', version: 'v1' },
      cycleId: 'retired-cycle',
    });
    await sql`INSERT INTO m9_order_usage(purchase_id,shop_id,installation_generation,order_id,first_paid_at,qualification,decision,history_policy_hash)
      VALUES(${purchaseId}::uuid,${f.shopId},1,'gid://shopify/Order/101',${orderCreated}::timestamptz,'ELIGIBLE',${usageDecision}::jsonb,repeat('a',64))`.execute(
      db,
    );
    await sql`INSERT INTO m9_usage_delivery_intents(purchase_id,shop_id,installation_generation,order_id,occurred_at,units,policy_id,policy_version,cycle_id,app_id,provider_shop_id,meter_handle)
      VALUES(${purchaseId}::uuid,${f.shopId},1,'gid://shopify/Order/101',${orderCreated}::timestamptz,1,'retired-plan','v1','retired-cycle','gid://shopify/App/1234',${`gid://shopify/Shop/${f.shopifyShopId}`},'retired-meter')`.execute(
      db,
    );
    // Seed the real pre-migration-71 state: deactivation has happened and a
    // wrapped private key still exists. The fixture restores the trigger before committing.
    await db.transaction().execute(async (tx) => {
      await sql`ALTER TABLE installation_generations DISABLE TRIGGER installation_deactivation_destroys_signing_keys`.execute(
        tx,
      );
      await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${f.shopId}`.execute(
        tx,
      );
      await sql`ALTER TABLE installation_generations ENABLE TRIGGER installation_deactivation_destroys_signing_keys`.execute(
        tx,
      );
    });
    const shopDomain = `${f.shopId}.myshopify.com`;
    await sql`UPDATE shops SET shop_domain=${shopDomain} WHERE shop_id=${f.shopId}`.execute(db);
    expect(await stage(shopDomain, f.shopifyShopId)).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    await expect(sql`DELETE FROM purchase_orders WHERE shop_id=${f.shopId}`.execute(db)).rejects.toMatchObject({
      code: '23000',
    });
    expect(await finalize(f.shopId)).toBe('progress');
    expect(
      (await sql`SELECT state,private_envelope,wrapping_key_id FROM signing_keys WHERE shop_id=${f.shopId}`.execute(db))
        .rows,
    ).toEqual([{ state: 'destroyed', private_envelope: null, wrapping_key_id: null }]);
    expect(await drain(f.shopId)).toBe('drained');
    expect(
      (await sql`SELECT set_id FROM quote_issuance_confirmations WHERE set_id=${confirmed}::uuid`.execute(db)).rows,
    ).toEqual([]);
    expect(
      (
        await sql`SELECT l.order_id FROM customer_privacy_order_links l
        JOIN customer_privacy_receipts r USING(inbox_id) WHERE r.shop_id=${f.shopId}`.execute(db)
      ).rows,
    ).toEqual([]);
    for (const relation of [
      'purchase_orders',
      'purchase_bindings',
      'purchase_paid_facts',
      'm9_order_usage',
      'm9_usage_delivery_intents',
      'accepted_quotes',
      'signing_keys',
      'quote_authorization_sets',
      'publication_operations',
      'config_revisions',
      'product_configs',
      'customer_order_erasure_fences',
    ]) {
      expect((await sql`SELECT 1 FROM ${sql.table(relation)} WHERE shop_id=${f.shopId}`.execute(db)).rows).toEqual([]);
    }
    const tenant = createTenantRepository(db);
    const successor = {
      shopDomain,
      shopifyShopId: f.shopifyShopId,
      externalInstallationId: 'gid://shopify/AppInstallation/2',
    };
    const expected = await tenant.getManagedInstallationState(shopDomain);
    await db.transaction().execute((tx) =>
      tenant.ensureManagedInstallation(tx, {
        ...successor,
        expected,
        confirmation: successor,
        observationStartedAt: new Date(),
      }),
    );
    const { rows: dates } = await sql<{ before_first: Date; between: Date; after_reinstall: Date }>`
      SELECT early.activated_at - interval '1 day' AS before_first,
        early.deactivated_at + (later.activated_at - early.deactivated_at) / 2 AS between,
        clock_timestamp() AS after_reinstall
      FROM installation_generations early JOIN installation_generations later USING(shop_id)
      WHERE early.shop_id=${f.shopId} AND early.generation=1 AND later.generation=2
    `.execute(db);
    const at = dates[0];
    if (!at) throw new Error('Expected both installation windows');
    const reconcile = (orderId: string, createdAt: string) =>
      createPurchaseRepository(db).reconcile({
        order: {
          shopId: f.shopId,
          installationGeneration: '2',
          orderId,
          createdAt,
          updatedAt: createdAt,
          observedAt: new Date().toISOString(),
          currency: 'USD',
          country: 'US',
          marketId: '1',
          totalPriceMinor: '2001',
          contextVerified: true,
          test: true,
          sourceApiVersion: '2026-07',
          edited: false,
          complete: true,
          financialStatus: 'PAID',
          cancelledAt: null,
          lines: [unverifiedCustomizedLine()],
          transactions: [],
          refunds: [],
        },
        bindings: [],
        exception: 'AUTHORIZATION_INCOMPLETE',
        firstPaidAt: null,
      });
    for (const [id, createdAt] of [
      ['101', orderCreated],
      ['102', at.before_first.toISOString()],
      ['103', at.between.toISOString()],
    ] as const) {
      expect(await reconcile(`gid://shopify/Order/${id}`, createdAt)).toEqual({ kind: 'not_customized' });
    }
    await reconcile('gid://shopify/Order/104', at.after_reinstall.toISOString());
    expect(
      (
        await sql`SELECT order_id,installation_generation::text FROM purchase_orders WHERE shop_id=${f.shopId}`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ order_id: 'gid://shopify/Order/104', installation_generation: '2' }]);
  });

  it('erases only fenced release evidence with a separate release custodian', async () => {
    const f = await fixture();
    const other = await fixture();
    await f.deactivate();
    expect(await f.receive()).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    const rollback = new Error('rollback production ownership fixture');
    await expect(
      db.transaction().execute(async (tx) => {
        const custodian = sql.id(`release_custody_${randomUUID().replaceAll('-', '')}`);
        await sql`CREATE ROLE ${custodian} NOLOGIN`.execute(tx);
        await sql`ALTER TABLE public.trusted_release_records OWNER TO ${custodian}`.execute(tx);
        for (const scope of [f, other])
          await sql`WITH evidence AS (
          SELECT ${scope.shopId}::text AS id,clock_timestamp() AS observed_at
        ) INSERT INTO trusted_release_records(record_id,shop_id,installation_generation,app_client_id,
            active_app_version_ref,expected_build,trusted_record,active_version_observed_at,
            active_version_evidence_sha256,evidence_digest)
          SELECT id,id,1,'app','version',
            jsonb_build_object('appVersionRef','version','shopId',id,'installationGeneration','1','appClientId','app'),
            jsonb_build_object('version','m5-trusted-release-v1','recordId',id,'activeAppVersionRef','version',
              'attestation',jsonb_build_object('evidenceKind','RELEASE_BOUND','appVersionRef','version','shopId',id,
                'installationGeneration','1','appClientId','app','observedAt',observed_at)),
            observed_at,repeat('a',64),repeat('b',64) FROM evidence`.execute(tx);

        await sql`SAVEPOINT spoofed_scope`.execute(tx);
        await sql`SET LOCAL ROLE ${custodian}`.execute(tx);
        await sql`SELECT set_config('insignia.shop_privacy_shop',${f.shopId},true),
        set_config('insignia.shop_privacy_generation','1',true)`.execute(tx);
        await expect(sql`DELETE FROM trusted_release_records WHERE shop_id=${f.shopId}`.execute(tx)).rejects.toThrow();
        await sql`ROLLBACK TO SAVEPOINT spoofed_scope`.execute(tx);

        for (let n = 0; n < 100; n++) {
          const { rows } = await sql<{ result: string }>`
          SELECT public.finalize_shop_privacy_generation(${f.shopId},1,20) AS result`.execute(tx);
          if (rows[0]?.result !== 'progress') break;
        }
        expect(
          (
            await sql`SELECT shop_id FROM trusted_release_records WHERE shop_id IN (${f.shopId},${other.shopId})`.execute(
              tx,
            )
          ).rows,
        ).toEqual([{ shop_id: other.shopId }]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('erases retired usage records linked to retail orders under the exact shop fence', async () => {
    const f = await fixture();
    const purchaseId = randomUUID();
    await insertConfig(f.shopId, 'erasable');
    await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
      VALUES(${purchaseId}::uuid,${f.shopId},1,'gid://shopify/Order/102',clock_timestamp(),'USD',2001,true)`.execute(
      db,
    );
    await sql`INSERT INTO m9_order_usage(purchase_id,shop_id,installation_generation,order_id,qualification,decision,history_policy_hash)
      VALUES(${purchaseId}::uuid,${f.shopId},1,'gid://shopify/Order/102','EXCLUDED','{"kind":"EXCLUDED","units":0,"reason":"TEST_ORDER"}',repeat('a',64))`.execute(
      db,
    );
    await f.deactivate();
    await f.receive();
    await expect(sql`DELETE FROM m9_order_usage WHERE shop_id=${f.shopId}`.execute(db)).rejects.toMatchObject({
      code: '23514',
    });
    expect(await drain(f.shopId)).toBe('drained');
    expect(await configs(f.shopId)).toEqual([]);
    expect((await sql`SELECT 1 FROM m9_order_usage WHERE shop_id=${f.shopId}`.execute(db)).rows).toEqual([]);
    expect((await sql`SELECT 1 FROM purchase_orders WHERE shop_id=${f.shopId}`.execute(db)).rows).toEqual([]);
  });

  it('keeps object custody until a successful late-write sweep and resumes from the same fence', async () => {
    const f = await fixture();
    const assetId = randomUUID();
    await sql`INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,owner_kind,
      declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at)
      VALUES(${assetId}::uuid,${f.shopId},1,repeat('a',64),'guest','image/png',12,'UPLOADING',
      ${`${assetId}/q`},${`${assetId}/o`},${`${assetId}/p`},statement_timestamp(),
      statement_timestamp()+interval '5 minutes',statement_timestamp()+interval '1 day')`.execute(db);
    await f.deactivate();
    await f.receive();
    expect(await drain(f.shopId)).toBe('storage_pending');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const storageCustody = createArtworkRepository(pool, db);
      const firstAttempt = new Date();
      expect(await storageCustody.markDeleting(assetId, firstAttempt)).toMatchObject({ state: 'DELETING' });
      await storageCustody.finishDeleting(assetId, firstAttempt);
      expect(await finalize(f.shopId)).toBe('storage_pending');
      const { rows } = await sql<{ settled_base: Date }>`
        SELECT greatest(updated_at,upload_until) AS settled_base FROM artwork_assets WHERE asset_id=${assetId}::uuid
      `.execute(db);
      const settledBase = rows[0]?.settled_base;
      if (!settledBase) throw new Error('Object custody disappeared before settlement');
      const boundary = +settledBase + ARTWORK_POLICY.leaseMs + 30_000;
      const earlyAttempt = new Date(boundary - 1);
      expect(await storageCustody.markDeleting(assetId, earlyAttempt)).toMatchObject({ state: 'DELETED' });
      await storageCustody.finishDeleting(assetId, earlyAttempt);
      expect(await finalize(f.shopId)).toBe('storage_pending');
      const lateAttempt = new Date(boundary + ARTWORK_POLICY.cleanup.resweepMs + 1);
      expect(await storageCustody.markDeleting(assetId, lateAttempt)).toMatchObject({ state: 'DELETED' });
      await storageCustody.finishDeleting(assetId, lateAttempt);
    } finally {
      await pool.end();
    }
    expect(await drain(f.shopId)).toBe('drained');
    expect((await sql`SELECT 1 FROM artwork_assets WHERE asset_id=${assetId}::uuid`.execute(db)).rows).toEqual([]);
  });

  it('accounts for the live PostgreSQL foreign keys that can hold purchase and object custody rows', async () => {
    const dependencies = await sql<{ parent: string; child: string }>`
      SELECT confrelid::regclass::text AS parent,conrelid::regclass::text AS child
      FROM pg_constraint WHERE contype='f' AND confrelid IN (
        'purchase_orders'::regclass,'artwork_assets'::regclass,'merchant_preview_assets'::regclass)
      ORDER BY parent,child`.execute(db);
    expect(dependencies.rows.map(({ parent, child }) => `${parent} <- ${child}`)).toEqual([
      'merchant_preview_assets <- config_revision_preview_assets',
      'purchase_orders <- customer_artwork_grants',
      'purchase_orders <- customer_artwork_notifications',
      'purchase_orders <- m9_order_usage',
      'purchase_orders <- m9_usage_delivery_intents',
      'purchase_orders <- purchase_artwork_events',
      'purchase_orders <- purchase_bindings',
      'purchase_orders <- purchase_design_payloads',
      'purchase_orders <- purchase_lines',
      'purchase_orders <- purchase_observations',
      'purchase_orders <- purchase_order_labels',
      'purchase_orders <- purchase_paid_facts',
      'purchase_orders <- purchase_refund_facts',
    ]);
  });
});
