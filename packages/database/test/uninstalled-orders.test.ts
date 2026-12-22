import { randomUUID } from 'node:crypto';
import type { PurchaseObservation } from '@insignia/application';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createArtworkRepository } from '../src/repositories/artwork.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createPurchaseRepository } from '../src/repositories/purchase.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';
import { openTestDatabase } from './support/postgres.js';
import { purchaseFixture } from './support/purchase-fixture.js';
import { releaseEndedFiles } from './support/release-files.js';
import { uninstallWindowFixture } from './support/uninstall-window-fixture.js';

const owner = 'b'.repeat(64);

describe.runIf(Boolean(process.env.DATABASE_URL))('orders of an uninstalled shop', () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  let lifecycle: ReturnType<typeof uninstallWindowFixture>;
  let orders: ReturnType<typeof createPurchaseRepository>;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const files = createArtworkRepository(pool);
  beforeAll(async () => {
    db = await openTestDatabase();
    lifecycle = uninstallWindowFixture(db);
    orders = createPurchaseRepository(db);
  });
  afterAll(async () => {
    // The simulated deletion sweeps of artwork.test.ts must not find a backlog of this file's released files.
    await pool.query(
      "UPDATE artwork_assets SET cleanup_attempt_at=clock_timestamp() WHERE state='DELETING' AND cleanup_attempt_at IS NULL",
    );
    await pool.end();
    await db?.destroy();
  });

  async function upload(shopId: string, generation: string, ownerKind: 'guest' | 'merchant') {
    const assetId = randomUUID();
    const claimId = randomUUID();
    const now = new Date();
    await files.create({
      assetId,
      shopId,
      installationGeneration: generation,
      ownerHash: owner,
      ownerKind,
      declaredMime: 'image/png',
      declaredBytes: 10,
      state: 'UPLOADING',
      quarantineKey: `q/${assetId}`,
      originalKey: `o/${assetId}`,
      previewKey: `p/${assetId}`,
      collectedAt: now,
      uploadUntil: new Date(+now + 300000),
      expiresAt: new Date(+now + 604800000),
      claimId: null,
      manifest: null,
      rejection: null,
    });
    await files.complete({ shopId, installationGeneration: generation, kind: 'merchant' }, assetId, now);
    await files.claim(assetId, claimId, now, new Date(+now + 60000));
    await files.prepare(
      assetId,
      claimId,
      {
        version: 'm6-inspection-v1',
        mimeType: 'image/png',
        byteLength: 10,
        sha256: '1'.repeat(64),
        width: 1,
        height: 1,
        previewSha256: '2'.repeat(64),
        previewByteLength: 10,
      },
      now,
    );
    await files.settle(assetId, claimId, now);
    return assetId;
  }

  /** A shop with an accepted offer for one design that uses one uploaded file, and the order it became. */
  async function shopWithOffer() {
    const shop = await lifecycle.createShop();
    const f = await purchaseFixture(db, {}, { shopId: shop.shopId, generation: '1' });
    await sql`UPDATE shops SET shopify_shop_id=${shop.shopifyShopId} WHERE shop_id=${shop.shopId}`.execute(db);
    await sql`UPDATE installation_generations SET activated_at='2026-09-01T00:00:00Z' WHERE shop_id=${shop.shopId}`.execute(
      db,
    );
    const bought = await upload(shop.shopId, '1', 'guest');
    const request = {
      groups: [
        {
          group: {
            productId: f.productId,
            configRevisionId: f.revisionId,
            variants: [
              { variantId: '1', quantity: 1 },
              { variantId: '2', quantity: 1 },
            ],
            design: { placements: [{ placementId: 'front', artwork: { kind: 'revision', revisionId: bought } }] },
          },
        },
      ],
    };
    await sql`INSERT INTO purchase_offer_payloads VALUES(${shop.shopId},1,${f.quote.quoteId}::uuid,clock_timestamp(),clock_timestamp()+interval '7 days',${JSON.stringify(request)}::jsonb,NULL)`.execute(
      db,
    );
    const offer = (
      await sql<{
        collected_at: Date;
        expires_at: Date;
      }>`SELECT collected_at,expires_at FROM purchase_offer_payloads WHERE quote_id=${f.quote.quoteId}::uuid`.execute(
        db,
      )
    ).rows[0]!;
    const number = BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`).toString();
    const observation = (generation: string): PurchaseObservation => {
      const lines = f.quote.economics.lines.map((line) => ({
        orderLineId: `gid://shopify/LineItem/${55 + line.lineIndex}`,
        lineIndex: line.lineIndex,
        productId: f.productId,
        variantId: line.variantId,
        quantity: line.quantity,
        unitPriceMinor: line.unitPriceMinor,
      }));
      return {
        order: {
          shopId: shop.shopId,
          installationGeneration: generation,
          orderId: `gid://shopify/Order/${number}`,
          createdAt: '2026-10-13T10:00:00.000Z',
          updatedAt: '2026-10-13T10:00:00.000Z',
          observedAt: '2026-10-13T10:01:00.000Z',
          currency: 'USD',
          // As the production order reader reports every order (read-order.ts).
          country: null,
          marketId: null,
          totalPriceMinor: '2001',
          contextVerified: false,
          test: true,
          sourceApiVersion: '2026-07',
          edited: false,
          complete: true,
          financialStatus: 'PAID',
          cancelledAt: null,
          lines: lines.map((line) => ({
            lineId: line.orderLineId,
            productId: line.productId,
            variantId: line.variantId,
            quantity: line.quantity,
            currentQuantity: line.quantity,
            originalUnitPriceMinor: line.unitPriceMinor,
            sellingPlanId: null,
            attributes: [{ key: '_insignia_quote_v2', value: 'verified-by-the-application' }],
          })),
          transactions: [],
          refunds: [],
        },
        bindings: [
          {
            quoteId: f.quote.quoteId,
            authorizationSetId: f.authorization.setId,
            quote: f.quote,
            lines,
            designPayload: {
              version: 'm8-purchase-design-v1',
              collectedAt: offer.collected_at.toISOString(),
              request,
              revisions: [],
            },
            payloadCollectedAt: offer.collected_at.toISOString(),
            payloadExpiresAt: offer.expires_at.toISOString(),
          },
        ],
        exception: null,
        firstPaidAt: null,
      };
    };
    const scope = (generation: string) => ({
      shopId: shop.shopId,
      installationGeneration: generation,
      kind: 'merchant' as const,
    });
    return { ...f, shop, number, bought, observation, scope };
  }
  type Offer = Awaited<ReturnType<typeof shopWithOffer>>;
  async function record(offer: Offer, generation: string, unbound: Partial<PurchaseObservation> = {}) {
    const purchase = await orders.reconcile({ ...offer.observation(generation), ...unbound });
    if (!('purchaseId' in purchase)) throw new Error('Expected a recorded order');
    return purchase.purchaseId;
  }
  async function shopWithOrder() {
    const offer = await shopWithOffer();
    const purchaseId = await record(offer, '1');
    /** What the merchant's current installation gets, or null when the installation may read nothing. */
    const read = async (generation: string) => {
      const scope = offer.scope(generation);
      const purchase = await orders.get(scope, purchaseId).catch((error: { code?: string }) => {
        if (error.code === 'NOT_FOUND') return null;
        throw error;
      });
      if (!purchase) return null;
      const file = await orders.getAuthorizedArtwork(scope, { purchaseId, assetId: offer.bought });
      return {
        design: purchase.bindings[0]?.designPayload !== null,
        file: file?.originalKey ?? null,
        state: purchase.artworkState,
      };
    };
    return { ...offer, purchaseId, read };
  }
  const states = async (...ids: string[]) =>
    Promise.all(
      ids.map(
        async (id) => (await pool.query('SELECT state FROM artwork_assets WHERE asset_id=$1', [id])).rows[0]?.state,
      ),
    );
  const stored = async (purchaseId: string) =>
    (
      await pool.query(
        `SELECT (SELECT count(*)::integer FROM purchase_design_payloads WHERE purchase_id=$1 AND payload IS NOT NULL) AS designs,
          (SELECT count(*)::integer FROM purchase_artwork_events WHERE purchase_id=$1 AND asset_id IS NOT NULL) AS attachments`,
        [purchaseId],
      )
    ).rows[0];
  /** An accepted design of the installation that uses one uploaded file. */
  async function acceptedDesign(shopId: string, generation: string) {
    const file = await upload(shopId, generation, 'guest');
    const request = {
      groups: [{ group: { design: { placements: [{ artwork: { kind: 'revision', revisionId: file } }] } } }],
    };
    await db.transaction().execute(async (tx) => {
      // An offer without its quote, which these tests do not need.
      await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
      await sql`INSERT INTO purchase_offer_payloads VALUES(${shopId},${generation}::bigint,${randomUUID()}::uuid,clock_timestamp(),clock_timestamp()+interval '7 days',${JSON.stringify(request)}::jsonb,NULL)`.execute(
        tx,
      );
    });
    return file;
  }
  /** The installations whose order data the shop may read now. */
  const readable = async (shopId: string) =>
    (
      await pool.query(
        'SELECT installation_generation::text AS g FROM order_data_readable WHERE shop_id=$1 ORDER BY 1',
        [shopId],
      )
    ).rows.map((row) => row.g);
  /** One pass of the worker, then what the artwork inspector would delete now. */
  async function clean(...ids: string[]) {
    await orders.cleanupDue(1000);
    await releaseEndedFiles(orders);
    const now = new Date();
    return Promise.all(ids.map(async (id) => (await files.markDeleting(id, now)) !== null));
  }
  /** Moves everything recorded about the installations back in time, as if this long had passed. */
  const pass = (shopId: string, interval: string) =>
    sql`UPDATE installation_generations SET activated_at=activated_at-${interval}::interval,
      deactivated_at=deactivated_at-${interval}::interval WHERE shop_id=${shopId}`.execute(db);

  it('keeps the design and artwork after an uninstall, serves them to nobody, and deletes what was never bought', async () => {
    const f = await shopWithOrder();
    const unbought = await upload(f.shopId, '1', 'guest');
    await sql`INSERT INTO customer_artwork_grants(capability_hash,shop_id,installation_generation,purchase_id,request_id,purpose,slots,expires_at)
      VALUES(${randomUUID().replaceAll('-', '').repeat(2)},${f.shopId},1,${f.purchaseId}::uuid,${randomUUID()}::uuid,'merchant','[{}]'::jsonb,clock_timestamp()+interval '1 day')`.execute(
      db,
    );
    await clean();
    expect(await f.read('1')).toEqual({ design: true, file: `o/${f.bought}`, state: 'READY' });
    expect(await states(f.bought, unbought)).toEqual(['USABLE', 'USABLE']);

    await lifecycle.privateUninstall(f.shop, 1);
    expect(await f.read('1')).toBeNull();
    expect(await clean(f.bought, unbought)).toEqual([false, true]);
    await pass(f.shopId, '71 hours');
    expect(await clean(f.bought)).toEqual([false]);
    expect(await stored(f.purchaseId)).toMatchObject({ designs: 1 });
    expect(
      (await pool.query('SELECT 1 FROM customer_artwork_grants WHERE purchase_id=$1', [f.purchaseId])).rowCount,
    ).toBe(0);
    // The upload copy of a kept file is still cleaned once its upload link has expired.
    expect(await files.markQuarantineCleanupAttempt(f.bought, new Date(Date.now() + 600000))).toBe(true);
  });

  it('gives the design and artwork back after a reinstall within the limit, to that shop only', async () => {
    const f = await shopWithOrder();
    const other = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await pass(f.shopId, '71 hours');
    await lifecycle.reinstall(f.shop, 2);
    await clean();
    expect(await f.read('2')).toEqual({ design: true, file: `o/${f.bought}`, state: 'READY' });
    expect(await f.read('1')).toBeNull();
    expect((await orders.list(f.scope('2'), { artwork: 'complete' })).map((row) => row?.purchaseId)).toEqual([
      f.purchaseId,
    ]);
    expect(await orders.list(f.scope('2'), { artwork: 'unavailable' })).toEqual([]);
    const request = { purchaseId: f.purchaseId, assetId: f.bought };
    expect(await orders.getAuthorizedArtwork(other.scope('1'), request)).toBeNull();
    expect(
      await orders.getAuthorizedArtwork(other.scope('1'), { ...request, purchaseId: other.purchaseId }),
    ).toBeNull();
    expect(await orders.get(other.scope('1'), f.purchaseId)).toBeNull();

    // Long after the limit the reinstalled shop still has it, until the order's own expiry.
    await pass(f.shopId, '60 days');
    expect(await clean(f.bought)).toEqual([false]);
    expect(await f.read('2')).toMatchObject({ design: true, state: 'READY' });
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
      await sql`UPDATE purchase_design_payloads SET collected_at=clock_timestamp()-interval '180 days',expires_at=clock_timestamp()-interval '1 second' WHERE purchase_id=${f.purchaseId}::uuid`.execute(
        tx,
      );
      await sql`UPDATE purchase_offer_payloads SET collected_at=clock_timestamp()-interval '180 days',expires_at=clock_timestamp()-interval '1 second' WHERE shop_id=${f.shopId}`.execute(
        tx,
      );
    });
    expect(await f.read('2')).toEqual({ design: false, file: null, state: 'ERASED' });
    expect(await clean(f.bought)).toEqual([true]);
    expect(await stored(f.purchaseId)).toMatchObject({ designs: 0 });
  });

  it('erases everything at the limit without a request from Shopify, and a later reinstall gets nothing back', async () => {
    const f = await shopWithOrder();
    const late = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await pass(f.shopId, '72 hours');
    expect(await clean(f.bought)).toEqual([true]);
    expect(await stored(f.purchaseId)).toEqual({ designs: 0, attachments: 0 });

    // A reinstall after the limit but before the worker's pass is too late as well, now and later.
    await lifecycle.privateUninstall(late.shop, 1);
    await pass(late.shopId, '72 hours');
    await lifecycle.reinstall(late.shop, 2);
    expect(await late.read('2')).toEqual({ design: false, file: null, state: 'ERASED' });
    expect((await orders.list(late.scope('2'), { artwork: 'unavailable' })).map((row) => row?.purchaseId)).toEqual([
      late.purchaseId,
    ]);
    await pass(late.shopId, '1 day');
    expect(await clean(late.bought)).toEqual([true]);
  });

  it('erases an older installation’s orders when a later uninstall reaches the limit', async () => {
    const f = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await lifecycle.reinstall(f.shop, 2);
    await lifecycle.privateUninstall(f.shop, 2);
    expect(await clean(f.bought)).toEqual([false]);
    await pass(f.shopId, '72 hours');
    expect(await clean(f.bought)).toEqual([true]);
    expect(await stored(f.purchaseId)).toEqual({ designs: 0, attachments: 0 });
  });

  it('erases on shop/redact without a reinstall', async () => {
    const f = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await lifecycle.redact(f.shop);
    // What the order page needs to say why it is gone (purchase-flow.test.mts), also after a quick reinstall.
    await lifecycle.reinstall(f.shop, 2);
    const binding = (await orders.get(f.scope('2'), f.purchaseId))?.bindings[0];
    expect(binding).toMatchObject({ designPayload: null, erasedForCustomer: false });
    expect(+new Date(binding!.erasedAt!)).toBeGreaterThanOrEqual(+new Date(binding!.installationEndedAt!));
    expect(await stored(f.purchaseId)).toEqual({ designs: 0, attachments: 0 });
    expect(await clean(f.bought)).toEqual([true]);
  });

  it('erases an earlier installation on a late shop/redact after a reinstall, with the files the merchant added since', async () => {
    const f = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await lifecycle.reinstall(f.shop, 2);
    const [replacement, own] = [await upload(f.shopId, '2', 'merchant'), await upload(f.shopId, '2', 'merchant')];
    const replaced = await orders.appendArtwork(f.scope('2'), {
      purchaseId: f.purchaseId,
      expectedVersion: 0,
      groupIndex: 0,
      placementId: 'front',
      assetId: replacement,
      ownerHash: owner,
    });
    expect(replaced.artworkState).toBe('READY');
    expect(await clean(f.bought, replacement, own)).toEqual([false, false, false]);

    await lifecycle.redact(f.shop);
    // Unreadable from the request on, also while its decision is still pending.
    expect(await f.read('2')).toEqual({ design: false, file: null, state: 'ERASED' });
    await createUninstallPrivacyRepository(db).recoverPending(1000);
    expect(
      (
        await pool.query('SELECT installation_generation::text AS g FROM shop_privacy_fences WHERE shop_id=$1', [
          f.shopId,
        ])
      ).rows,
    ).toEqual([{ g: '1' }]);
    expect(await stored(f.purchaseId)).toEqual({ designs: 0, attachments: 0 });
    expect(await clean(f.bought, replacement, own)).toEqual([true, true, false]);
    expect(await f.read('2')).toEqual({ design: false, file: null, state: 'ERASED' });
  });

  it('erases an earlier installation after shop/redact even when no decision can be made for it', async () => {
    const f = await shopWithOrder();
    // No private uninstall callback: the request stays blocked for an operator, the order data does not wait for that.
    await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${f.shopId}`.execute(
      db,
    );
    await lifecycle.reinstall(f.shop, 2);
    await lifecycle.redact(f.shop);
    await createUninstallPrivacyRepository(db).recoverPending(1000);
    expect((await pool.query('SELECT 1 FROM shop_privacy_fences WHERE shop_id=$1', [f.shopId])).rowCount).toBe(0);
    expect(await f.read('2')).toEqual({ design: false, file: null, state: 'ERASED' });
    expect(await clean(f.bought)).toEqual([true]);
    expect(await stored(f.purchaseId)).toEqual({ designs: 0, attachments: 0 });
  });

  it('erases an earlier installation’s order on customers/redact', async () => {
    const f = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await lifecycle.reinstall(f.shop, 2);
    const replacement = await upload(f.shopId, '2', 'merchant');
    await orders.appendArtwork(f.scope('2'), {
      purchaseId: f.purchaseId,
      expectedVersion: 0,
      groupIndex: 0,
      placementId: 'front',
      assetId: replacement,
      ownerHash: owner,
    });
    const receipt = await createShopifyWebhookRepository(db).receive({
      shopDomain: f.shop.shopDomain,
      topic: 'customers/redact',
      apiVersion: '2026-10',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        `{"shop_id":${f.shop.shopifyShopId},"shop_domain":"${f.shop.shopDomain}","customer":{"id":1},"orders_to_redact":[${f.number}]}`,
      ),
    });
    await createCustomerPrivacyRepository(db).processInbox(receipt.id);
    expect(await f.read('2')).toEqual({ design: false, file: null, state: 'ERASED' });
    // The merchant is not told that the uninstall deleted it.
    expect((await orders.get(f.scope('2'), f.purchaseId))?.bindings[0]?.erasedForCustomer).toBe(true);
    expect(await stored(f.purchaseId)).toEqual({ designs: 0, attachments: 0 });
    expect(await clean(f.bought, replacement)).toEqual([true, true]);
  });

  it('includes an earlier installation’s design in a customer data export', async () => {
    const f = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await lifecycle.reinstall(f.shop, 2);
    const receipt = await createShopifyWebhookRepository(db).receive({
      shopDomain: f.shop.shopDomain,
      topic: 'customers/data_request',
      apiVersion: '2026-10',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        `{"shop_id":${f.shop.shopifyShopId},"shop_domain":"${f.shop.shopDomain}","customer":{"id":1},"data_request":{"id":42},"orders_requested":[${f.number}]}`,
      ),
    });
    const privacy = createCustomerPrivacyRepository(db);
    await privacy.processInbox(receipt.id);
    expect(await privacy.exportOrder(f.scope('2'), receipt.id, f.purchaseId, f.authorization.setId)).toMatchObject({
      designs: [{ hasRetainedPayload: true, payload: { version: 'm8-purchase-design-v1' } }],
    });
  });

  it('keeps the upload of an order that was not recorded yet, which stays without a design after a reinstall', async () => {
    const f = await shopWithOffer();
    await lifecycle.privateUninstall(f.shop, 1);
    expect(await clean(f.bought)).toEqual([false]);
    await lifecycle.reinstall(f.shop, 2);
    expect(await clean(f.bought)).toEqual([false]);
    // The later installation cannot vouch for the checkout of the earlier one's offer, so the application records the
    // order without it (spec §5.5; purchase-flow.test.mts has the whole path). It stays "Needs review".
    const purchaseId = await record(f, '2', { bindings: [], exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED' });
    expect(await orders.get(f.scope('2'), purchaseId)).toMatchObject({
      bindings: [],
      observations: [{ exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED' }],
    });
    // The offer keeps the file until its own expiry, no longer.
    expect(await clean(f.bought)).toEqual([false]);
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
      await sql`UPDATE purchase_offer_payloads SET collected_at=collected_at-interval '8 days',expires_at=clock_timestamp()-interval '1 second' WHERE shop_id=${f.shopId}`.execute(
        tx,
      );
    });
    expect(await clean(f.bought)).toEqual([true]);
  });

  it('counts from when Shopify reported the uninstall, also when it was processed much later', async () => {
    // Generation 2's uninstall arrived 61 hours ago and shop/redact 48 hours later; both were processed only now.
    const f = await shopWithOffer();
    await lifecycle.privateUninstall(f.shop, 1);
    await lifecycle.reinstall(f.shop, 2);
    const late = await acceptedDesign(f.shopId, '2');
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600000).toISOString();
    await sql`UPDATE installation_generations SET activated_at=${hoursAgo(90)}::timestamptz,deactivated_at=${hoursAgo(80)}::timestamptz WHERE shop_id=${f.shopId} AND generation=1`.execute(
      db,
    );
    await sql`UPDATE installation_generations SET activated_at=${hoursAgo(79)}::timestamptz WHERE shop_id=${f.shopId} AND generation=2`.execute(
      db,
    );
    const uninstall = await lifecycle.privateUninstall(f.shop, 2);
    await lifecycle.collect(uninstall, hoursAgo(61));
    await lifecycle.reinstall(f.shop, 3);
    expect(await readable(f.shopId)).toEqual(['1', '2', '3']);
    const request = await lifecycle.redact(f.shop);
    await lifecycle.collect(request, hoursAgo(13));
    expect(await readable(f.shopId)).toEqual(['3']);
    expect(await clean(late)).toEqual([true]);

    // Without a request the 72 hours count from the same moment.
    const g = await shopWithOrder();
    await lifecycle.collect(await lifecycle.privateUninstall(g.shop, 1), hoursAgo(73));
    await lifecycle.reinstall(g.shop, 2);
    expect(await g.read('2')).toEqual({ design: false, file: null, state: 'ERASED' });
  });

  it('counts a request from just before an uninstall only when that uninstall was already reported', async () => {
    const requested = async (order: 'request first' | 'uninstall first') => {
      const f = await shopWithOffer();
      await lifecycle.receive(f.shop, 'app/uninstalled');
      await lifecycle.privateUninstall(f.shop, 1);
      await lifecycle.reinstall(f.shop, 2);
      const design = await acceptedDesign(f.shopId, '2');
      if (order === 'uninstall first') await lifecycle.receive(f.shop, 'app/uninstalled');
      await lifecycle.redact(f.shop);
      if (order === 'request first') await lifecycle.receive(f.shop, 'app/uninstalled');
      await lifecycle.privateUninstall(f.shop, 2);
      await lifecycle.reinstall(f.shop, 3);
      const [erased] = await clean(design);
      return { erased, readable: await readable(f.shopId) };
    };
    // The late request is about the first installation; the paid designs of the second stay.
    expect(await requested('request first')).toEqual({ erased: false, readable: ['2', '3'] });
    expect(await requested('uninstall first')).toEqual({ erased: true, readable: ['3'] });
  });

  it('erases designs while another transaction holds the shop, and releases the replaced file later', async () => {
    const f = await shopWithOrder();
    await lifecycle.privateUninstall(f.shop, 1);
    await lifecycle.reinstall(f.shop, 2);
    const replacement = await upload(f.shopId, '2', 'merchant');
    const own = await upload(f.shopId, '2', 'merchant');
    await orders.appendArtwork(f.scope('2'), {
      purchaseId: f.purchaseId,
      expectedVersion: 0,
      groupIndex: 0,
      placementId: 'front',
      assetId: replacement,
      ownerHash: owner,
    });
    await clean();
    await lifecycle.redact(f.shop);
    const holding = await pool.connect();
    try {
      await holding.query('BEGIN');
      await holding.query('SELECT 1 FROM shops WHERE shop_id=$1 FOR UPDATE', [f.shopId]);
      await holding.query('SELECT 1 FROM artwork_assets WHERE asset_id=$1 FOR UPDATE', [replacement]);
      await orders.cleanupDue(1000);
      expect(await stored(f.purchaseId)).toEqual({ designs: 0, attachments: 0 });
      await releaseEndedFiles(orders);
      expect(await states(replacement)).toEqual(['USABLE']);
    } finally {
      await holding.query('ROLLBACK');
      holding.release();
    }
    await releaseEndedFiles(orders);
    // A file the merchant uploaded but did not attach yet is not touched.
    expect(await states(f.bought, replacement, own)).toEqual(['DELETING', 'DELETING', 'USABLE']);
  });

  it('releases the files of an erased shop, also when its rows are gone before the files were looked at', async () => {
    const f = await shopWithOrder();
    const photo = randomUUID();
    await db.transaction().execute(async (tx) => {
      // A frozen photo of the order's revision, without the capture that made it.
      await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
      await sql`INSERT INTO merchant_preview_assets(asset_id,shop_id,installation_generation,product_id,image_revision_id,original_key,preview_key,manifest,collected_at,abandon_at,state)
        SELECT ${photo}::uuid,${f.shopId},1,'42','product_42','originals/'||path,'previews/'||path||'.png',${JSON.stringify(
          {
            version: 'm6-inspection-v1',
            mimeType: 'image/png',
            sha256: '1'.repeat(64),
            previewSha256: '2'.repeat(64),
            byteLength: 10,
            previewByteLength: 10,
            width: 1,
            height: 1,
          },
        )}::jsonb,at,at+interval '168 hours','USABLE'
        FROM (SELECT ${`merchant-previews/${f.shopId}/1/${photo}`}::text AS path,clock_timestamp() AS at) made`.execute(
        tx,
      );
      await sql`INSERT INTO config_revision_preview_assets SELECT shop_id,config_id,revision_id,1,'42','product_42',${photo}::uuid
        FROM config_revisions WHERE shop_id=${f.shopId} AND revision_id=${f.revisionId}`.execute(tx);
    });
    const state = async () =>
      (await pool.query('SELECT state FROM merchant_preview_assets WHERE asset_id=$1', [photo])).rows[0]?.state;
    await lifecycle.privateUninstall(f.shop, 1);
    await clean();
    expect(await state()).toBe('USABLE');
    await lifecycle.redact(f.shop);
    // The file step fails for a while, and the erasure of the shop goes on without it.
    expect(await lifecycle.drain(f.shopId, [1])).toEqual(['storage_pending']);
    expect((await pool.query('SELECT 1 FROM purchase_design_payloads WHERE shop_id=$1', [f.shopId])).rowCount).toBe(0);
    await releaseEndedFiles(orders);
    expect(await state()).toBe('RETIRED');
  });

  it('looks at a limited number of files per call, at each file once, and again after an erasure', async () => {
    await clean();
    const f = await shopWithOrder();
    const unbought = await Promise.all(Array.from({ length: 5 }, () => upload(f.shopId, '1', 'guest')));
    await lifecycle.privateUninstall(f.shop, 1);
    const walk = async () =>
      (
        await pool.query(
          'SELECT files_checked_at::text AS at,files_checked_through AS through FROM installation_generations WHERE shop_id=$1',
          [f.shopId],
        )
      ).rows[0];
    const marked = async () => (await states(...unbought)).filter((state) => state === 'DELETING').length;
    expect(await orders.releaseEndedFiles(2)).toBe(true);
    expect(await marked()).toBeLessThanOrEqual(2);
    expect((await walk()).through).not.toBeNull();
    expect(await orders.releaseEndedFiles(2)).toBe(true);
    expect(await orders.releaseEndedFiles(2)).toBe(true);
    await releaseEndedFiles(orders);
    expect(await marked()).toBe(5);
    expect(await states(f.bought)).toEqual(['USABLE']);
    const done = await walk();
    expect(done.through).toBeNull();
    // Nothing was erased since: the shop is left alone.
    expect(await orders.releaseEndedFiles()).toBe(false);
    expect(await walk()).toEqual(done);
    await pool.query(
      'UPDATE purchase_design_payloads SET payload=NULL,erased_at=clock_timestamp() WHERE purchase_id=$1',
      [f.purchaseId],
    );
    await pool.query('UPDATE purchase_offer_payloads SET payload=NULL,erased_at=clock_timestamp() WHERE shop_id=$1', [
      f.shopId,
    ]);
    await releaseEndedFiles(orders);
    expect(await states(f.bought)).toEqual(['DELETING']);
  });

  it('never releases a file that is being attached while the shop is uninstalled', async () => {
    const f = await shopWithOrder();
    const replacement = await upload(f.shopId, '1', 'merchant');
    const attaching = await pool.connect();
    try {
      await attaching.query('BEGIN');
      await attaching.query('SELECT 1 FROM shops WHERE shop_id=$1 FOR UPDATE', [f.shopId]);
      await attaching.query(
        "INSERT INTO purchase_artwork_events(event_id,shop_id,installation_generation,purchase_id,version,kind,group_index,placement_id,asset_id,expires_at) VALUES($1,$2,1,$3,1,'ATTACH',0,'front',$4,clock_timestamp()+interval '1 day')",
        [randomUUID(), f.shopId, f.purchaseId, replacement],
      );
      await attaching.query(
        'UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1 AND generation=1',
        [f.shopId],
      );
      // The shop is in use: nothing is decided about its files yet.
      await releaseEndedFiles(orders);
      await attaching.query('COMMIT');
    } finally {
      attaching.release();
    }
    await releaseEndedFiles(orders);
    expect(await states(replacement, f.bought)).toEqual(['USABLE', 'USABLE']);
  });

  it('lets no runtime role read or delete more than the shared rules', async () => {
    const client = await pool.connect();
    const role = `ended_probe_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const refused = async (statement: string) => {
      await client.query('SAVEPOINT probe');
      await expect(client.query(statement)).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK TO SAVEPOINT probe');
    };
    try {
      await client.query('BEGIN');
      await client.query(`CREATE ROLE ${role} NOLOGIN; GRANT USAGE ON SCHEMA public TO ${role};
        GRANT SELECT ON order_data_readable TO ${role}; SET LOCAL ROLE ${role}`);
      // The view needs no access to the tables behind it.
      await client.query('SELECT count(*) FROM order_data_readable');
      for (const statement of [
        'SELECT 1 FROM order_data_ended',
        'SELECT 1 FROM installation_uninstalls',
        'SELECT 1 FROM customer_privacy_receipts',
        "SELECT order_data_uses('shop','file')",
        'SELECT release_ended_installation_files(1)',
      ])
        await refused(statement);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
