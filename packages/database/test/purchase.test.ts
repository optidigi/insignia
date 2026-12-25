import assert from 'node:assert/strict';
import { createHash, randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { type PurchaseObservation, type PurchasePorts, reconcilePurchase } from '@insignia/application';
import { decodeEnvelope, decodeMember, encodeHeader, wholeQuoteSignBytes } from '@insignia/cart-authorization';
import { canonicalDesignIdentity } from '@insignia/domain';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client/database.js';
import { sha256CanonicalJson } from '../src/hash/canonical.js';
import { createDurableCore } from '../src/index.js';
import { PgAcceptedQuoteRepository } from '../src/repositories/accepted-quote.js';
import { createArtworkRepository } from '../src/repositories/artwork.js';
import {
  createPurchaseRepository,
  PURCHASE_RECEIPT_ATTEMPTS,
  webhookIdParsingSupported,
} from '../src/repositories/purchase.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { createTestShop, openTestDatabase } from './support/postgres.js';
import { purchaseFixture, unverifiedCustomizedLine } from './support/purchase-fixture.js';
import { purchaseOffer, purchaseQuote } from './support/purchase-setup.js';

function requirePurchase(value: Awaited<ReturnType<ReturnType<typeof createPurchaseRepository>['reconcile']>>) {
  assert('purchaseId' in value, 'Expected materialized purchase');
  return value;
}

describe.runIf(Boolean(process.env.DATABASE_URL))('durable reconciled purchases', () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  beforeAll(async () => {
    db = await openTestDatabase();
  });
  afterAll(async () => {
    await db?.destroy();
  });
  /** A lock from the time that merchants could lock artwork. */
  async function lockedBefore(shopId: string, purchaseId: string, version: number) {
    await sql`INSERT INTO purchase_artwork_events(event_id,shop_id,installation_generation,purchase_id,version,kind)
      VALUES(gen_random_uuid(),${shopId},1,${purchaseId}::uuid,${version},'LOCK')`.execute(db);
  }
  function represented(input: PurchaseObservation) {
    input.order.lines = input.bindings.flatMap((binding) =>
      binding.lines.map((line) => ({
        lineId: line.orderLineId,
        productId: line.productId,
        variantId: line.variantId,
        quantity: line.quantity,
        currentQuantity: line.quantity,
        originalUnitPriceMinor: line.unitPriceMinor,
        sellingPlanId: null,
        attributes: [{ key: '_insignia_quote_v2', value: 'application-verified-at-this-repository-seam' }],
      })),
    );
    return input;
  }
  async function installedSince(shopId: string, activatedAt: string, generation = '1') {
    await sql`UPDATE installation_generations SET activated_at=${activatedAt}::timestamptz WHERE shop_id=${shopId} AND generation=${generation}::bigint`.execute(
      db,
    );
  }
  async function observation(): Promise<PurchaseObservation> {
    const { shopId, generation } = await createTestShop(db);
    // The installation was active when the order was created; an order from before it is never recorded.
    await installedSince(shopId, '2026-09-01T00:00:00Z');
    return {
      order: {
        shopId,
        installationGeneration: generation,
        orderId: `gid://shopify/Order/${BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`)}`,
        createdAt: '2026-10-13T10:00:00.000Z',
        updatedAt: '2026-10-13T10:00:00.000Z',
        observedAt: '2026-10-13T10:01:00.000Z',
        currency: 'EUR',
        country: 'DE',
        marketId: '42',
        totalPriceMinor: '9100',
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
    };
  }
  it('records incomplete orders distinctly, deduplicates observations and refuses stale tenant writes', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db);
    const first = requirePurchase(await repo.reconcile(input)),
      again = requirePurchase(await repo.reconcile(input));
    expect(again.purchaseId).toBe(first.purchaseId);
    expect((await repo.get(input.order, first.purchaseId))?.observations).toHaveLength(1);
    const second = requirePurchase(
      await repo.reconcile({
        ...input,
        order: { ...input.order, orderId: `gid://shopify/Order/999${input.order.orderId.split('/').at(-1)}` },
      }),
    );
    expect(second.purchaseId).not.toBe(first.purchaseId);
    const page = await repo.list({ ...input.order, kind: 'merchant' }, { limit: 1 });
    expect(page[0]?.purchaseId).toBe(second.purchaseId);
    const next = await repo.list({ ...input.order, kind: 'merchant' }, { limit: 1, before: second.purchaseId });
    expect(next[0]?.purchaseId).toBe(first.purchaseId);
    const other = await createTestShop(db);
    expect(await repo.get({ ...input.order, shopId: other.shopId }, first.purchaseId)).toBeNull();
    const merchant = { ...input.order, kind: 'merchant' as const };
    expect((await repo.getByOrder(merchant, input.order.orderId))?.purchaseId).toBe(first.purchaseId);
    expect(await repo.getByOrder({ ...merchant, shopId: other.shopId }, input.order.orderId)).toBeNull();
    await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${input.order.shopId}`.execute(
      db,
    );
    await expect(repo.reconcile(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('keeps first-paid and full Shopify refunds immutable across reordered duplicate observations', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db);
    const fixture = await purchaseFixture(db);
    input.order.shopId = fixture.shopId;
    input.order.installationGeneration = fixture.generation;
    input.exception = null;
    input.bindings = [
      {
        quoteId: fixture.quote.quoteId,
        authorizationSetId: fixture.authorization.setId,
        quote: fixture.quote,
        lines: [
          {
            orderLineId: 'gid://shopify/LineItem/55',
            lineIndex: 0,
            productId: fixture.productId,
            variantId: '1',
            quantity: 1,
            unitPriceMinor: '1001',
          },
          {
            orderLineId: 'gid://shopify/LineItem/56',
            lineIndex: 1,
            productId: fixture.productId,
            variantId: '2',
            quantity: 1,
            unitPriceMinor: '1000',
          },
        ],
        designPayload: {
          version: 'm8-purchase-design-v1',
          collectedAt: '2026-10-13T09:00:00.000Z',
          request: { groups: [] },
          revisions: [],
        },
        payloadCollectedAt: '2026-10-13T09:00:00.000Z',
        payloadExpiresAt: '2026-10-20T09:00:00.000Z',
      },
    ];
    input.firstPaidAt = '2026-10-13T10:00:00.000Z';
    input.order.refunds = [
      {
        refundId: 'gid://shopify/Refund/33',
        occurredAt: '2026-10-13T10:02:00.000Z',
        currency: 'EUR',
        amountMinor: '500',
        lines: [{ lineId: 'gid://shopify/LineItem/55', quantity: 1, amountMinor: '500' }],
      },
    ];
    const result = requirePurchase(await repo.reconcile(represented(input)));
    requirePurchase(
      await repo.reconcile({
        ...input,
        firstPaidAt: null,
        order: { ...input.order, updatedAt: '2026-10-13T09:59:00.000Z', financialStatus: 'PENDING', refunds: [] },
      }),
    );
    const view = await repo.get(input.order, result.purchaseId);
    expect(view?.firstPaidAt).toBe('2026-10-13T10:00:00.000Z');
    expect(view?.refunds).toEqual(input.order.refunds);
    expect(view?.originalTotalMinor).toBe('9100');
    await expect(
      repo.reconcile({
        ...input,
        order: { ...input.order, refunds: [{ ...input.order.refunds[0]!, amountMinor: '501' }] },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  async function bound() {
    const input = await observation(),
      fixture = await purchaseFixture(db);
    input.order.shopId = fixture.shopId;
    input.order.installationGeneration = fixture.generation;
    input.exception = null;
    const now = new Date(),
      expires = new Date(+now + 604800000);
    input.bindings = [
      {
        quoteId: fixture.quote.quoteId,
        authorizationSetId: fixture.authorization.setId,
        quote: fixture.quote,
        lines: [
          {
            orderLineId: 'gid://shopify/LineItem/55',
            lineIndex: 0,
            productId: fixture.productId,
            variantId: '1',
            quantity: 1,
            unitPriceMinor: '1001',
          },
          {
            orderLineId: 'gid://shopify/LineItem/56',
            lineIndex: 1,
            productId: fixture.productId,
            variantId: '2',
            quantity: 1,
            unitPriceMinor: '1000',
          },
        ],
        designPayload: {
          version: 'm8-purchase-design-v1',
          collectedAt: now.toISOString(),
          request: {
            groups: [
              {
                group: {
                  design: {
                    placements: [{ placementId: 'front', artwork: { kind: 'deferred', intentId: 'pending' } }],
                  },
                },
              },
            ],
          },
          revisions: [],
        },
        payloadCollectedAt: now.toISOString(),
        payloadExpiresAt: expires.toISOString(),
      },
    ];
    represented(input);
    return { input, fixture, now, expires };
  }
  async function asset(shopId: string, ownerKind: 'guest' | 'merchant', now: Date) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      store = createArtworkRepository(pool),
      assetId = randomUUID(),
      claimId = randomUUID();
    try {
      await store.create({
        assetId,
        shopId,
        installationGeneration: '1',
        ownerHash: 'b'.repeat(64),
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
      await store.complete({ shopId, installationGeneration: '1', kind: 'merchant' }, assetId, now);
      await store.claim(assetId, claimId, now, new Date(+now + 60000));
      await store.prepare(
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
      await store.settle(assetId, claimId, now);
      return assetId;
    } finally {
      await pool.end();
    }
  }
  it('permits merchant-only append replacements, serializes CAS and refuses a new logo on a locked order', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    const purchase = requirePurchase(await repo.reconcile(input)),
      guest = await asset(fixture.shopId, 'guest', now),
      first = await asset(fixture.shopId, 'merchant', now),
      second = await asset(fixture.shopId, 'merchant', now);
    expect(purchase.artworkState).toBe('PENDING_ARTWORK');
    await expect(
      repo.appendArtwork(scope, {
        purchaseId: purchase.purchaseId,
        expectedVersion: 0,
        groupIndex: 0,
        placementId: 'front',
        assetId: guest,
        ownerHash: 'b'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await repo.getAuthorizedArtwork(scope, { purchaseId: purchase.purchaseId, assetId: guest })).toBeNull();
    const changes = await Promise.allSettled(
      [first, second].map((assetId) =>
        repo.appendArtwork(scope, {
          purchaseId: purchase.purchaseId,
          expectedVersion: 0,
          groupIndex: 0,
          placementId: 'front',
          assetId,
          ownerHash: 'b'.repeat(64),
        }),
      ),
    );
    expect(changes.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
    const ready = await repo.get(scope, purchase.purchaseId);
    expect(ready?.artworkState).toBe('READY');
    expect(ready?.artworkVersion).toBe(1);
    const replacement = await repo.appendArtwork(scope, {
      purchaseId: purchase.purchaseId,
      expectedVersion: 1,
      groupIndex: 0,
      placementId: 'front',
      assetId: second,
      ownerHash: 'b'.repeat(64),
    });
    expect(replacement.artworkEvents).toHaveLength(2);
    expect(replacement.bindings[0]?.designPayload).toEqual(purchase.bindings[0]?.designPayload);
    expect(
      (await repo.getAuthorizedArtwork(scope, { purchaseId: purchase.purchaseId, assetId: second }))?.assetId,
    ).toBe(second);
    await lockedBefore(fixture.shopId, purchase.purchaseId, 3);
    const locked = await repo.get(scope, purchase.purchaseId);
    expect(locked?.artworkState).toBe('ARTWORK_LOCKED');
    expect(locked?.artworkEvents.map((event) => event.kind)).toEqual(['ATTACH', 'ATTACH', 'LOCK']);
    await expect(
      repo.appendArtwork(scope, {
        purchaseId: purchase.purchaseId,
        expectedVersion: 3,
        groupIndex: 0,
        placementId: 'front',
        assetId: first,
        ownerHash: 'b'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'LOCKED' });
    await expect(
      sql`UPDATE purchase_bindings SET economics='{}' WHERE purchase_id=${purchase.purchaseId}::uuid`.execute(db),
    ).rejects.toThrow(/immutable/);
    // Uninstalled longer than order data is kept without a reinstall.
    await sql`UPDATE installation_generations SET activated_at=activated_at-interval '72 hours',deactivated_at=clock_timestamp()-interval '72 hours' WHERE shop_id=${fixture.shopId}`.execute(
      db,
    );
    await repo.cleanupDue(1000);
    const payload = (
      await sql<{
        payload: unknown;
        erased_at: Date | null;
      }>`SELECT payload,erased_at FROM purchase_design_payloads WHERE purchase_id=${purchase.purchaseId}::uuid`.execute(
        db,
      )
    ).rows[0];
    expect(payload?.payload).toBeNull();
    expect(payload?.erased_at).not.toBeNull();
    expect(
      (
        await sql<{
          kind: string;
          asset_id: string | null;
        }>`SELECT kind,asset_id::text FROM purchase_artwork_events WHERE purchase_id=${purchase.purchaseId}::uuid ORDER BY version`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      { kind: 'ATTACH', asset_id: null },
      { kind: 'ATTACH', asset_id: null },
      { kind: 'LOCK', asset_id: null },
    ]);
  });
  it('honors original collection deadlines and records edited-order exceptions without replacing purchase economics', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db);
    const p = requirePurchase(await repo.reconcile(input));
    const changed = requirePurchase(
      await repo.reconcile({
        ...input,
        order: { ...input.order, totalPriceMinor: '9200', updatedAt: '2026-10-13T10:02:00.000Z' },
        bindings: [{ ...input.bindings[0]!, lines: [{ ...input.bindings[0]!.lines[0]!, quantity: 9 }] }],
      }),
    );
    expect(changed.originalTotalMinor).toBe('9100');
    expect(changed.bindings).toEqual(p.bindings);
    expect(changed.observations[0]?.exception).toBe('UNSUPPORTED_ORDER_EDIT');
    const oldAsset = await asset(fixture.shopId, 'merchant', new Date(+now - 8 * 86400000));
    await expect(
      repo.appendArtwork(
        { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' },
        {
          purchaseId: p.purchaseId,
          expectedVersion: 0,
          groupIndex: 0,
          placementId: 'front',
          assetId: oldAsset,
          ownerHash: 'b'.repeat(64),
        },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(repo.cleanupDue(1001)).rejects.toThrow(/invalid purchase cleanup budget/);
  });

  it('records each part of a split signed line as its own purchase line, idempotently, and refuses a part of another economic line', async () => {
    // A "Buy X get Y" discount split signed line 0 into order lines 55 (quantity 1) and 57 (quantity 2).
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db);
    const binding = input.bindings[0]!;
    const part = { ...binding.lines[0]!, orderLineId: 'gid://shopify/LineItem/57', quantity: 2 };
    input.bindings = [{ ...binding, lines: [binding.lines[0]!, part, binding.lines[1]!] }];
    represented(input);
    const p = requirePurchase(await repo.reconcile(input));
    expect(p.bindings[0]?.lines.map((line) => [line.lineIndex, line.orderLineId, line.quantity])).toEqual([
      [0, 'gid://shopify/LineItem/55', 1],
      [0, 'gid://shopify/LineItem/57', 2],
      [1, 'gid://shopify/LineItem/56', 1],
    ]);
    const again = requirePurchase(
      await repo.reconcile({ ...input, order: { ...input.order, updatedAt: '2026-10-13T10:00:30.000Z' } }),
    );
    expect(again.bindings).toEqual(p.bindings);
    expect(again.observations.map((observation) => observation.exception)).toEqual([null, null]);
    for (const [column, value] of [
      ['variant_id', '2'],
      ['unit_price_minor', '1000'],
      ['product_id', 'gid://shopify/Product/999'],
    ] as const) {
      const row = { product_id: fixture.productId, variant_id: '1', unit_price_minor: '1001', [column]: value };
      await expect(
        sql`INSERT INTO purchase_lines VALUES(${fixture.shopId},${fixture.generation}::bigint,${p.purchaseId}::uuid,${binding.authorizationSetId}::uuid,'gid://shopify/LineItem/58',0,${row.product_id},${row.variant_id},1,${row.unit_price_minor}::numeric)`.execute(
          db,
        ),
        column,
      ).rejects.toMatchObject({ code: '23514' });
    }
    const migration = await readFile(
      new URL('../migrations/20261221000100_split_purchase_lines.sql', import.meta.url),
      'utf8',
    );
    await expect(sql.raw(migration.split('-- migrate:down')[1]!).execute(db)).rejects.toThrow(
      'split purchase lines exist',
    );
  });

  it('rolls migration 91 down to the unique signed index when no purchase line is split', async () => {
    const { input } = await bound(),
      repo = createPurchaseRepository(db);
    const p = requirePurchase(await repo.reconcile(input));
    const binding = input.bindings[0]!;
    const migration = await readFile(
      new URL('../migrations/20261221000100_split_purchase_lines.sql', import.meta.url),
      'utf8',
    );
    const rolledBack = new Error('rolled back');
    await expect(
      db.transaction().execute(async (trx) => {
        // Earlier tests in this database recorded split purchases; this transaction removes them and is rolled back.
        await sql`ALTER TABLE purchase_lines DISABLE TRIGGER purchase_lines_immutable`.execute(trx);
        await sql`DELETE FROM purchase_lines l USING purchase_lines o WHERE o.purchase_id=l.purchase_id AND o.set_id=l.set_id AND o.line_index=l.line_index AND o.line_id<l.line_id`.execute(
          trx,
        );
        await sql`ALTER TABLE purchase_lines ENABLE TRIGGER purchase_lines_immutable`.execute(trx);
        await sql.raw(migration.split('-- migrate:down')[1]!).execute(trx);
        const constraint = await sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM pg_constraint WHERE conname='purchase_lines_purchase_id_set_id_line_index_key' AND contype='u'`.execute(
          trx,
        );
        expect(constraint.rows[0]?.n).toBe(1);
        await sql`SAVEPOINT duplicate`.execute(trx);
        await expect(
          sql`INSERT INTO purchase_lines SELECT shop_id,installation_generation,purchase_id,set_id,'gid://shopify/LineItem/58',line_index,product_id,variant_id,1,unit_price_minor FROM purchase_lines WHERE purchase_id=${p.purchaseId}::uuid AND set_id=${binding.authorizationSetId}::uuid AND line_index=0`.execute(
            trx,
          ),
        ).rejects.toMatchObject({ code: '23505' });
        throw rolledBack;
      }),
    ).rejects.toBe(rolledBack);
    // The rollback left migration 91 in place.
    const after = await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM pg_constraint WHERE conname='purchase_lines_purchase_id_set_id_line_index_key'`.execute(
      db,
    );
    expect(after.rows[0]?.n).toBe(0);
  });

  it('keeps one signed index of two authorization sets in one purchase apart', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db);
    const quote = purchaseQuote(fixture);
    const offer = purchaseOffer(fixture, quote);
    // A second accept command, not a retry of the fixture's.
    await new PgAcceptedQuoteRepository(db).accept({ ...offer.input, idempotencyKey: 'second-command' }, async () => ({
      quote,
      authorization: offer.authorization,
    }));
    const first = input.bindings[0]!;
    // Index 0 of the second set is another economic line than index 0 of the first: the guard is per set.
    input.bindings = [
      first,
      {
        ...first,
        quoteId: quote.quoteId,
        authorizationSetId: offer.authorization.setId,
        quote,
        lines: [{ ...first.lines[1]!, orderLineId: 'gid://shopify/LineItem/60', lineIndex: 0 }],
      },
    ];
    represented(input);
    const p = requirePurchase(await repo.reconcile(input));
    expect(
      p.bindings.flatMap((binding) =>
        binding.lines.map((line) => [binding.authorizationSetId, line.lineIndex, line.variantId]),
      ),
    ).toEqual(
      expect.arrayContaining([
        [first.authorizationSetId, 0, '1'],
        [offer.authorization.setId, 0, '2'],
      ]),
    );
    // Within the second set, a further row on index 0 must still be its economic line.
    await expect(
      sql`INSERT INTO purchase_lines VALUES(${fixture.shopId},${fixture.generation}::bigint,${p.purchaseId}::uuid,${offer.authorization.setId}::uuid,'gid://shopify/LineItem/61',0,${fixture.productId},'1',1,1001::numeric)`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('retains economic authorization after design erasure and preserves paid qualification without reopening artwork', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db);
    const original = input.bindings[0]!;
    input.bindings = [
      {
        ...original,
        designPayload: null,
        payloadCollectedAt: '2026-10-01T09:00:00.000Z',
        payloadExpiresAt: '2026-10-08T09:00:00.000Z',
      },
    ];
    input.firstPaidAt = '2026-10-13T10:00:00.000Z';
    const record = requirePurchase(await repo.reconcile(input));
    const other = requirePurchase(
      await repo.reconcile({
        ...input,
        order: { ...input.order, orderId: `gid://shopify/Order/8${input.order.orderId.split('/').at(-1)}` },
      }),
    );
    expect(other.purchaseId).not.toBe(record.purchaseId);
    expect(other.bindings[0]?.authorizationSetId).toBe(record.bindings[0]?.authorizationSetId);
    expect(record.artworkState).toBe('ERASED');
    expect(record.firstPaidAt).toBe('2026-10-13T10:00:00.000Z');
    expect(record.bindings[0]?.designPayload).toBeNull();
    await sql`INSERT INTO purchase_offer_payloads(shop_id,installation_generation,quote_id,collected_at,expires_at,payload,erased_at) VALUES(${fixture.shopId},1,${original.quoteId}::uuid,'2026-10-01T09:00:00Z','2026-10-08T09:00:00Z',NULL,clock_timestamp())`.execute(
      db,
    );
    const offer = await repo.getOffer({
      shopId: fixture.shopId,
      installationGeneration: '1',
      quoteId: original.quoteId,
      authorizationSetId: original.authorizationSetId,
    });
    expect(offer?.authorization.setId).toBe(original.authorizationSetId);
    expect(offer?.designPayload).toBeNull();
    expect(offer?.payloadCollectedAt).toBe('2026-10-01T09:00:00.000Z');
    expect(offer?.payloadExpiresAt).toBe('2026-10-08T09:00:00.000Z');
  });
  /** Test clock: the receipt's backoff has elapsed (the database clock cannot be advanced). */
  async function retryDue(inboxId: string) {
    await sql`UPDATE inbox_messages SET next_attempt_at=clock_timestamp() WHERE id=${inboxId}::uuid AND next_attempt_at IS NOT NULL`.execute(
      db,
    );
  }
  const databaseNow = async () =>
    (await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(db)).rows[0]!.now.getTime();
  /** A confirmed signed order receipt for the observed order, ready for its first attempt. */
  async function orderReceipt(
    core: ReturnType<typeof createDurableCore>,
    input: PurchaseObservation,
    topic = 'orders/paid',
    resource = 'Order',
    numericId = false,
    apiVersion = '2026-07',
  ) {
    const domain = `${randomUUID()}.myshopify.com`,
      orderNumber = input.order.orderId.split('/').at(-1)!;
    await sql`UPDATE shops SET shop_domain=${domain} WHERE shop_id=${input.order.shopId}`.execute(db);
    const receipt = await core.webhooks.receive({
      shopDomain: domain,
      topic,
      apiVersion,
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        // Shopify sends a numeric id; its exact text needs the parser's numeric source.
        numericId
          ? `{"id":${orderNumber},"admin_graphql_api_id":"gid://shopify/${resource}/${orderNumber}"}`
          : JSON.stringify({ id: orderNumber, admin_graphql_api_id: `gid://shopify/${resource}/${orderNumber}` }),
      ),
    });
    await core.webhooks.withQueueHandoff(receipt.id, async () => 'enqueued');
    return receipt.id;
  }
  const selected = async (repo: ReturnType<typeof createPurchaseRepository>, inboxId: string) =>
    (await repo.selectPurchaseRecoveryHints(1000)).some((hint) => hint.inboxId === inboxId);
  async function failAttempt(repo: ReturnType<typeof createPurchaseRepository>, inboxId: string) {
    const claim = await repo.claimPurchaseReconciliationHint(inboxId);
    expect(claim).not.toBeNull();
    await repo.failPurchaseReconciliation({
      inboxId,
      claimToken: claim!.claimToken,
      failureClass: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
    });
    return claim!.attempts;
  }
  const receiptRow = async (inboxId: string) =>
    (
      await sql<{
        state: string;
        attempts: number;
        last_error_class: string | null;
      }>`SELECT state,attempts,last_error_class FROM inbox_messages WHERE id=${inboxId}::uuid`.execute(db)
    ).rows[0];
  // Spec §11: exponential backoff from 5 seconds, cap 15 minutes, up to 12 automated attempts.
  // Delay in seconds after failed attempt 1..11; the 12th failure ends automated retries.
  const RETRY_DELAYS = [5, 10, 20, 40, 80, 160, 320, 640, 900, 900, 900];
  it('retries a failing order receipt from 5 s doubling to a 15-minute cap and stops after 12 attempts (#491)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const id = await orderReceipt(core, input);
      const delays: number[] = [];
      for (let attempt = 1; attempt <= 12; attempt++) {
        expect(await selected(repo, id)).toBe(true);
        const failedAt = await databaseNow();
        expect(await failAttempt(repo, id)).toBe(attempt);
        if (attempt === 12) break;
        const hint = await repo.getPurchaseReconciliationHint(id);
        expect(hint).toMatchObject({ status: 'failed', attempts: attempt });
        const delay = Date.parse(hint!.nextAttemptAt!) - failedAt;
        expect(delay).toBeLessThan(RETRY_DELAYS[attempt - 1]! * 1000 + 1000);
        delays.push(Math.floor(delay / 1000));
        // Not due yet: neither the recovery pass nor a queue retry may claim it.
        expect(await selected(repo, id)).toBe(false);
        expect(await repo.claimPurchaseReconciliationHint(id)).toBeNull();
        await retryDue(id);
      }
      expect(delays).toEqual(RETRY_DELAYS);
      // Budget spent: the receipt stays failed, is never reselected and is left to discovery.
      await retryDue(id);
      expect(await selected(repo, id)).toBe(false);
      expect(await repo.claimPurchaseReconciliationHint(id)).toBeNull();
      expect(await repo.getPurchaseReconciliationHint(id)).toBeNull();
      expect(await receiptRow(id)).toEqual({
        state: 'failed',
        attempts: 12,
        last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
      });
    } finally {
      await core.close();
    }
  });
  const handoffState = async (inboxId: string) =>
    (
      await sql<{
        queue_handoff_state: string;
      }>`SELECT queue_handoff_state FROM shopify_webhook_deliveries WHERE inbox_id=${inboxId}::uuid`.execute(db)
    ).rows[0]?.queue_handoff_state;
  it('a failed queue job leaves an order receipt with attempts left to the recovery pass (#903)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const id = await orderReceipt(core, input);
      // A duplicate delivery finds the job failed: before any attempt, and with one attempt left.
      for (const row of [
        { state: 'pending', attempts: 0, last_error_class: null },
        { state: 'failed', attempts: 11, last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE' },
      ]) {
        while ((await receiptRow(id))!.attempts < row.attempts) {
          await failAttempt(repo, id);
          await retryDue(id);
        }
        expect(await core.webhooks.withQueueHandoff(id, async () => 'exhausted')).toBe('already_enqueued');
        expect(await handoffState(id)).toBe('confirmed');
        expect(await receiptRow(id)).toEqual(row);
        expect(await selected(repo, id)).toBe(true);
      }
      // The receipt's last attempt: now the failed job exhausts it, as before.
      expect(await failAttempt(repo, id)).toBe(12);
      expect(await core.webhooks.withQueueHandoff(id, async () => 'exhausted')).toBe('exhausted');
      expect(await handoffState(id)).toBe('exhausted');
      expect(await receiptRow(id)).toEqual({
        state: 'failed',
        attempts: 12,
        last_error_class: 'webhook_queue_exhausted',
      });
      let calls = 0;
      expect(
        await core.webhooks.withQueueHandoff(id, async () => {
          calls++;
          return 'enqueued';
        }),
      ).toBe('exhausted');
      expect(calls).toBe(0);
    } finally {
      await core.close();
    }
  });
  it('order webhooks delivered at 2026-07 and at 2026-10 both become recovery hints, another version does not', async () => {
    const repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const stored = await orderReceipt(core, await observation(), 'orders/paid', 'Order', false, '2026-07');
      const current = await orderReceipt(core, await observation(), 'orders/create', 'Order', false, '2026-10');
      const unsupported = await orderReceipt(core, await observation(), 'orders/paid', 'Order', false, '2027-01');
      expect(await selected(repo, stored)).toBe(true);
      expect(await selected(repo, current)).toBe(true);
      expect(await selected(repo, unsupported)).toBe(false);
      expect(await repo.claimPurchaseReconciliationHint(current)).not.toBeNull();
      expect(await repo.claimPurchaseReconciliationHint(unsupported)).toBeNull();
    } finally {
      await core.close();
    }
  });
  it('a failed queue job still exhausts a processed receipt, and a missing job any receipt (#903)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const processed = await orderReceipt(core, input);
      const claim = await repo.claimPurchaseReconciliationHint(processed);
      requirePurchase(await repo.reconcile({ ...input, inboxId: processed, claimToken: claim!.claimToken }));
      expect(await core.webhooks.withQueueHandoff(processed, async () => 'exhausted')).toBe('exhausted');
      expect(await handoffState(processed)).toBe('exhausted');
      expect(await receiptRow(processed)).toEqual({ state: 'processed', attempts: 1, last_error_class: null });

      const missing = await orderReceipt(core, await observation());
      expect(await core.webhooks.withQueueHandoff(missing, async () => 'missing')).toBe('missing');
      expect(await handoffState(missing)).toBe('exhausted');
      expect(await receiptRow(missing)).toEqual({
        state: 'failed',
        attempts: 0,
        last_error_class: 'webhook_queue_missing',
      });
      expect(await selected(repo, missing)).toBe(false);
    } finally {
      await core.close();
    }
  });
  it('a failed queue job leaves a receipt whose last attempt holds a live lease to that attempt (#910)', async () => {
    const repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      /** A receipt with its 12th and last attempt claimed and in flight. */
      const lastAttempt = async (input: PurchaseObservation) => {
        const id = await orderReceipt(core, input);
        while ((await receiptRow(id))!.attempts < PURCHASE_RECEIPT_ATTEMPTS - 1) {
          await failAttempt(repo, id);
          await retryDue(id);
        }
        const claim = await repo.claimPurchaseReconciliationHint(id);
        expect(claim?.attempts).toBe(PURCHASE_RECEIPT_ATTEMPTS);
        // A duplicate delivery finds the job failed: the attempt in flight keeps the receipt.
        expect(await core.webhooks.withQueueHandoff(id, async () => 'exhausted')).toBe('already_enqueued');
        expect(await handoffState(id)).toBe('confirmed');
        expect(await receiptRow(id)).toEqual({
          state: 'leased',
          attempts: PURCHASE_RECEIPT_ATTEMPTS,
          last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
        });
        return { id, claimToken: claim!.claimToken };
      };
      // The attempt then fails for the last time, as it would have without the duplicate delivery.
      const failing = await lastAttempt(await observation());
      await repo.failPurchaseReconciliation({
        inboxId: failing.id,
        claimToken: failing.claimToken,
        failureClass: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
      });
      expect(await receiptRow(failing.id)).toEqual({
        state: 'failed',
        attempts: PURCHASE_RECEIPT_ATTEMPTS,
        last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
      });
      // Nothing retries it now, so the next duplicate delivery exhausts it.
      expect(await core.webhooks.withQueueHandoff(failing.id, async () => 'exhausted')).toBe('exhausted');
      expect(await receiptRow(failing.id)).toEqual({
        state: 'failed',
        attempts: PURCHASE_RECEIPT_ATTEMPTS,
        last_error_class: 'webhook_queue_exhausted',
      });
      // Or the attempt succeeds.
      const input = await observation();
      const succeeding = await lastAttempt(input);
      requirePurchase(await repo.reconcile({ ...input, inboxId: succeeding.id, claimToken: succeeding.claimToken }));
      expect(await receiptRow(succeeding.id)).toEqual({
        state: 'processed',
        attempts: PURCHASE_RECEIPT_ATTEMPTS,
        last_error_class: null,
      });
      // A last attempt whose lease expired is not in flight: the failed job exhausts the receipt.
      const expired = await lastAttempt(await observation());
      await sql`UPDATE inbox_messages SET lease_until=clock_timestamp()-interval '1 second' WHERE id=${expired.id}::uuid`.execute(
        db,
      );
      expect(await core.webhooks.withQueueHandoff(expired.id, async () => 'exhausted')).toBe('exhausted');
      expect(await handoffState(expired.id)).toBe('exhausted');
      expect(await receiptRow(expired.id)).toEqual({
        state: 'failed',
        attempts: PURCHASE_RECEIPT_ATTEMPTS,
        last_error_class: 'webhook_queue_exhausted',
      });
    } finally {
      await core.close();
    }
  });
  it('a failed queue job exhausts a receipt the recovery pass never claims, with attempts left (#910)', async () => {
    const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const exhausted = async (id: string, before: { state: string; attempts: number }) => {
        expect(await core.webhooks.withQueueHandoff(id, async () => 'exhausted')).toBe('exhausted');
        expect(await handoffState(id)).toBe('exhausted');
        expect(await receiptRow(id)).toEqual({
          ...before,
          state: 'failed',
          last_error_class: 'webhook_queue_exhausted',
        });
      };
      // Its installation was deactivated.
      const uninstalled = await observation();
      const inactive = await orderReceipt(core, uninstalled);
      await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${uninstalled.order.shopId}`.execute(
        db,
      );
      await exhausted(inactive, { state: 'pending', attempts: 0 });
      // The recovery pass found its body unusable and closed it (as #495 leaves it).
      const unusable = await orderReceipt(core, await observation());
      await sql`UPDATE inbox_messages SET state='failed',last_error_class='RECEIPT_BODY_UNUSABLE' WHERE id=${unusable}::uuid`.execute(
        db,
      );
      await exhausted(unusable, { state: 'failed', attempts: 0 });
    } finally {
      await core.close();
    }
  });
  it('a success between failures ends the receipt retries (#491)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const id = await orderReceipt(core, input);
      for (let attempt = 1; attempt <= 3; attempt++) {
        await failAttempt(repo, id);
        await retryDue(id);
      }
      const claim = await repo.claimPurchaseReconciliationHint(id);
      expect(claim?.attempts).toBe(4);
      requirePurchase(await repo.reconcile({ ...input, inboxId: id, claimToken: claim!.claimToken }));
      expect(await receiptRow(id)).toEqual({ state: 'processed', attempts: 4, last_error_class: null });
      await retryDue(id);
      expect(await selected(repo, id)).toBe(false);
      expect(await repo.claimPurchaseReconciliationHint(id)).toBeNull();
    } finally {
      await core.close();
    }
  });
  it('a receipt retried after discovery recorded its order completes without a second write (#491)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const id = await orderReceipt(core, input);
      await failAttempt(repo, id);
      await retryDue(id);
      await failAttempt(repo, id);
      // Meanwhile recurring discovery reconciles the same order without a receipt.
      const discovered = requirePurchase(await repo.reconcile(input));
      // The receipt still waits for its backoff, then processes against the recorded facts.
      expect(await repo.claimPurchaseReconciliationHint(id)).toBeNull();
      await retryDue(id);
      const claim = await repo.claimPurchaseReconciliationHint(id);
      expect(claim?.attempts).toBe(3);
      const retried = requirePurchase(await repo.reconcile({ ...input, inboxId: id, claimToken: claim!.claimToken }));
      expect(retried.purchaseId).toBe(discovered.purchaseId);
      expect(retried.observations).toHaveLength(1);
      expect((await receiptRow(id))?.state).toBe('processed');
      const orders = await sql<{
        count: string;
      }>`SELECT count(*)::text AS count FROM purchase_orders WHERE shop_id=${input.order.shopId} AND order_id=${input.order.orderId}`.execute(
        db,
      );
      expect(orders.rows[0]?.count).toBe('1');
    } finally {
      await core.close();
    }
  });
  it('an exhausted receipt stays failed when discovery records its order and alerts after erasure only until that evidence exists (#491, #488)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const id = await orderReceipt(core, input, 'orders/create');
      for (let attempt = 1; attempt <= 12; attempt++) {
        await failAttempt(repo, id);
        await retryDue(id);
      }
      expect(await selected(repo, id)).toBe(false);
      await sql`UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=${id}::uuid`.execute(
        db,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect((await core.webhooks.eraseExpiredPayloads(100)).blockedUnsupportedIds).toContain(id);
      requirePurchase(await repo.reconcile(input));
      expect((await core.webhooks.eraseExpiredPayloads(100)).blockedUnsupportedIds).not.toContain(id);
      // No fabricated processing and no further retry: still failed with its spent budget.
      expect(await receiptRow(id)).toEqual({
        state: 'failed',
        attempts: 12,
        last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
      });
      expect(await selected(repo, id)).toBe(false);
      expect(await repo.claimPurchaseReconciliationHint(id)).toBeNull();
    } finally {
      await core.close();
    }
  });
  /** Test clock: places the receipts at fixed, increasing receive times days ago, ahead of other tests' receipts. */
  async function receivedDaysAgo(ids: string[], days: number) {
    for (const [index, id] of ids.entries())
      await sql`UPDATE inbox_messages SET received_at=clock_timestamp()-make_interval(days=>${days})+make_interval(secs=>${index}) WHERE id=${id}::uuid`.execute(
        db,
      );
  }
  it('a due receipt is recovered behind more than a pass of receipts the hint rejects (#495)', async () => {
    const repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      // Rejected by a condition the selection can express: the installation was deactivated.
      const uninstalled = await observation();
      const stale: string[] = [];
      for (let index = 0; index < 21; index++) stale.push(await orderReceipt(core, uninstalled));
      await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${uninstalled.order.shopId}`.execute(
        db,
      );
      // Rejected only by the hint itself: a signed body naming another resource.
      const input = await observation();
      const malformed: string[] = [];
      for (let index = 0; index < 21; index++) malformed.push(await orderReceipt(core, input, 'orders/paid', 'Shop'));
      const due = await orderReceipt(core, input);
      await receivedDaysAgo([...stale, ...malformed], 6);
      await receivedDaysAgo([due], 5);
      for (const id of [...stale, ...malformed]) expect(await repo.getPurchaseReconciliationHint(id)).toBeNull();
      const hints = await repo.selectPurchaseRecoveryHints(20);
      expect(hints[0]?.inboxId).toBe(due);
      const claim = await repo.claimPurchaseReconciliationHint(due);
      requirePurchase(await repo.reconcile({ ...input, inboxId: due, claimToken: claim!.claimToken }));
      expect((await receiptRow(due))?.state).toBe('processed');
    } finally {
      await core.close();
    }
  });
  it('a recovery pass scans a bounded number of pages and closes receipts with unusable bodies, so a due one is reached (#495)', async () => {
    const repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const input = await observation();
      const malformed: string[] = [];
      for (let index = 0; index < 105; index++) malformed.push(await orderReceipt(core, input, 'orders/paid', 'Shop'));
      const due = await orderReceipt(core, input);
      await receivedDaysAgo(malformed, 7);
      await receivedDaysAgo([due], 6);
      const identity = async () =>
        (
          await sql<{
            id: string;
            state: string;
            attempts: number;
            last_error_class: string | null;
            payload_sha256: string;
          }>`SELECT id::text,state,attempts,last_error_class,payload_sha256 FROM inbox_messages WHERE id=ANY(${malformed}::uuid[]) ORDER BY received_at`.execute(
            db,
          )
        ).rows;
      const before = await identity();
      // One pass reads at most five pages (5 x 20); every unusable body it read leaves the scan for good.
      // (Other test files share the database, so their receipts may take some of those pages.)
      const first = await repo.selectPurchaseRecoveryHints(20);
      expect(first.some((hint) => hint.inboxId === due)).toBe(false);
      const closed = (await identity()).filter((row) => row.last_error_class === 'RECEIPT_BODY_UNUSABLE');
      expect(closed.length).toBeGreaterThan(0);
      expect(closed.length).toBeLessThanOrEqual(100);
      for (const row of closed)
        expect(row).toEqual({
          ...before.find((item) => item.id === row.id),
          state: 'failed',
          last_error_class: 'RECEIPT_BODY_UNUSABLE',
        });
      // Later passes reach the due receipt.
      let reached = false;
      for (let pass = 0; pass < 5 && !reached; pass++)
        reached = (await repo.selectPurchaseRecoveryHints(20)).some((hint) => hint.inboxId === due);
      expect(reached).toBe(true);
      expect(
        (await identity()).every(
          (row) => row.state === 'failed' && row.attempts === 0 && row.last_error_class === 'RECEIPT_BODY_UNUSABLE',
        ),
      ).toBe(true);
      for (const id of malformed.slice(0, 3)) expect(await repo.claimPurchaseReconciliationHint(id)).toBeNull();
      expect((await repo.selectPurchaseRecoveryHints(1000)).some((h) => malformed.includes(h.inboxId))).toBe(false);
    } finally {
      await core.close();
    }
  });
  it('a parser without numeric source text closes no receipt as unusable (#495 review)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    const parse = JSON.parse;
    try {
      const id = await orderReceipt(core, input, 'orders/paid', 'Order', true);
      await receivedDaysAgo([id], 8);
      // Simulates a runtime whose reviver receives no `context` (no `context.source`).
      JSON.parse = (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) =>
        parse(text, reviver && ((key, value) => reviver(key, value)));
      expect(webhookIdParsingSupported()).toBe(false);
      expect(await repo.selectPurchaseRecoveryHints(20)).not.toContainEqual(expect.objectContaining({ inboxId: id }));
      expect(await receiptRow(id)).toEqual({ state: 'pending', attempts: 0, last_error_class: null });
      JSON.parse = parse;
      expect(webhookIdParsingSupported()).toBe(true);
      expect((await repo.selectPurchaseRecoveryHints(20))[0]?.inboxId).toBe(id);
      const claim = await repo.claimPurchaseReconciliationHint(id);
      requirePurchase(await repo.reconcile({ ...input, inboxId: id, claimToken: claim!.claimToken }));
    } finally {
      JSON.parse = parse;
      await core.close();
    }
  });
  it('recovery closes a receipt whose lease expired on its last attempt as failed and never retries it (#496)', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const id = await orderReceipt(core, input, 'orders/create');
      for (let attempt = 1; attempt <= 11; attempt++) {
        await failAttempt(repo, id);
        await retryDue(id);
      }
      const identity = async () =>
        (
          await sql<{
            shop_id: string;
            installation_generation: string;
            payload_sha256: string;
            received_at: Date;
          }>`SELECT shop_id,installation_generation::text,payload_sha256,received_at FROM inbox_messages WHERE id=${id}::uuid`.execute(
            db,
          )
        ).rows[0];
      const before = await identity();
      // The worker claims the 12th attempt and crashes: no success and no failure is recorded.
      expect((await repo.claimPurchaseReconciliationHint(id))?.attempts).toBe(12);
      await repo.selectPurchaseRecoveryHints(1000);
      expect((await receiptRow(id))?.state).toBe('leased'); // An unexpired lease is still the worker's.
      await sql`UPDATE inbox_messages SET lease_until=clock_timestamp()-interval '1 second' WHERE id=${id}::uuid`.execute(
        db,
      );
      expect(await selected(repo, id)).toBe(false);
      expect(await receiptRow(id)).toEqual({
        state: 'failed',
        attempts: 12,
        last_error_class: 'ATTEMPTS_EXHAUSTED_AFTER_LEASE',
      });
      expect(await identity()).toEqual(before);
      const lease = await sql<{
        lease_owner: string | null;
        next_attempt_at: Date | null;
      }>`SELECT lease_owner,next_attempt_at FROM inbox_messages WHERE id=${id}::uuid`.execute(db);
      expect(lease.rows[0]).toEqual({ lease_owner: null, next_attempt_at: null });
      expect(await repo.claimPurchaseReconciliationHint(id)).toBeNull();
      expect(await repo.getPurchaseReconciliationHint(id)).toBeNull();
      await repo.selectPurchaseRecoveryHints(1000);
      expect(await receiptRow(id)).toEqual({
        state: 'failed',
        attempts: 12,
        last_error_class: 'ATTEMPTS_EXHAUSTED_AFTER_LEASE',
      });
      // #488/#490: a failed receipt still alerts after erasure until discovery records its order.
      await sql`UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=${id}::uuid`.execute(
        db,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect((await core.webhooks.eraseExpiredPayloads(100)).blockedUnsupportedIds).toContain(id);
      requirePurchase(await repo.reconcile(input));
      expect((await core.webhooks.eraseExpiredPayloads(100)).blockedUnsupportedIds).not.toContain(id);
    } finally {
      await core.close();
    }
  });
  it('uses signed bodies only as bounded read hints, reserves durable attempts and commits inbox completion with facts', async () => {
    const input = await observation(),
      repo = createPurchaseRepository(db),
      pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      core = createDurableCore(pool);
    const domain = `${randomUUID()}.myshopify.com`,
      orderNumber = input.order.orderId.split('/').at(-1)!;
    await sql`UPDATE shops SET shop_domain=${domain} WHERE shop_id=${input.order.shopId}`.execute(db);
    try {
      const receipt = await core.webhooks.receive({
        shopDomain: domain,
        topic: 'orders/paid',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(
          JSON.stringify({
            id: orderNumber,
            admin_graphql_api_id: `gid://shopify/Order/${orderNumber}`,
            untrusted_price: '0.01',
          }),
        ),
      });
      const wrongPurpose = await core.webhooks.receive({
        shopDomain: domain,
        topic: 'orders/paid',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(
          JSON.stringify({
            id: orderNumber,
            admin_graphql_api_id: `gid://shopify/Shop/${orderNumber}`,
            myshopify_domain: domain,
          }),
        ),
      });
      expect(await repo.getPurchaseReconciliationHint(wrongPurpose.id)).toBeNull();
      expect(await repo.claimPurchaseReconciliationHint(wrongPurpose.id)).toBeNull();
      expect((await core.webhooks.getById(wrongPurpose.id))?.state).toBe('pending');
      expect(await repo.getPurchaseReconciliationHint(receipt.id)).toMatchObject({
        orderId: input.order.orderId,
        shopId: input.order.shopId,
        topic: 'orders/paid',
        attempts: 0,
      });
      expect(await repo.claimPurchaseReconciliationHint(receipt.id)).toBeNull(); // No confirmed queue budget yet.
      await core.webhooks.withQueueHandoff(receipt.id, async () => 'enqueued');
      for (let index = 0; index < 4; index++) {
        const claim = await repo.claimPurchaseReconciliationHint(receipt.id);
        expect(claim?.attempts).toBe(index + 1);
        expect(await repo.claimPurchaseReconciliationHint(receipt.id)).toBeNull();
        await repo.failPurchaseReconciliation({
          inboxId: receipt.id,
          claimToken: claim!.claimToken,
          failureClass: 'PROVIDER_UNAVAILABLE',
        });
        await retryDue(receipt.id);
      }
      const final = await repo.claimPurchaseReconciliationHint(receipt.id);
      expect(final?.attempts).toBe(5);
      await expect(
        repo.reconcile({
          ...input,
          order: { ...input.order, orderId: 'gid://shopify/Order/99' },
          inboxId: receipt.id,
          claimToken: final!.claimToken,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      requirePurchase(await repo.reconcile({ ...input, inboxId: receipt.id, claimToken: final!.claimToken }));
      expect((await core.webhooks.getById(receipt.id))?.state).toBe('processed');
      expect(await repo.getPurchaseReconciliationHint(receipt.id)).toBeNull();
      expect(await repo.claimPurchaseReconciliationHint(receipt.id)).toBeNull();
    } finally {
      await core.close();
    }
  });
  it('never silently falls back to old purchased artwork after a chosen replacement is erased', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    const original = await asset(fixture.shopId, 'guest', now),
      expired = await asset(fixture.shopId, 'merchant', new Date(+now - 8 * 86400000));
    const payload = input.bindings[0]!.designPayload as {
      request: { groups: { group: { design: { placements: { artwork: unknown }[] } } }[] };
    };
    payload.request.groups[0]!.group.design.placements[0]!.artwork = { kind: 'revision', revisionId: original };
    const p = requirePurchase(await repo.reconcile(input));
    expect(p.artworkState).toBe('READY');
    await sql`INSERT INTO purchase_artwork_events(event_id,shop_id,installation_generation,purchase_id,version,kind,group_index,placement_id,asset_id,expires_at) VALUES(${randomUUID()}::uuid,${fixture.shopId},1,${p.purchaseId}::uuid,1,'ATTACH',0,'front',${expired}::uuid,clock_timestamp()-interval '1 day')`.execute(
      db,
    );
    expect((await repo.get(scope, p.purchaseId))?.artworkState).toBe('ERASED');
    await repo.cleanupDue(1000);
    expect((await repo.get(scope, p.purchaseId))?.artworkState).toBe('ERASED');
    const fresh = await asset(fixture.shopId, 'merchant', now);
    const repaired = await repo.appendArtwork(scope, {
      purchaseId: p.purchaseId,
      expectedVersion: 1,
      groupIndex: 0,
      placementId: 'front',
      assetId: fresh,
      ownerHash: 'b'.repeat(64),
    });
    expect(repaired.artworkState).toBe('READY');
  });
  it('qualifies cleanup EXECUTE without private-table or caller-selected-clock authority', async () => {
    const fixture = await purchaseFixture(db),
      pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      client = await pool.connect();
    const role = `m8_cleanup_${randomUUID().replaceAll('-', '')}`;
    try {
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(`GRANT EXECUTE ON FUNCTION public.cleanup_purchase_payloads(integer) TO ${role}`);
      await client.query(
        "INSERT INTO purchase_offer_payloads(shop_id,installation_generation,quote_id,collected_at,expires_at,payload) VALUES($1,1,$2,'2026-10-01T09:00:00Z','2026-10-08T09:00:00Z',$3::jsonb)",
        [fixture.shopId, fixture.quote.quoteId, JSON.stringify({ private: 'owned synthetic retained source' })],
      );
      await client.query(`SET ROLE ${role}`);
      await expect(client.query('SELECT payload FROM purchase_offer_payloads')).rejects.toThrow(/permission denied/);
      await expect(client.query('DELETE FROM purchase_orders')).rejects.toThrow(/permission denied/);
      await expect(
        client.query("SELECT public.cleanup_purchase_payloads(clock_timestamp()+interval '1 year',100)"),
      ).rejects.toThrow(/does not exist/);
      await expect(client.query('SELECT public.cleanup_purchase_payloads(1001)')).rejects.toThrow(
        /invalid purchase cleanup budget/,
      );
      await client.query('SELECT public.cleanup_purchase_payloads(1000)');
      await client.query('RESET ROLE');
      const result = await client.query('SELECT payload,erased_at FROM purchase_offer_payloads WHERE quote_id=$1', [
        fixture.quote.quoteId,
      ]);
      expect(result.rows[0]?.payload).toBeNull();
      expect(result.rows[0]?.erased_at).toBeInstanceOf(Date);
      const quote = await client.query('SELECT quote_value FROM accepted_quotes WHERE quote_id=$1', [
        fixture.quote.quoteId,
      ]);
      expect(quote.rows[0]?.quote_value).toEqual(fixture.quote);
    } finally {
      await client.query('RESET ROLE');
      await client.query(`DROP OWNED BY ${role}`);
      await client.query(`DROP ROLE ${role}`);
      client.release();
      await pool.end();
    }
  });
  it('skips ordinary commerce and retains known purchase facts when customized markers later disappear', async () => {
    const ordinary = await observation(),
      repo = createPurchaseRepository(db);
    ordinary.exception = null;
    ordinary.firstPaidAt = '2026-10-13T10:00:00.000Z';
    ordinary.order.lines = [];
    expect(await repo.reconcile(ordinary)).toEqual({ kind: 'not_customized' });
    expect(await repo.list({ shopId: ordinary.order.shopId, installationGeneration: '1', kind: 'merchant' })).toEqual(
      [],
    );
    const { input } = await bound();
    input.firstPaidAt = '2026-10-13T10:00:00.000Z';
    const original = requirePurchase(await repo.reconcile(input));
    const result = requirePurchase(
      await repo.reconcile({
        ...input,
        bindings: [],
        order: {
          ...input.order,
          updatedAt: '2026-10-13T10:05:00.000Z',
          lines: input.order.lines.map((line) => ({ ...line, attributes: [] })),
          refunds: [
            {
              refundId: 'gid://shopify/Refund/99',
              occurredAt: '2026-10-13T10:06:00.000Z',
              currency: 'EUR',
              amountMinor: '200',
              lines: [],
            },
          ],
        },
      }),
    );
    if ('kind' in result) throw new Error('lost customized purchase');
    expect(result.purchaseId).toBe(original.purchaseId);
    expect(result.bindings).toEqual(original.bindings);
    expect(result.firstPaidAt).toBe(original.firstPaidAt);
    expect(result.observations[0]?.exception).toBe('CUSTOMIZATION_MARKERS_MISSING');
    expect(result.refunds[0]?.amountMinor).toBe('200');
  });
  it('never stores an ordinary order, whatever order-level or payment exception verification raised', async () => {
    const repo = createPurchaseRepository(db);
    const marker = [{ key: '_insignia_line_v3', value: 'unverifiable-carrier' }];
    async function ordinaryOrder(
      change: (order: PurchaseObservation['order']) => void = () => undefined,
      attributes = [{ key: 'gift_note', value: 'ordinary line property' }],
    ) {
      const { order } = await observation();
      order.lines = [
        {
          lineId: 'gid://shopify/LineItem/1',
          productId: 'gid://shopify/Product/1',
          variantId: 'gid://shopify/ProductVariant/1',
          quantity: 1,
          currentQuantity: 1,
          originalUnitPriceMinor: '9100',
          sellingPlanId: null,
          attributes,
        },
      ];
      order.transactions = [
        {
          transactionId: 'gid://shopify/OrderTransaction/1',
          kind: 'SALE',
          status: 'SUCCESS',
          occurredAt: order.createdAt,
          currency: 'EUR',
          amountMinor: '9100',
        },
      ];
      change(order);
      return order;
    }
    async function reconcileThroughApplication(order: PurchaseObservation['order']) {
      const ports: PurchasePorts = {
        orders: { read: async () => order },
        offers: {
          get: async () => {
            throw new Error('an ordinary order must not look up an offer');
          },
        },
        store: { reconcile: (input) => repo.reconcile(input) },
      };
      return {
        result: await reconcilePurchase(
          { shopId: order.shopId, installationGeneration: order.installationGeneration, orderId: order.orderId },
          ports,
        ),
        listed: await repo.list({ ...order, kind: 'merchant' }),
      };
    }
    const cases: [string, (order: PurchaseObservation['order']) => void][] = [
      ['unedited', () => undefined],
      [
        'merchant-edited',
        (order) => {
          order.edited = true;
          order.updatedAt = '2026-10-13T10:00:30.000Z';
        },
      ],
      [
        'paid two hours before creation',
        (order) => {
          order.transactions = order.transactions.map((payment) => ({
            ...payment,
            occurredAt: '2026-10-13T08:00:00.000Z',
          }));
        },
      ],
      ['updated before creation', (order) => (order.updatedAt = '2026-10-13T09:00:00.000Z')],
    ];
    for (const [label, change] of cases)
      expect(await reconcileThroughApplication(await ordinaryOrder(change)), label).toEqual({
        result: { kind: 'not_customized' },
        listed: [],
      });

    // The same exceptions on an order that carries Insignia markers are recorded for review.
    for (const exception of ['UNSUPPORTED_ORDER_EDIT', 'ORDER_LINE_MISMATCH']) {
      const order = await ordinaryOrder(undefined, marker);
      const recorded = requirePurchase(await repo.reconcile({ order, bindings: [], exception, firstPaidAt: null }));
      expect(recorded.observations[0]?.exception, exception).toBe(exception);
      expect((await repo.list({ ...order, kind: 'merchant' })).map((row) => row?.purchaseId)).toEqual([
        recorded.purchaseId,
      ]);
    }
    const edited = await reconcileThroughApplication(
      await ordinaryOrder((value) => {
        value.edited = true;
        value.updatedAt = '2026-10-13T10:00:30.000Z';
      }, marker),
    );
    const purchase = requirePurchase(edited.result as Parameters<typeof requirePurchase>[0]);
    expect(purchase.observations[0]?.exception).toBe('UNSUPPORTED_ORDER_EDIT');
    expect(edited.listed.map((row) => row?.purchaseId)).toEqual([purchase.purchaseId]);

    // A marker on a line the merchant removed by an edit still makes the order customized.
    const removedMarked = await reconcileThroughApplication(
      await ordinaryOrder((value) => {
        value.edited = true;
        value.updatedAt = '2026-10-13T10:00:30.000Z';
        value.lines = [
          ...value.lines,
          {
            lineId: 'gid://shopify/LineItem/2',
            productId: 'gid://shopify/Product/2',
            variantId: 'gid://shopify/ProductVariant/2',
            quantity: 1,
            currentQuantity: 0,
            originalUnitPriceMinor: '0',
            sellingPlanId: null,
            attributes: marker,
          },
        ];
      }),
    );
    const removed = requirePurchase(removedMarked.result as Parameters<typeof requirePurchase>[0]);
    expect(removed.observations[0]?.exception).toBe('UNSUPPORTED_ORDER_EDIT');
    expect(removedMarked.listed.map((row) => row?.purchaseId)).toEqual([removed.purchaseId]);

    // An existing unbound purchase re-read without markers is kept: marker presence is not stored,
    // so a known row cannot be told apart from a customized order whose markers were edited away.
    const unboundOrder = await ordinaryOrder(undefined, marker);
    const unbound = requirePurchase(
      await repo.reconcile({
        order: unboundOrder,
        bindings: [],
        exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE',
        firstPaidAt: null,
      }),
    );
    const reread = requirePurchase(
      await repo.reconcile({
        order: {
          ...unboundOrder,
          updatedAt: '2026-10-13T10:00:30.000Z',
          lines: unboundOrder.lines.map((line) => ({ ...line, attributes: [] })),
        },
        bindings: [],
        exception: null,
        firstPaidAt: '2026-10-13T10:00:00.000Z',
      }),
    );
    expect(reread.purchaseId).toBe(unbound.purchaseId);
    expect((await repo.list({ ...unboundOrder, kind: 'merchant' })).map((row) => row?.purchaseId)).toEqual([
      unbound.purchaseId,
    ]);

    // A known purchase that later loses its markers still records the new exception.
    const { input } = await bound();
    const original = requirePurchase(await repo.reconcile(input));
    const unmarked = requirePurchase(
      await repo.reconcile({
        ...input,
        bindings: [],
        exception: 'UNSUPPORTED_ORDER_EDIT',
        order: {
          ...input.order,
          edited: true,
          updatedAt: '2026-10-13T10:05:00.000Z',
          lines: input.order.lines.map((line) => ({ ...line, attributes: [] })),
        },
      }),
    );
    expect(unmarked.purchaseId).toBe(original.purchaseId);
    expect(unmarked.bindings).toEqual(original.bindings);
    expect(unmarked.observations[0]?.exception).toBe('CUSTOMIZATION_MARKERS_MISSING');
  });
  it('never records an unbound order created before the shop’s first installation, but still records earlier-generation, between-installation and later orders', async () => {
    const repo = createPurchaseRepository(db),
      input = await observation(),
      { shopId } = input.order,
      core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    const order = (id: string, createdAt: string, generation = input.order.installationGeneration) => ({
      ...input,
      exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE',
      order: {
        ...input.order,
        installationGeneration: generation,
        orderId: `gid://shopify/Order/${id}`,
        createdAt,
        updatedAt: createdAt,
        observedAt: '2026-12-01T00:00:00.000Z',
      },
    });
    const stored = async () =>
      (
        await sql<{
          order_id: string;
          installation_generation: string;
        }>`SELECT order_id,installation_generation::text FROM purchase_orders WHERE shop_id=${shopId} ORDER BY order_id`.execute(
          db,
        )
      ).rows;
    try {
      await installedSince(shopId, '2026-11-23T18:06:06Z');
      // First discovery looks back 60 days and reads a test order an earlier environment's quote marked.
      const preInstall = order('101', '2026-10-14T09:00:00.000Z');
      expect(await repo.reconcile(preInstall)).toEqual({ kind: 'not_customized' });
      // A receipt for such an order completes without a record.
      const receipt = await orderReceipt(core, preInstall);
      const claim = await repo.claimPurchaseReconciliationHint(receipt);
      expect(await repo.reconcile({ ...preInstall, inboxId: receipt, claimToken: claim!.claimToken })).toEqual({
        kind: 'not_customized',
      });
      expect((await receiptRow(receipt))?.state).toBe('processed');
      // An unknown quote on an order the installation saw created is still flagged.
      const later = requirePurchase(await repo.reconcile(order('102', '2026-11-24T09:00:00.000Z')));
      expect(later.observations[0]?.exception).toBe('AUTHORIZATION_HISTORY_UNAVAILABLE');
      // A pre-install order this database already recorded keeps reconciling (#818 rows stay reviewable).
      await installedSince(shopId, '2026-09-01T00:00:00Z');
      const known = requirePurchase(await repo.reconcile(order('103', '2026-10-15T09:00:00.000Z')));
      await installedSince(shopId, '2026-11-23T18:06:06Z');
      const reread = requirePurchase(
        await repo.reconcile({
          ...order('103', '2026-10-15T09:00:00.000Z'),
          order: { ...order('103', '2026-10-15T09:00:00.000Z').order, updatedAt: '2026-11-30T09:00:00.000Z' },
        }),
      );
      expect(reread.purchaseId).toBe(known.purchaseId);
      expect(reread.observations).toHaveLength(2);
      expect(await stored()).toEqual([
        { order_id: 'gid://shopify/Order/102', installation_generation: '1' },
        { order_id: 'gid://shopify/Order/103', installation_generation: '1' },
      ]);

      // Reinstall: generation 1 ran 1 September to 1 October, generation 2 from 1 November.
      const generation = await db
        .transaction()
        .execute((tx) => createTenantRepository(tx).startInstallation(tx, shopId));
      await sql`UPDATE installation_generations SET activated_at='2026-09-01T00:00:00Z',deactivated_at='2026-10-01T00:00:00Z' WHERE shop_id=${shopId} AND generation=1`.execute(
        db,
      );
      await installedSince(shopId, '2026-11-01T00:00:00Z', generation);
      // An order generation 1 saw created still records under generation 1.
      requirePurchase(await repo.reconcile(order('104', '2026-09-15T09:00:00.000Z', generation)));
      // An order between the installations is not pre-install and still records unbound for review.
      const between = requirePurchase(await repo.reconcile(order('105', '2026-10-15T09:00:00.000Z', generation)));
      expect(between.observations[0]?.exception).toBe('AUTHORIZATION_HISTORY_UNAVAILABLE');
      // Before generation 1 is still before the shop's first installation.
      expect(await repo.reconcile(order('106', '2026-08-15T09:00:00.000Z', generation))).toEqual({
        kind: 'not_customized',
      });
      expect(await stored()).toEqual([
        { order_id: 'gid://shopify/Order/102', installation_generation: '1' },
        { order_id: 'gid://shopify/Order/103', installation_generation: '1' },
        { order_id: 'gid://shopify/Order/104', installation_generation: '1' },
        { order_id: 'gid://shopify/Order/105', installation_generation: generation },
      ]);
    } finally {
      await core.close();
    }
  });
  it('still binds an order whose quote this database holds, whatever its creation time', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db);
    // The fixture's installation is activated after the order's creation time.
    expect(new Date(input.order.createdAt) < (await activatedAt(fixture.shopId))).toBe(true);
    const purchase = requirePurchase(await createPurchaseRepository(db).reconcile(input));
    expect(purchase.bindings).toHaveLength(1);
    expect((await repo.list({ ...input.order, kind: 'merchant' })).map((row) => row?.purchaseId)).toEqual([
      purchase.purchaseId,
    ]);
  });
  const activatedAt = async (shopId: string) =>
    (
      await sql<{
        at: Date;
      }>`SELECT min(activated_at) AS at FROM installation_generations WHERE shop_id=${shopId}`.execute(db)
    ).rows[0]!.at;
  it('reads numeric Order and Refund identities losslessly and denies ambiguous or out-of-u64 ID literals', async () => {
    const { shopId } = await createTestShop(db),
      pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      core = createDurableCore(pool),
      repo = createPurchaseRepository(db);
    const domain = `${randomUUID()}.myshopify.com`;
    await sql`UPDATE shops SET shop_domain=${domain} WHERE shop_id=${shopId}`.execute(db);
    async function receipt(topic: string, body: string) {
      return core.webhooks.receive({
        shopDomain: domain,
        topic,
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(body),
      });
    }
    try {
      const order = await receipt(
        'orders/create',
        '{"id":1234567890123456789,"admin_graphql_api_id":"gid://shopify/Order/1234567890123456789"}',
      );
      expect(await repo.getPurchaseReconciliationHint(order.id)).toMatchObject({
        orderId: 'gid://shopify/Order/1234567890123456789',
        attempts: 0,
      });
      const refund = await receipt(
        'refunds/create',
        '{"id":2234567890123456789,"order_id":1234567890123456789,"admin_graphql_api_id":"gid://shopify/Refund/2234567890123456789"}',
      );
      expect(await repo.getPurchaseReconciliationHint(refund.id)).toMatchObject({
        orderId: 'gid://shopify/Order/1234567890123456789',
        topic: 'refunds/create',
      });
      const max = await receipt(
        'orders/paid',
        '{"id":18446744073709551615,"admin_graphql_api_id":"gid://shopify/Order/18446744073709551615"}',
      );
      expect(await repo.getPurchaseReconciliationHint(max.id)).toMatchObject({
        orderId: 'gid://shopify/Order/18446744073709551615',
      });
      for (const literal of [
        '1234567890123456789',
        '18446744073709551616',
        '-1',
        '1.0',
        '1e3',
        '0',
        '"001"',
        '"18446744073709551616"',
      ]) {
        const invalid = await receipt(
          'orders/paid',
          `{"id":${literal},"admin_graphql_api_id":"gid://shopify/Order/1"}`,
        );
        expect(await repo.getPurchaseReconciliationHint(invalid.id)).toBeNull();
        expect(await repo.claimPurchaseReconciliationHint(invalid.id)).toBeNull();
        expect((await core.webhooks.getById(invalid.id))?.state).toBe('pending');
      }
      for (const [literal, gid] of [
        ['1e3', '1000'],
        ['1234.0', '1234'],
        ['18446744073709551616', '18446744073709551616'],
        ['"18446744073709551616"', '18446744073709551616'],
      ]) {
        const invalid = await receipt(
          'orders/paid',
          `{"id":${literal},"admin_graphql_api_id":"gid://shopify/Order/${gid}"}`,
        );
        expect(await repo.getPurchaseReconciliationHint(invalid.id)).toBeNull();
      }
      const mismatch = await receipt(
        'refunds/create',
        '{"id":2234567890123456789,"order_id":1234567890123456789,"admin_graphql_api_id":"gid://shopify/Refund/2234567890123456768"}',
      );
      expect(await repo.getPurchaseReconciliationHint(mismatch.id)).toBeNull();
    } finally {
      await core.close();
    }
  });
  it('denies further attachment at the artwork response budget before effects, and reads an order locked there', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    const p = requirePurchase(await repo.reconcile(input));
    if ('kind' in p) throw new Error('missing customized purchase');
    const usable = await asset(fixture.shopId, 'merchant', now);
    await sql`INSERT INTO purchase_artwork_events(event_id,shop_id,installation_generation,purchase_id,version,kind,group_index,placement_id,asset_id,expires_at)
      SELECT gen_random_uuid(),${fixture.shopId},1,${p.purchaseId}::uuid,version,'ATTACH',0,'front',${usable}::uuid,${new Date(+now + 604800000)} FROM generate_series(1,999) AS version`.execute(
      db,
    );
    expect((await repo.get(scope, p.purchaseId))?.artworkVersion).toBe(999);
    await expect(
      repo
        .appendArtwork(scope, {
          purchaseId: p.purchaseId,
          expectedVersion: 999,
          groupIndex: 0,
          placementId: 'front',
          assetId: usable,
          ownerHash: 'b'.repeat(64),
        })
        .then(() => 'committed'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const unchanged = await repo.get(scope, p.purchaseId);
    expect(unchanged?.artworkVersion).toBe(999);
    expect(unchanged?.artworkEvents).toHaveLength(999);
    await lockedBefore(fixture.shopId, p.purchaseId, 1000);
    const locked = await repo.get(scope, p.purchaseId);
    expect(locked?.artworkState).toBe('ARTWORK_LOCKED');
    expect(locked?.artworkVersion).toBe(1000);
    expect(locked?.artworkEvents).toHaveLength(1000);
  });
  it('returns one accepted historical group for identical designs split across reversed raw variant entries', async () => {
    const fixture = await purchaseFixture(db),
      repo = createPurchaseRepository(db),
      now = new Date();
    const design = {
      placements: [
        {
          placementId: 'front',
          methodId: 'method',
          stepId: 'step',
          artwork: { kind: 'revision' as const, revisionId: randomUUID() },
        },
      ],
      options: [],
    };
    const group = {
      version: 'm2-customization-group-v1' as const,
      shopId: fixture.shopId,
      productId: fixture.productId,
      configRevisionId: fixture.revisionId,
      revisionContentHash: fixture.contentHash,
      design,
      variants: [{ variantId: '2', quantity: 1 }],
    };
    const rawRequest = {
      shopId: fixture.shopId,
      installationGeneration: '1',
      idempotencyKey: 'split-design',
      country: 'US',
      marketId: '42',
      capacity: { ordinaryLineCount: 0, inputBytes: 1 },
      groups: [{ group }, { group: { ...group, variants: [{ variantId: '1', quantity: 1 }] } }],
    };
    const quoteId = randomUUID(),
      setId = randomUUID(),
      quote = {
        ...fixture.quote,
        quoteId,
        physicalGroups: [
          {
            ...fixture.quote.physicalGroups[0]!,
            canonicalIdentitySha256: createHash('sha256').update(canonicalDesignIdentity(group)).digest('hex'),
          },
        ],
      };
    const header = {
      ...decodeEnvelope(fixture.authorization.envelopeCarrier).header,
      quoteHex: quoteId.replaceAll('-', ''),
      setHex: setId.replaceAll('-', ''),
    };
    const members = fixture.authorization.members.map((member) =>
      decodeMember(Buffer.from(member.carrier, 'base64url')),
    );
    const authorization = {
      ...fixture.authorization,
      setId,
      envelopeCarrier: Buffer.concat([
        encodeHeader(header),
        sign(null, wholeQuoteSignBytes(header, members), fixture.keys.privateKey),
      ]).toString('base64url'),
    };
    await new PgAcceptedQuoteRepository(db).accept(
      {
        shopId: fixture.shopId,
        installationGeneration: '1',
        authorizationGeneration: fixture.authorizationGeneration,
        authorizationEpoch: fixture.authorizationEpoch,
        idempotencyKey: 'split-design',
        requestDigest: 'c'.repeat(64),
        effectiveRevisions: quote.effectiveRevisions,
      },
      async () => ({ quote, authorization }),
    );
    const geometry = {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          variantImages: [],
          placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
        },
      ],
      steps: [{ id: 'step', widthFraction: 0.5, heightFraction: 0.5 }],
    };
    const presentation = {
      version: 'm5-presentation-v1',
      labels: { methods: { method: 'Method' }, placements: { front: 'Front' }, steps: { step: 'Step' } },
    };
    await sql`INSERT INTO config_revision_geometry(shop_id,config_id,revision_id,schema_version,mode,geometry_value,content_hash) VALUES(${fixture.shopId},${fixture.configId},${fixture.revisionId},'m5-geometry-v1','optional',${JSON.stringify(geometry)}::jsonb,${sha256CanonicalJson(geometry)})`.execute(
      db,
    );
    await sql`INSERT INTO config_revision_presentation(shop_id,config_id,revision_id,schema_version,presentation_value,content_hash) VALUES(${fixture.shopId},${fixture.configId},${fixture.revisionId},'m5-presentation-v1',${JSON.stringify(presentation)}::jsonb,${sha256CanonicalJson(presentation)})`.execute(
      db,
    );
    await sql`INSERT INTO purchase_offer_payloads(shop_id,installation_generation,quote_id,collected_at,expires_at,payload) VALUES(${fixture.shopId},1,${quoteId}::uuid,${now},${new Date(+now + 604800000)},${JSON.stringify(rawRequest)}::jsonb)`.execute(
      db,
    );
    const offer = await repo.getOffer({
      shopId: fixture.shopId,
      installationGeneration: '1',
      quoteId,
      authorizationSetId: setId,
    });
    expect(offer).not.toBeNull();
    const payload = offer?.designPayload as {
      request: { groups: { group: { design: unknown; variants: unknown } }[] };
      revisions: { revisionId: string }[];
    };
    expect(payload.request.groups).toHaveLength(1);
    expect(payload.request.groups[0]?.group.variants).toEqual([
      { variantId: '1', quantity: 1 },
      { variantId: '2', quantity: 1 },
    ]);
    expect(payload.request.groups[0]?.group.design).toEqual(design);
    expect(payload.revisions[0]?.revisionId).toBe(fixture.revisionId);
    const original = (
      await sql<{
        payload: unknown;
      }>`SELECT payload FROM purchase_offer_payloads WHERE quote_id=${quoteId}::uuid`.execute(db)
    ).rows[0]?.payload;
    expect(original).toEqual(rawRequest); // Historical read normalization does not rewrite collection evidence.
    if (!offer) throw new Error('missing verified historical offer');
    const observed = await observation();
    observed.order = {
      ...observed.order,
      shopId: fixture.shopId,
      currency: 'USD',
      country: 'US',
      marketId: '42',
      totalPriceMinor: '2001',
    };
    observed.exception = null;
    observed.bindings = [
      {
        quoteId,
        authorizationSetId: setId,
        quote: offer.quote,
        designPayload: offer.designPayload,
        payloadCollectedAt: offer.payloadCollectedAt,
        payloadExpiresAt: offer.payloadExpiresAt,
        lines: quote.economics.lines.map((line) => ({
          orderLineId: `gid://shopify/LineItem/${55 + line.lineIndex}`,
          lineIndex: line.lineIndex,
          productId: fixture.productId,
          variantId: line.variantId,
          quantity: line.quantity,
          unitPriceMinor: line.unitPriceMinor,
        })),
      },
    ];
    const purchase = requirePurchase(await repo.reconcile(represented(observed)));
    if ('kind' in purchase) throw new Error('lost complete purchase');
    expect(purchase.bindings[0]?.designPayload?.request.groups).toHaveLength(1);
    expect(purchase.bindings[0]?.lines.map((line) => line.variantId)).toEqual(['1', '2']);
  });
  it('attaches artwork through one PostgreSQL connection without acquiring a nested pool connection', async () => {
    const { input, fixture, now } = await bound(),
      setup = createPurchaseRepository(db),
      purchase = requirePurchase(await setup.reconcile(input));
    if ('kind' in purchase) throw new Error('missing customized purchase');
    const usable = await asset(fixture.shopId, 'merchant', now);
    const single = createDatabase(
        new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 250 }),
      ),
      repo = createPurchaseRepository(single),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    try {
      const attached = await repo.appendArtwork(scope, {
        purchaseId: purchase.purchaseId,
        expectedVersion: 0,
        groupIndex: 0,
        placementId: 'front',
        assetId: usable,
        ownerHash: 'b'.repeat(64),
      });
      expect(attached.artworkState).toBe('READY');
      expect(attached.artworkVersion).toBe(1);
    } finally {
      await single.destroy();
    }
  });

  it('preserves independently read non-test authority and flags later test-status drift without rewriting it', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db);
    input.order.test = false;
    const original = requirePurchase(await repo.reconcile(input));
    if ('kind' in original) throw new Error('missing customized purchase');
    expect(original.isTest).toBe(false);
    const changed = requirePurchase(
      await repo.reconcile({
        ...input,
        order: { ...input.order, test: true, updatedAt: '2026-10-13T10:10:00.000Z' },
      }),
    );
    if ('kind' in changed) throw new Error('lost customized purchase');
    expect(changed.isTest).toBe(false);
    expect(changed.observations[0]?.exception).toBe('UNSUPPORTED_ORDER_EDIT');
    const legacyId = randomUUID();
    await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor) VALUES(${legacyId}::uuid,${fixture.shopId},1,'gid://shopify/Order/99900999',clock_timestamp(),'EUR',9100)`.execute(
      db,
    );
    expect((await repo.get({ shopId: fixture.shopId, installationGeneration: '1' }, legacyId))?.isTest).toBeNull();
  });

  it('lists an order whose design detail is gone as artwork unavailable, never as artwork needed (#816)', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: fixture.generation, kind: 'merchant' as const };
    represented(input);
    const pending = requirePurchase(await repo.reconcile(input));
    const erased = requirePurchase(
      await repo.reconcile({
        ...input,
        order: { ...input.order, orderId: `gid://shopify/Order/8${input.order.orderId.split('/').at(-1)}` },
        bindings: input.bindings.map((binding) => ({ ...binding, designPayload: null })),
      }),
    );
    expect(pending.artworkState).toBe('PENDING_ARTWORK');
    expect(erased.artworkState).toBe('ERASED');
    await sql`UPDATE installation_generations SET activated_at='2026-09-01T00:00:00Z' WHERE shop_id=${fixture.shopId}`.execute(
      db,
    );
    const refused = (prefix: number) => ({
      ...input,
      order: { ...input.order, orderId: `gid://shopify/Order/${prefix}${input.order.orderId.split('/').at(-1)}` },
      bindings: [],
      exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED',
    });
    const unmatched = requirePurchase(await repo.reconcile(refused(9)));
    expect(unmatched.bindings).toEqual([]);
    const listed = async (artwork: 'needed' | 'complete' | 'unavailable') =>
      (await repo.list(scope, { artwork })).map((purchase) => purchase?.purchaseId);
    // The live check of the Functions may have failed just now: the next discovery read can still match the order, so
    // nothing final is said of it yet (spec §5.5).
    const late = requirePurchase(await repo.reconcile(refused(7)));
    expect([unmatched.beingMatched, late.beingMatched, pending.beingMatched]).toEqual([true, true, false]);
    expect(await listed('needed')).toEqual([pending.purchaseId]);
    expect(await listed('unavailable')).toEqual([erased.purchaseId]);
    const matched = requirePurchase(await repo.reconcile({ ...refused(7), bindings: input.bindings, exception: null }));
    expect([matched.purchaseId, matched.beingMatched]).toEqual([late.purchaseId, false]);
    expect(new Set(await listed('needed'))).toEqual(new Set([pending.purchaseId, late.purchaseId]));
    const recorded = (purchaseId: string, minutesAgo: number) =>
      db.transaction().execute(async (tx) => {
        await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
        await sql`UPDATE purchase_orders SET created_at=clock_timestamp()-${minutesAgo}*interval '1 minute' WHERE purchase_id=${purchaseId}::uuid`.execute(
          tx,
        );
      });
    await recorded(unmatched.purchaseId, 29);
    expect((await repo.get(scope, unmatched.purchaseId))?.beingMatched).toBe(true);
    // Never matched to its design, so there is no artwork to ask for.
    await recorded(unmatched.purchaseId, 30);
    expect((await repo.get(scope, unmatched.purchaseId))?.beingMatched).toBe(false);
    // Missing artwork the merchant can still collect stays "needed"; erased design detail cannot be collected.
    expect(new Set(await listed('needed'))).toEqual(new Set([pending.purchaseId, late.purchaseId]));
    expect(new Set(await listed('unavailable'))).toEqual(new Set([erased.purchaseId, unmatched.purchaseId]));
    expect(await listed('complete')).toEqual([]);
    // After a reinstall the earlier installation's design detail stays as it was, until its data must be erased.
    const generation = await db
      .transaction()
      .execute((tx) => createTenantRepository(tx).startInstallation(tx, fixture.shopId));
    const reinstalled = async (artwork: 'needed' | 'unavailable') =>
      (await repo.list({ ...scope, installationGeneration: generation }, { artwork })).map((p) => p?.purchaseId);
    expect(new Set(await reinstalled('needed'))).toEqual(new Set([pending.purchaseId, late.purchaseId]));
    // An order from before the reinstall that is read only now is never matched later, so that is said at once.
    await recorded(unmatched.purchaseId, 0);
    expect(new Set(await reinstalled('unavailable'))).toEqual(new Set([erased.purchaseId, unmatched.purchaseId]));
    await sql`UPDATE installation_generations SET activated_at=activated_at-interval '73 hours',deactivated_at=deactivated_at-interval '73 hours' WHERE shop_id=${fixture.shopId} AND generation=1`.execute(
      db,
    );
    expect(await reinstalled('unavailable')).toEqual(expect.arrayContaining([pending.purchaseId, erased.purchaseId]));
    expect(await reinstalled('needed')).toEqual([]);
  });
  it('asks no artwork for a design whose units were all refunded, unless the order is under review', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: fixture.generation, kind: 'merchant' as const };
    const variants = fixture.quote.economics.lines.map(({ variantId, quantity }) => ({ variantId, quantity }));
    input.bindings = input.bindings.map((binding) => {
      const designPayload = structuredClone(binding.designPayload) as {
        request: { groups: { group: Record<string, unknown> }[] };
      };
      for (const { group } of designPayload.request.groups) group.variants = variants;
      return { ...binding, designPayload };
    });
    represented(input);
    const listed = async () =>
      Promise.all(
        (['needed', 'complete'] as const).map(async (artwork) => (await repo.list(scope, { artwork })).length),
      );
    const observe = (minute: number, refunded: string | null, exception: string | null = null) => {
      const at = new Date(Date.parse(input.order.observedAt) + minute * 60_000).toISOString();
      input.order = {
        ...input.order,
        updatedAt: at,
        observedAt: at,
        refunds: [
          ...input.order.refunds,
          ...(refunded
            ? [
                {
                  refundId: `gid://shopify/Refund/${minute}${input.order.orderId.split('/').at(-1)}`,
                  occurredAt: at,
                  currency: input.order.currency,
                  amountMinor: '1000',
                  lines: [{ lineId: refunded, quantity: 1, amountMinor: '1000' }],
                },
              ]
            : []),
        ],
      };
      return repo.reconcile({ ...input, exception });
    };
    await repo.reconcile(input);
    expect(await listed()).toEqual([1, 0]);
    await observe(1, 'gid://shopify/LineItem/55');
    expect(await listed(), 'the other unit is still made').toEqual([1, 0]);
    await observe(2, 'gid://shopify/LineItem/56');
    expect(await listed()).toEqual([0, 1]);
    await observe(3, null, 'UNSUPPORTED_ORDER_EDIT');
    expect(await listed()).toEqual([1, 0]);
    await observe(4, null, 'INVALID_PAYMENT_TIME');
    expect(await listed(), 'an older payment verdict is no review').toEqual([0, 1]);
  });
  /** One bound order whose customer still owes the logo, read once a day from 14 October on. */
  async function awaitingLogo() {
    const { input } = await bound(),
      repo = createPurchaseRepository(db);
    let day = 14;
    const read = async (financialStatus: string, firstPaidAt: string | null, exception: string | null = null) => {
      const at = `2026-10-${day++}T10:00:00.000Z`;
      const purchase = requirePurchase(
        await repo.reconcile({
          ...input,
          exception,
          firstPaidAt,
          order: { ...input.order, financialStatus, updatedAt: at, observedAt: at },
        }),
      );
      const emails =
        await sql`SELECT 1 FROM customer_artwork_notifications WHERE purchase_id=${purchase.purchaseId}::uuid`.execute(
          db,
        );
      return {
        exception: purchase.observations[0]?.exception,
        firstPaidAt: purchase.firstPaidAt,
        emails: emails.rows.length,
      };
    };
    return read;
  }
  it('plans one missing-logo email when an order is first read as paid, however often it is read again', async () => {
    const paidAt = '2026-10-13T10:00:00.000Z';
    const later = '2026-10-16T10:00:00.000Z';
    const once = { exception: null, firstPaidAt: paidAt, emails: 1 };
    const none = { firstPaidAt: null, emails: 0 };
    const atOnce = await awaitingLogo();
    expect(await atOnce('PAID', paidAt)).toEqual(once);
    expect(await atOnce('PAID', later)).toEqual(once);
    expect(await atOnce('REFUNDED', null)).toEqual(once);

    // An odd payment on an order not paid yet, as once stored, takes nothing from its later payment.
    const byParts = await awaitingLogo();
    expect(await byParts('PARTIALLY_PAID', null, 'INVALID_PAYMENT_TIME')).toEqual({ exception: null, ...none });
    expect(await byParts('PAID', paidAt)).toEqual(once);
    expect(await byParts('PAID', later)).toEqual(once);

    // Nor does a read of the paid order that could not verify it.
    const refused = await awaitingLogo();
    const code = 'CHECKOUT_ENFORCEMENT_UNVERIFIED';
    expect(await refused('PAID', paidAt, code)).toEqual({ exception: code, ...none });
    expect(await refused('PAID', paidAt)).toEqual(once);
    expect(await refused('PAID', later)).toEqual(once);
  });
  it('opens an order flagged for its payments before without a review, and never emails its customer late', async () => {
    const clean = { exception: null, firstPaidAt: null, emails: 0 };
    for (const stored of [
      // A free order without payments had no paid time and no verdict either.
      null,
      'PAYMENT_TIME_UNAVAILABLE',
      'PAYMENT_SEQUENCE_AMBIGUOUS',
      'INVALID_PAYMENT_FACT',
      'INVALID_PAYMENT_TIME',
      'PAYMENT_HISTORY_INCOMPLETE',
      'PAYMENT_FACT_UNVERIFIED',
      'INVALID_PROVIDER_MONEY',
    ]) {
      const read = await awaitingLogo();
      expect(await read('PAID', null, stored), `${stored}`).toEqual(clean);
      expect(await read('PAID', '2026-10-13T10:00:00.000Z'), `${stored}, changed in Shopify`).toEqual(clean);
      expect(await read('PAID', '2026-10-13T10:00:00.000Z'), `${stored}, changed again`).toEqual(clean);
    }
    const read = await awaitingLogo();
    expect(await read('PAID', null, 'INVALID_PROVIDER_TIME')).toEqual({ ...clean, exception: 'INVALID_PROVIDER_TIME' });
  });
  it('keeps an earlier installation’s binding when a reinstall re-reads the order, but still flags edits, lost markers and unbound orders (#818)', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db);
    // Generation 1 was active when these orders were created and bound them.
    await sql`UPDATE installation_generations SET activated_at='2026-09-01T00:00:00Z' WHERE shop_id=${fixture.shopId}`.execute(
      db,
    );
    const number = input.order.orderId.split('/').at(-1);
    const orders = ['1', '2', '3', '4', '5', '6', '7', '8'].map((prefix) => ({
      ...input,
      order: { ...input.order, orderId: `gid://shopify/Order/${prefix}${number}` },
    }));
    // Not paid yet when generation 1 last read them.
    for (const { order } of orders) order.financialStatus = 'PENDING';
    const [clean, edited, stripped, refunded, erased, unbound, sameGeneration, otherCode] = orders as [
      PurchaseObservation,
      PurchaseObservation,
      PurchaseObservation,
      PurchaseObservation,
      PurchaseObservation,
      PurchaseObservation,
      PurchaseObservation,
      PurchaseObservation,
    ];
    const original = new Map<string, Awaited<ReturnType<typeof requirePurchase>>>();
    for (const observation of [clean, edited, stripped, refunded, erased, sameGeneration, otherCode])
      original.set(observation.order.orderId, requirePurchase(await repo.reconcile(observation)));
    for (const purchase of original.values()) {
      expect(purchase.bindings).toHaveLength(1);
      expect(purchase.observations[0]?.exception).toBeNull();
      expect(purchase.firstPaidAt).toBeNull();
    }
    // The installation that bound an order still flags its own admission refusal on a re-read.
    const refused = requirePurchase(
      await repo.reconcile({
        ...sameGeneration,
        bindings: [],
        exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED',
        firstPaidAt: '2026-10-13T10:00:00.000Z',
        order: {
          ...sameGeneration.order,
          updatedAt: '2026-10-14T10:00:00.000Z',
          observedAt: '2026-10-14T10:01:00.000Z',
        },
      }),
    );
    expect(refused.bindings).toHaveLength(1);
    expect(refused.observations[0]?.exception).toBe('CHECKOUT_ENFORCEMENT_UNVERIFIED');
    expect(refused.firstPaidAt).toBeNull();
    const generation = await db
      .transaction()
      .execute((tx) => createTenantRepository(tx).startInstallation(tx, fixture.shopId));
    // Generation 2 re-reads each order after Shopify updated it. It never admits generation 1's offer.
    type Change = Partial<Omit<PurchaseObservation, 'order'>> & { order?: Partial<PurchaseObservation['order']> };
    const reread = (observation: PurchaseObservation, { order, ...change }: Change = {}) =>
      repo.reconcile({
        ...observation,
        bindings: [],
        exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED',
        firstPaidAt: null,
        ...change,
        order: {
          ...observation.order,
          installationGeneration: generation,
          updatedAt: '2026-10-14T10:00:00.000Z',
          observedAt: '2026-10-14T10:01:00.000Z',
          ...order,
        },
      });
    const kept = async (observation: PurchaseObservation, change: Change = {}) => {
      const result = requirePurchase(await reread(observation, change));
      const before = original.get(observation.order.orderId);
      expect(result.purchaseId).toBe(before?.purchaseId);
      expect(result.installationGeneration).toBe('1');
      expect(result.bindings.map(({ economics }) => economics)).toEqual(before?.bindings.map((b) => b.economics));
      expect(result.observations).toHaveLength(2);
      return result;
    };

    const verified = await kept(clean, { firstPaidAt: '2026-10-13T10:00:00.000Z' });
    expect(verified.observations[0]?.exception).toBeNull();
    // The paid fact records Shopify's payment only: no customer notice or usage for an earlier installation.
    expect(verified.firstPaidAt).toBe('2026-10-13T10:00:00.000Z');
    for (const table of ['customer_artwork_notifications', 'm9_order_usage'])
      expect(
        (await sql`SELECT 1 FROM ${sql.table(table)} WHERE purchase_id=${verified.purchaseId}::uuid`.execute(db)).rows,
      ).toEqual([]);

    // Only an admission refusal is kept: any other verification failure on the re-read stays flagged.
    const origin = await kept(otherCode, {
      exception: 'CHECKOUT_ORIGIN_UNVERIFIED',
      firstPaidAt: '2026-10-13T10:00:00.000Z',
    });
    expect(origin.observations[0]?.exception).toBe('CHECKOUT_ORIGIN_UNVERIFIED');
    expect(origin.firstPaidAt).toBeNull();

    const changed = await kept(edited, {
      order: {
        lines: edited.order.lines.map((line, index) => (index ? line : { ...line, quantity: 2, currentQuantity: 2 })),
      },
    });
    expect(changed.observations[0]?.exception).toBe('UNSUPPORTED_ORDER_EDIT');

    // Without markers verification finds nothing to bind and raises no exception of its own.
    const unmarked = await kept(stripped, {
      exception: null,
      order: {
        lines: stripped.order.lines.map((line) => ({ ...line, attributes: [] })),
      },
    });
    expect(unmarked.observations[0]?.exception).toBe('CUSTOMIZATION_MARKERS_MISSING');

    const refund = {
      refundId: `gid://shopify/Refund/${number}`,
      occurredAt: '2026-10-14T09:00:00.000Z',
      currency: 'EUR',
      amountMinor: '9100',
      lines: [],
    };
    const cancelled = await kept(refunded, {
      order: {
        cancelledAt: '2026-10-14T09:00:00.000Z',
        financialStatus: 'REFUNDED',
        refunds: [refund],
      },
    });
    expect(cancelled.observations[0]).toMatchObject({
      exception: null,
      cancelledAt: '2026-10-14T09:00:00.000Z',
      financialStatus: 'REFUNDED',
    });
    expect(cancelled.refunds).toEqual([refund]);

    await sql`UPDATE purchase_design_payloads SET payload=NULL,erased_at=clock_timestamp() WHERE purchase_id=${original.get(erased.order.orderId)?.purchaseId}::uuid`.execute(
      db,
    );
    expect((await kept(erased)).observations[0]?.exception).toBeNull();

    // An order generation 1 never bound stays unverified: generation 2 cannot vouch for its checkout.
    const never = requirePurchase(await reread(unbound));
    expect(never.installationGeneration).toBe('1');
    expect(never.bindings).toEqual([]);
    expect(never.observations[0]?.exception).toBe('CHECKOUT_ENFORCEMENT_UNVERIFIED');

    // After a shop erasure of generation 1, its orders are not stored again.
    const inbox = randomUUID();
    await sql`INSERT INTO inbox_messages(id,source,payload,payload_sha256,received_at,collected_at,retention_class,purge_after) VALUES(${inbox}::uuid,'synthetic','synthetic'::bytea,encode(sha256('synthetic'::bytea),'hex'),clock_timestamp(),clock_timestamp(),'synthetic',clock_timestamp()+interval '1 day')`.execute(
      db,
    );
    await sql`INSERT INTO customer_privacy_receipts(inbox_id,shop_id,raw_body_sha256,operation,requested_order_count,matched_purchase_count) VALUES(${inbox}::uuid,${fixture.shopId},${'c'.repeat(64)},'SHOP_ERASURE_STAGED',0,0)`.execute(
      db,
    );
    await sql`INSERT INTO shop_privacy_fences(shop_id,installation_generation,source_inbox_id) VALUES(${fixture.shopId},1,${inbox}::uuid)`.execute(
      db,
    );
    expect(
      await reread(clean, { order: { updatedAt: '2026-10-15T10:00:00.000Z', observedAt: '2026-10-15T10:01:00.000Z' } }),
    ).toEqual({ kind: 'not_customized' });
  });
  it('an edited order keeps its recorded lines and stores what each one counts now', async () => {
    const { input, fixture } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    // One design without artwork that holds every ordered unit.
    const design = {
      group: {
        productId: fixture.productId,
        configRevisionId: fixture.revisionId,
        variants: input.order.lines.map(({ variantId, quantity }) => ({ variantId: variantId!, quantity })),
        design: { placements: [{ placementId: 'front', artwork: { kind: 'deferred', intentId: 'front' } }] },
      },
    };
    input.bindings = input.bindings.map((binding) => ({
      ...binding,
      designPayload: { ...(binding.designPayload as Record<string, unknown>), request: { groups: [design] } },
    }));
    const original = requirePurchase(await repo.reconcile(input));
    const edit = async (minute: number, current: number, change: Partial<PurchaseObservation['order']> = {}) => {
      const at = `2026-10-14T10:${String(minute).padStart(2, '0')}:00.000Z`;
      return requirePurchase(
        await repo.reconcile({
          ...input,
          firstPaidAt: null,
          order: {
            ...input.order,
            edited: true,
            updatedAt: at,
            observedAt: at,
            lines: input.order.lines.map((line) => ({ ...line, currentQuantity: current })),
            ...change,
          },
        }),
      );
    };
    const counts = (current: number) => Object.fromEntries(input.order.lines.map(({ lineId }) => [lineId, current]));
    const removed = await edit(1, 0);
    expect(removed.observations[0]).toMatchObject({ exception: 'ORDER_EDITED', currentQuantities: counts(0) });
    expect(removed.bindings).toEqual(original.bindings);
    // Nothing is left to make, so the list asks for no artwork; it does once a unit is back.
    const listed = async (artwork: 'needed' | 'complete') =>
      (await repo.list(scope, { artwork })).some((row) => row?.purchaseId === original.purchaseId);
    expect([await listed('needed'), await listed('complete')]).toEqual([false, true]);
    const again = await edit(2, 1);
    expect(again.observations[0]).toMatchObject({ exception: 'ORDER_EDITED', currentQuantities: counts(1) });
    expect([await listed('needed'), await listed('complete')]).toEqual([true, false]);
    // The migration can be rolled back and applied again while such reads are stored.
    const [up = '', down = ''] = (
      await readFile(new URL('../migrations/20261224000300_edited_order_quantities.sql', import.meta.url), 'utf8')
    ).split('-- migrate:down');
    const undo = new Error('undo');
    await expect(
      db.transaction().execute(async (tx) => {
        for (const statements of [down, up]) await sql.raw(statements).execute(tx);
        throw undo;
      }),
    ).rejects.toBe(undo);
    const lost = await edit(3, 1, { lines: input.order.lines.slice(1) });
    expect(lost.observations[0]?.exception).toBe('UNSUPPORTED_ORDER_EDIT');
    expect(lost.observations[0]).not.toHaveProperty('currentQuantities');

    const { input: late } = await bound();
    const first = requirePurchase(
      await repo.reconcile({ ...late, firstPaidAt: null, order: { ...late.order, edited: true } }),
    );
    expect(first.observations[0]?.exception).toBe('UNSUPPORTED_ORDER_EDIT');
    expect(first.bindings).toEqual([]);
  });
  it('a subset order needs artwork only for ordered designs and keeps signed design indices', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    const binding = input.bindings[0];
    if (!binding) throw new Error('missing binding');
    const design = (variantId: string, placementId: string) => ({
      group: {
        productId: fixture.productId,
        configRevisionId: fixture.revisionId,
        variants: [{ variantId, quantity: 1 }],
        design: { placements: [{ placementId, artwork: { kind: 'deferred', intentId: placementId } }] },
      },
    });
    // Two signed designs; the v3 order contains only design 1 (economics line 1) at a new quantity.
    input.bindings = [
      {
        ...binding,
        lines: [
          {
            orderLineId: 'gid://shopify/LineItem/56',
            lineIndex: 1,
            productId: fixture.productId,
            variantId: '2',
            quantity: 3,
            unitPriceMinor: '1000',
          },
        ],
        designPayload: {
          ...(binding.designPayload as Record<string, unknown>),
          request: { groups: [design('1', 'front'), design('2', 'back')] },
        },
      },
    ];
    represented(input);
    const purchase = requirePurchase(await repo.reconcile(input));
    if ('kind' in purchase) throw new Error('missing customized purchase');
    expect(purchase.bindings[0]?.lines.map((line) => [line.lineIndex, line.quantity])).toEqual([[1, 3]]);
    expect(purchase.artworkState).toBe('PENDING_ARTWORK');
    const usable = await asset(fixture.shopId, 'merchant', now);
    const attach = (groupIndex: number, placementId: string, expectedVersion: number) =>
      repo.appendArtwork(scope, {
        purchaseId: purchase.purchaseId,
        expectedVersion,
        groupIndex,
        placementId,
        assetId: usable,
        ownerHash: 'b'.repeat(64),
      });
    // The unordered design (signed index 0) is not production work: no attachment slot.
    await expect(attach(0, 'front', 0)).rejects.toMatchObject({ code: 'EXPIRED' });
    const attached = await attach(1, 'back', 0);
    expect(attached.artworkState).toBe('READY');
    expect(attached.artworkEvents[0]?.groupIndex).toBe(1);
    const complete = await repo.list(scope, { artwork: 'complete' });
    expect(complete.map((p) => p?.purchaseId)).toContain(purchase.purchaseId);
  });
  // Spec §10.4: 7 days is for unfinished work; a recorded order keeps its production detail until six
  // calendar months after collection (less a 2-day time-zone margin), never longer.
  async function retention(purchaseId: string, assetIds: string[]) {
    const payload = (
      await sql<{
        expires_at: Date;
        deadline: Date;
        max: Date;
      }>`SELECT expires_at,public.purchased_retention_deadline(collected_at) AS deadline,collected_at+interval '6 months' AS max FROM purchase_design_payloads WHERE purchase_id=${purchaseId}::uuid`.execute(
        db,
      )
    ).rows[0]!;
    const assets = (
      await sql<{
        asset_id: string;
        expires_at: Date;
        deadline: Date;
        week: Date;
      }>`SELECT asset_id::text,expires_at,least(public.purchased_retention_deadline(collected_at),${payload.expires_at}::timestamptz) AS deadline,collected_at+interval '7 days' AS week FROM artwork_assets WHERE asset_id=ANY(${assetIds}::uuid[])`.execute(
        db,
      )
    ).rows;
    return { payload, assets: Object.fromEntries(assets.map((a) => [a.asset_id, a])) };
  }
  function referencing(input: PurchaseObservation, assetId: string) {
    const payload = input.bindings[0]!.designPayload as {
      request: { groups: { group: { design: { placements: { artwork: unknown }[] } } }[] };
    };
    payload.request.groups[0]!.group.design.placements[0]!.artwork = { kind: 'revision', revisionId: assetId };
  }
  it('keeps a recorded unpaid order’s artwork and design six calendar months; unreferenced uploads keep 7 days', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      store = createArtworkRepository(pool);
    try {
      input.order.financialStatus = 'PENDING';
      const used = await asset(fixture.shopId, 'guest', now),
        draft = await asset(fixture.shopId, 'guest', now);
      referencing(input, used);
      const p = requirePurchase(await repo.reconcile(input));
      expect(p.firstPaidAt).toBeNull();
      const { payload, assets } = await retention(p.purchaseId, [used, draft]);
      expect(payload.expires_at).toEqual(payload.deadline);
      expect(+payload.expires_at).toBeLessThanOrEqual(+payload.max);
      expect(+payload.expires_at).toBeGreaterThan(+now + 170 * 86400000);
      expect(p.bindings[0]?.payloadExpiresAt).toBe(payload.expires_at.toISOString());
      expect(assets[used]?.expires_at).toEqual(assets[used]?.deadline);
      expect(+assets[draft]!.expires_at).toBeLessThanOrEqual(+assets[draft]!.week);
      // The inspector's retention sweep, eight days on: the abandoned upload goes, the order's stays.
      const later = new Date(+now + 8 * 86400000);
      expect(await store.markDeleting(used, later)).toBeNull();
      expect((await store.markDeleting(draft, later))?.assetId).toBe(draft);
      await repo.cleanupDue(1000);
      const kept = await repo.get(input.order, p.purchaseId);
      expect(kept?.bindings[0]?.designPayload).not.toBeNull();
      expect(kept?.artworkState).toBe('READY');
    } finally {
      await pool.end();
    }
  });
  it('extends merchant replacement artwork with its attachment, never past the order’s design', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    const p = requirePurchase(await repo.reconcile(input));
    const replacement = await asset(fixture.shopId, 'merchant', now);
    const attached = await repo.appendArtwork(scope, {
      purchaseId: p.purchaseId,
      expectedVersion: 0,
      groupIndex: 0,
      placementId: 'front',
      assetId: replacement,
      ownerHash: 'b'.repeat(64),
    });
    const { payload, assets } = await retention(p.purchaseId, [replacement]);
    expect(assets[replacement]?.expires_at).toEqual(assets[replacement]?.deadline);
    expect(+assets[replacement]!.expires_at).toBeLessThanOrEqual(+payload.expires_at);
    expect(attached.artworkEvents[0]?.expiresAt).toBe(assets[replacement]?.expires_at.toISOString());
  });
  it('backfills already-recorded orders once and guards every deadline against other changes', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db);
    const used = await asset(fixture.shopId, 'guest', now);
    referencing(input, used);
    const p = requirePurchase(await repo.reconcile(input));
    const extended = await retention(p.purchaseId, [used]);
    // Rewind to the pre-migration state: recorded with the session's 7-day deadlines.
    await db.transaction().execute(async (tx) => {
      await sql`ALTER TABLE artwork_assets DISABLE TRIGGER artwork_identity_guard`.execute(tx);
      await sql`ALTER TABLE purchase_design_payloads DISABLE TRIGGER purchase_payload_guard`.execute(tx);
      await sql`UPDATE artwork_assets SET expires_at=collected_at+interval '7 days' WHERE asset_id=${used}::uuid`.execute(
        tx,
      );
      await sql`UPDATE purchase_design_payloads SET expires_at=collected_at+interval '7 days' WHERE purchase_id=${p.purchaseId}::uuid`.execute(
        tx,
      );
      await sql`ALTER TABLE purchase_design_payloads ENABLE TRIGGER purchase_payload_guard`.execute(tx);
      await sql`ALTER TABLE artwork_assets ENABLE TRIGGER artwork_identity_guard`.execute(tx);
    });
    const backfill = async () =>
      (
        await sql<{
          changed: number;
        }>`SELECT public.retain_purchased_detail(${p.purchaseId}::uuid) AS changed`.execute(db)
      ).rows[0]?.changed;
    expect(await backfill()).toBe(2);
    expect(await backfill()).toBe(0);
    expect(await retention(p.purchaseId, [used])).toEqual(extended);
    // No writer can shorten a deadline or pass the six-month CHECK; new uploads start at 7 days at most.
    await expect(
      sql`UPDATE artwork_assets SET expires_at=expires_at-interval '1 day' WHERE asset_id=${used}::uuid`.execute(db),
    ).rejects.toThrow(/immutable/);
    await expect(
      sql`UPDATE purchase_design_payloads SET expires_at=collected_at+interval '6 months 1 day' WHERE purchase_id=${p.purchaseId}::uuid`.execute(
        db,
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`UPDATE artwork_assets SET expires_at=collected_at+interval '6 months 1 day' WHERE asset_id=${used}::uuid`.execute(
        db,
      ),
    ).rejects.toThrow(/check constraint/);
    const late = randomUUID();
    await expect(
      sql`INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,owner_kind,declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at) VALUES(${late}::uuid,${fixture.shopId},1,${'a'.repeat(64)},'guest','image/png',10,'UPLOADING',${`q/${late}`},${`o/${late}`},${`p/${late}`},clock_timestamp(),clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '8 days')`.execute(
        db,
      ),
    ).rejects.toThrow(/at most 7 days/);
  });
  it('attaches one artwork to two orders concurrently without a deadlock', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    const p = requirePurchase(await repo.reconcile(input));
    const shared = await asset(fixture.shopId, 'merchant', now);
    // Another attachment of the same artwork: it has read the asset and is about to extend it.
    const pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM artwork_assets WHERE asset_id=$1 FOR SHARE', [shared]);
      const attach = repo.appendArtwork(scope, {
        purchaseId: p.purchaseId,
        expectedVersion: 0,
        groupIndex: 0,
        placementId: 'front',
        assetId: shared,
        ownerHash: 'b'.repeat(64),
      });
      const settled = attach.then(
        () => 'committed',
        (error: unknown) => String((error as { code?: string }).code ?? error),
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      // A shared read before the extension would make these two wait on each other (40P01).
      await other.query('UPDATE artwork_assets SET updated_at=clock_timestamp() WHERE asset_id=$1', [shared]);
      await other.query('COMMIT');
      expect(await settled).toBe('committed');
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      other.release();
      await pool.end();
    }
  });
  it('an order recorded 80 days after the design was added to the cart keeps its artwork', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db),
      pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      store = createArtworkRepository(pool);
    try {
      // Uploaded and collected 6.5 days ago; accepted now, so its 7-day deadline is 12 hours away.
      const collected = new Date(+now - 6.5 * 86400000),
        art = await asset(fixture.shopId, 'guest', collected);
      referencing(input, art);
      const request = (input.bindings[0]!.designPayload as { request: unknown }).request;
      await sql`INSERT INTO purchase_offer_payloads VALUES(${fixture.shopId},1,${fixture.quote.quoteId}::uuid,${collected},${new Date(+collected + 7 * 86400000)},${JSON.stringify(request)}::jsonb,NULL)`.execute(
        db,
      );
      const offer = (
        await sql<{
          expires_at: Date;
          asset_until: Date;
        }>`SELECT o.expires_at,a.expires_at AS asset_until FROM purchase_offer_payloads o,artwork_assets a WHERE o.quote_id=${fixture.quote.quoteId}::uuid AND a.asset_id=${art}::uuid`.execute(
          db,
        )
      ).rows[0]!;
      expect(+offer.expires_at).toBeGreaterThan(+now + 89 * 86400000);
      expect(+offer.expires_at).toBeLessThan(+now + 91 * 86400000);
      expect(offer.asset_until).toEqual(offer.expires_at);
      // Not ordered yet: the inspector leaves it alone until the 90 days are over.
      expect(await store.markDeleting(art, new Date(+now + 80 * 86400000))).toBeNull();
      // Staff approve the draft 80 days later.
      const binding = input.bindings[0]!;
      binding.payloadCollectedAt = collected.toISOString();
      binding.payloadExpiresAt = offer.expires_at.toISOString();
      (binding.designPayload as { collectedAt: string }).collectedAt = collected.toISOString();
      input.order.observedAt = new Date(+now + 80 * 86400000).toISOString();
      const p = requirePurchase(await repo.reconcile(input));
      expect(p.bindings[0]?.designPayload).not.toBeNull();
      const { payload, assets } = await retention(p.purchaseId, [art]);
      expect(payload.expires_at).toEqual(payload.deadline);
      expect(assets[art]?.expires_at).toEqual(assets[art]?.deadline);
      expect(await store.markDeleting(art, new Date(+now + 30 * 86400000))).toBeNull();
    } finally {
      await pool.end();
    }
  });
  it('a design in a cart that is never ordered loses its artwork after 90 days', async () => {
    const fixture = await purchaseFixture(db),
      now = new Date(),
      pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      store = createArtworkRepository(pool);
    try {
      const collected = new Date(+now - 6.5 * 86400000),
        art = await asset(fixture.shopId, 'guest', collected),
        fresh = await asset(fixture.shopId, 'guest', now);
      const request = {
        groups: [art, fresh].map((revisionId) => ({
          group: { design: { placements: [{ artwork: { kind: 'revision', revisionId } }] } },
        })),
      };
      await sql`INSERT INTO purchase_offer_payloads VALUES(${fixture.shopId},1,${fixture.quote.quoteId}::uuid,${collected},${new Date(+collected + 7 * 86400000)},${JSON.stringify(request)}::jsonb,NULL)`.execute(
        db,
      );
      const until = (
        await sql<{
          asset_id: string;
          expires_at: Date;
        }>`SELECT asset_id::text,expires_at FROM artwork_assets WHERE asset_id IN (${art}::uuid,${fresh}::uuid)`.execute(
          db,
        )
      ).rows;
      const graceEnd = until.find((r) => r.asset_id === art)!.expires_at;
      expect(+graceEnd).toBeGreaterThan(+now + 89 * 86400000);
      expect(+graceEnd).toBeLessThan(+now + 91 * 86400000);
      expect(until.find((r) => r.asset_id === fresh)!.expires_at).toEqual(graceEnd);
      // An upload that never reached a cart keeps its 7 days.
      const loose = await asset(fixture.shopId, 'guest', now);
      expect((await store.markDeleting(loose, new Date(+now + 7 * 86400000 + 1000)))?.assetId).toBe(loose);
      expect(await store.markDeleting(art, new Date(+graceEnd - 1000))).toBeNull();
      expect((await store.markDeleting(art, new Date(+graceEnd + 1000)))?.assetId).toBe(art);
    } finally {
      await pool.end();
    }
  });
  it('runtime roles cannot move a deadline or call the retention functions', async () => {
    const { input, fixture, now } = await bound(),
      repo = createPurchaseRepository(db);
    const used = await asset(fixture.shopId, 'guest', now);
    referencing(input, used);
    const p = requirePurchase(await repo.reconcile(input));
    const pool = new Pool({ connectionString: process.env.DATABASE_URL }),
      client = await pool.connect(),
      role = `retention_probe_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const refused = async (statement: string, pattern: RegExp) => {
      await client.query('SAVEPOINT probe');
      await expect(client.query(statement)).rejects.toThrow(pattern);
      await client.query('ROLLBACK TO SAVEPOINT probe');
    };
    try {
      // Created, granted and dropped inside one rolled-back transaction.
      await client.query('BEGIN');
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(
        `GRANT USAGE ON SCHEMA public TO ${role}; GRANT SELECT,UPDATE ON artwork_assets,purchase_design_payloads,purchase_artwork_events,purchase_offer_payloads TO ${role}`,
      );
      await client.query(`SET LOCAL ROLE ${role}`);
      await refused(
        `UPDATE artwork_assets SET expires_at=expires_at+interval '1 day' WHERE asset_id='${used}'`,
        /retention deadline are immutable/,
      );
      await refused(
        `UPDATE purchase_design_payloads SET expires_at=expires_at+interval '1 day' WHERE purchase_id='${p.purchaseId}'`,
        /erasure tombstone/,
      );
      await refused(`SELECT public.retain_purchased_detail('${p.purchaseId}')`, /permission denied/);
      await refused(
        `SELECT public.retain_accepted_offer('${fixture.shopId}',1,'${fixture.quote.quoteId}',clock_timestamp())`,
        /permission denied/,
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });
  it('a month-end deadline still erases in any session time zone', async () => {
    const fixture = await purchaseFixture(db),
      purchaseId = randomUUID();
    // A UTC day whose next day clamps to the same day six months on (e.g. 30 Aug -> 28 Feb).
    const days = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const today = new Date();
    let collected = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 2, 23));
    while (
      !(
        collected.getUTCDate() >= days(collected.getUTCFullYear(), collected.getUTCMonth() + 6) &&
        collected.getUTCDate() < days(collected.getUTCFullYear(), collected.getUTCMonth())
      )
    )
      collected = new Date(+collected - 86400000);
    await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor) VALUES(${purchaseId}::uuid,${fixture.shopId},1,${`gid://shopify/Order/${BigInt(`0x${purchaseId.replaceAll('-', '').slice(0, 12)}`)}`},clock_timestamp(),'USD',2001)`.execute(
      db,
    );
    await sql`INSERT INTO purchase_bindings VALUES(${fixture.shopId},1,${purchaseId}::uuid,${fixture.quote.quoteId}::uuid,${fixture.authorization.setId}::uuid,'{}'::jsonb)`.execute(
      db,
    );
    await sql`INSERT INTO purchase_design_payloads VALUES(${fixture.shopId},1,${purchaseId}::uuid,${fixture.authorization.setId}::uuid,${collected},clock_timestamp()+interval '1 day','{"request":{"groups":[]}}'::jsonb,NULL)`.execute(
      db,
    );
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL TimeZone='Pacific/Kiritimati'`.execute(tx);
      const bound = (
        await sql<{
          local: Date;
          utc: Date;
          kept: Date;
        }>`SELECT collected_at+interval '6 months' AS local,(collected_at AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC' AS utc,expires_at AS kept FROM purchase_design_payloads WHERE purchase_id=${purchaseId}::uuid`.execute(
          tx,
        )
      ).rows[0]!;
      // This zone's CHECK bound is a day short of the UTC calendar date; the margin keeps erasure valid.
      expect(+bound.local).toBeLessThan(+bound.utc);
      expect(+bound.kept).toBeLessThanOrEqual(+bound.local);
      await sql`UPDATE purchase_design_payloads SET payload=NULL,erased_at=clock_timestamp() WHERE purchase_id=${purchaseId}::uuid`.execute(
        tx,
      );
    });
  });
  /** Runs `work` on its own connection and returns every statement it sent, as verb, first table and lock. */
  async function statementsOf(work: (repo: ReturnType<typeof createPurchaseRepository>) => Promise<unknown>) {
    const sent: string[] = [];
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    pool.on('connect', (client) => {
      const query = client.query.bind(client);
      client.query = ((...args: unknown[]) => {
        const input = args[0] as string | { text: string };
        sent.push((typeof input === 'string' ? input : input.text).replace(/\s+/g, ' ').trim());
        return Reflect.apply(query, client, args);
      }) as typeof client.query;
    });
    const own = createDatabase(pool);
    try {
      await work(createPurchaseRepository(own));
    } finally {
      await own.destroy();
    }
    // The connection's own setup (createDatabase) is not the work's.
    return sent
      .filter((text) => text !== 'SET jit=off')
      .map((text) => {
        if (/pg_advisory_xact_lock/.test(text)) return 'lock order';
        const outer = text.replace(/(?:EXISTS|ARRAY)\(SELECT [^()]*\)/g, '');
        const table = /(?:FROM|INTO|UPDATE)\s+(?:public\.)?(\w+)/i.exec(outer)?.[1];
        const lock = /FOR (UPDATE|SHARE)\b/.exec(text)?.[0];
        return [text.split(' ')[0]!.toLowerCase(), table, lock?.toLowerCase()].filter(Boolean).join(' ');
      });
  }
  /** Read back of the recorded purchase after the commit. */
  const READ_BACK = [
    'select shops',
    'select purchase_orders',
    'select purchase_observations',
    'select purchase_paid_facts',
    'select purchase_refund_facts',
    'select purchase_bindings',
    'select purchase_lines',
    'select purchase_artwork_events',
  ];
  const LOCKED = ['begin', 'select shops for share', 'lock order', 'select purchase_orders for update'];
  it('reconcile sends the same statements in the same lock order for every outcome', async () => {
    const { input, fixture } = await bound();
    await installedSince(fixture.shopId, '2026-09-01T00:00:00Z');
    input.firstPaidAt = '2026-10-13T10:00:00.000Z';
    input.order.refunds = [
      {
        refundId: `gid://shopify/Refund/${BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`)}`,
        occurredAt: '2026-10-13T10:00:30.000Z',
        currency: 'EUR',
        amountMinor: '100',
        lines: [],
      },
    ];
    const numeric = input.order.orderId.split('/').at(-1);
    const order = (prefix: string, change: Partial<PurchaseObservation['order']> = {}) => ({
      ...input.order,
      orderId: `gid://shopify/Order/${prefix}${numeric}`,
      refunds: [],
      ...change,
    });

    // An ordinary order ends before the installation and erasure reads.
    expect(
      await statementsOf((repo) =>
        repo.reconcile({ order: order('1', { lines: [] }), bindings: [], exception: null, firstPaidAt: null }),
      ),
    ).toEqual([...LOCKED, 'commit']);
    // An order from before the first installation ends before the erasure read.
    expect(
      await statementsOf((repo) =>
        repo.reconcile({
          order: order('2', { createdAt: '2026-08-01T00:00:00.000Z' }),
          bindings: [],
          exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE',
          firstPaidAt: null,
        }),
      ),
    ).toEqual([...LOCKED, 'select installation_generations', 'commit']);

    const toRecord = [...LOCKED, 'select installation_generations', 'select shop_privacy_fences'];
    // A first binding: one binding, two lines, one design payload, the payment and the refund.
    expect(await statementsOf((repo) => repo.reconcile(input))).toEqual([
      ...toRecord,
      'insert purchase_orders',
      'select purchase_bindings',
      'select read_purchase_offer_history',
      'select purchase_offer_payloads',
      'insert purchase_bindings',
      'insert purchase_lines',
      'insert purchase_lines',
      'insert purchase_design_payloads',
      'insert purchase_observations',
      'insert purchase_paid_facts',
      'select purchase_refund_facts',
      'insert purchase_refund_facts',
      'commit',
      ...READ_BACK,
    ]);
    // A re-read compares the stored lines and writes no binding again.
    expect(await statementsOf((repo) => repo.reconcile(input))).toEqual([
      ...toRecord,
      'select purchase_bindings',
      'select purchase_lines',
      'select purchase_observations',
      'insert purchase_observations',
      'select purchase_refund_facts',
      'commit',
      ...READ_BACK,
    ]);
    // An edited order records its exception and no payment.
    expect(
      await statementsOf((repo) => repo.reconcile({ ...input, order: { ...input.order, totalPriceMinor: '9200' } })),
    ).toEqual([
      ...toRecord,
      'select purchase_bindings',
      'select purchase_lines',
      'insert purchase_observations',
      'select purchase_refund_facts',
      'commit',
      ...READ_BACK,
    ]);
    // An unverified order is recorded without a binding or a payment.
    expect(
      await statementsOf((repo) =>
        repo.reconcile({ ...input, order: order('3'), bindings: [], exception: 'INVALID_ORDER_CARRIERS' }),
      ),
    ).toEqual([
      ...toRecord,
      'insert purchase_orders',
      'select purchase_bindings',
      'insert purchase_observations',
      'commit',
      ...READ_BACK,
    ]);
    // A binding whose line the order does not carry rolls back after the stored quote was read.
    expect(
      await statementsOf((repo) =>
        expect(
          repo.reconcile({
            ...input,
            order: order('4', { lines: input.order.lines.map((line) => ({ ...line, quantity: line.quantity + 1 })) }),
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT' }),
      ),
    ).toEqual([
      ...toRecord,
      'insert purchase_orders',
      'select purchase_bindings',
      'select read_purchase_offer_history',
      'rollback',
    ]);
  });
  it('ranks the recorded exception: changed merchandise, then lost markers, then verification', async () => {
    const { input } = await bound(),
      repo = createPurchaseRepository(db);
    const first = requirePurchase(await repo.reconcile(input));
    const binding = input.bindings[0]!;
    const unmarked = input.order.lines.map((line) => ({ ...line, attributes: [] }));
    const firstLine = (change: Partial<PurchaseObservation['order']['lines'][number]>) =>
      input.order.lines.map((line, index) => (index ? line : { ...line, ...change }));
    type Change = Partial<Omit<PurchaseObservation, 'order'>> & { order?: Partial<PurchaseObservation['order']> };
    const cases: [string, Change, string | null][] = [
      ['unchanged', {}, null],
      ['unchanged, without a binding this time', { bindings: [] }, null],
      ['verification refused', { bindings: [], exception: 'REFUSED' }, 'REFUSED'],
      ['total changed', { exception: 'REFUSED', order: { totalPriceMinor: '1' } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['currency changed', { order: { currency: 'USD' } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['markers lost', { bindings: [], order: { lines: unmarked } }, 'CUSTOMIZATION_MARKERS_MISSING'],
      [
        'total changed and markers lost',
        { bindings: [], order: { lines: unmarked, totalPriceMinor: '1' } },
        'CUSTOMIZATION_MARKERS_MISSING',
      ],
      ['every line lost', { bindings: [], order: { lines: [] } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['variant changed', { order: { lines: firstLine({ variantId: '3' }) } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['variant written as a GID', { order: { lines: firstLine({ variantId: 'gid://x/ProductVariant/1' }) } }, null],
      ['variant gone', { order: { lines: firstLine({ variantId: null }) } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['product changed', { order: { lines: firstLine({ productId: null }) } }, null],
      ['quantity changed', { order: { lines: firstLine({ quantity: 2 }) } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['price changed', { order: { lines: firstLine({ originalUnitPriceMinor: '1' }) } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['selling plan added', { order: { lines: firstLine({ sellingPlanId: '1' }) } }, 'UNSUPPORTED_ORDER_EDIT'],
      ['another binding', { bindings: [{ ...binding, authorizationSetId: randomUUID() }] }, 'UNSUPPORTED_ORDER_EDIT'],
      ['a second binding', { bindings: [binding, binding] }, 'UNSUPPORTED_ORDER_EDIT'],
      ['a bound line missing', { bindings: [{ ...binding, lines: binding.lines.slice(1) }] }, 'UNSUPPORTED_ORDER_EDIT'],
    ];
    for (const [index, [label, { order, ...change }, expected]] of cases.entries()) {
      const at = new Date(Date.parse('2026-10-14T00:00:00.000Z') + index * 60000).toISOString();
      const result = requirePurchase(
        await repo.reconcile({
          ...input,
          ...change,
          order: { ...input.order, updatedAt: at, observedAt: at, ...order },
        }),
      );
      expect(result.purchaseId, label).toBe(first.purchaseId);
      expect(result.observations, label).toHaveLength(index + 2);
      expect(result.observations[0]?.exception, label).toBe(expected);
    }
  });
});
