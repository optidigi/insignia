import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPurchaseRepository } from '../src/repositories/purchase.js';
import { createPurchaseCursorRepository } from '../src/repositories/purchase-cursors.js';
import { createTestShop, openTestDatabase } from './support/postgres.js';

describe.runIf(Boolean(process.env.DATABASE_URL))('durable missing-webhook discovery', () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  beforeAll(async () => {
    db = await openTestDatabase();
  });
  afterAll(async () => {
    await db?.destroy();
  });
  it('failed pages preserve the window, completed pagination advances only at terminal page and old generation cannot advance', async () => {
    const { shopId, generation } = await createTestShop(db);
    await sql`INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
    VALUES(${shopId},${generation}::bigint,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`.execute(
      db,
    );
    const repository = createPurchaseCursorRepository(db);
    const claim = (await repository.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)!;
    expect(claim).toBeTruthy();
    expect(claim.cursor).toBeNull();
    expect((await repository.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)).toBeUndefined();
    await repository.failPurchaseDiscovery(claim);
    await sql`UPDATE purchase_reconciliation_cursors SET next_attempt_at=clock_timestamp() WHERE shop_id=${shopId}`.execute(
      db,
    );
    const retry = (await repository.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)!;
    expect(retry.since).toBe(claim.since);
    expect(retry.until).toBe(claim.until);
    expect(retry.claimToken).not.toBe(claim.claimToken);
    await expect(repository.completePurchaseDiscovery({ ...claim, nextCursor: 'next' })).rejects.toThrow(
      'STALE_DISCOVERY_CLAIM',
    );
    await repository.completePurchaseDiscovery({ ...retry, nextCursor: 'next' });
    expect((await repository.claimPurchaseDiscovery(20, [shopId])).some((x) => x.shopId === shopId)).toBe(false);
    const next = (await repository.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)!;
    expect(next.cursor).toBe('next');
    expect(next.since).toBe(claim.since);
    expect(next.until).toBe(claim.until);
    await repository.completePurchaseDiscovery({ ...next, nextCursor: null });
    const state = await sql<{
      watermark: Date;
      window_until: Date | null;
    }>`SELECT watermark,window_until FROM purchase_reconciliation_cursors WHERE shop_id=${shopId}`.execute(db);
    expect(state.rows[0]!.watermark.toISOString()).toBe(claim.until);
    expect(state.rows[0]!.window_until).toBeNull();
    await sql`UPDATE purchase_reconciliation_cursors SET next_attempt_at=clock_timestamp() WHERE shop_id=${shopId}`.execute(
      db,
    );
    const stale = (await repository.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)!;
    await sql`UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=${shopId} AND generation=${generation}::bigint`.execute(
      db,
    );
    await expect(repository.completePurchaseDiscovery({ ...stale, nextCursor: null })).rejects.toThrow(
      'STALE_DISCOVERY_CLAIM',
    );
  });
  it('tells the web whether the first order read of an installation, or a requested one, is still to finish', async () => {
    const { shopId, generation } = await createTestShop(db);
    await sql`INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
    VALUES(${shopId},${generation}::bigint,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`.execute(
      db,
    );
    const activated = (ago: string) =>
      sql`UPDATE installation_generations SET activated_at=clock_timestamp()-${ago}::interval WHERE shop_id=${shopId}`.execute(
        db,
      );
    const cursors = createPurchaseCursorRepository(db);
    const purchases = createPurchaseRepository(db);
    const scope = { shopId, installationGeneration: generation, kind: 'merchant' as const };
    await activated('10 seconds');
    expect(await purchases.firstOrderReadPending(scope)).toBe(true);
    expect(await purchases.reconciliationPending(scope)).toBe(false);
    const claim = (await cursors.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)!;
    expect(await purchases.firstOrderReadPending(scope)).toBe(true);
    expect(await purchases.reconciliationPending(scope)).toBe(true);
    await cursors.completePurchaseDiscovery({ ...claim, nextCursor: null });
    expect(await purchases.firstOrderReadPending(scope)).toBe(false);
    expect(await purchases.reconciliationPending(scope)).toBe(false);
    // A later read that is due is not the first one.
    await activated('6 minutes');
    await sql`UPDATE purchase_reconciliation_cursors SET next_attempt_at=clock_timestamp() WHERE shop_id=${shopId}`.execute(
      db,
    );
    expect(await purchases.firstOrderReadPending(scope)).toBe(false);
    expect(await purchases.reconciliationPending(scope)).toBe(true);
    // A failed read ends the wait too, without a new watermark.
    const read = async () =>
      (
        await sql<{
          watermark: Date;
          last_error_class: string | null;
        }>`SELECT watermark,last_error_class FROM purchase_reconciliation_cursors WHERE shop_id=${shopId}`.execute(db)
      ).rows[0]!;
    const { watermark } = await read();
    const failing = (await cursors.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)!;
    await cursors.failPurchaseDiscovery(failing);
    expect(await read()).toEqual({ watermark, last_error_class: 'PURCHASE_DISCOVERY_UNAVAILABLE' });
    expect(await purchases.reconciliationPending(scope)).toBe(false);
    // A shop whose orders are never read does not say for ever that they are still looked for.
    await sql`DELETE FROM purchase_reconciliation_cursors WHERE shop_id=${shopId}`.execute(db);
    expect(await purchases.firstOrderReadPending(scope)).toBe(true);
    await activated('11 minutes');
    expect(await purchases.firstOrderReadPending(scope)).toBe(false);
  });
  it('records skipped orders only with a completed window, retries them hourly and resolves them', async () => {
    const { shopId, generation } = await createTestShop(db);
    await sql`INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
    VALUES(${shopId},${generation}::bigint,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`.execute(
      db,
    );
    const repository = createPurchaseCursorRepository(db);
    const rows = async () =>
      (
        await sql<{
          order_id: string;
          order_updated_at: Date;
          failure_kind: string;
          resolved: boolean;
        }>`SELECT order_id,order_updated_at,failure_kind,resolved_at IS NOT NULL AS resolved FROM purchase_discovery_skips WHERE shop_id=${shopId} ORDER BY order_id`.execute(
          db,
        )
      ).rows;
    const skip = {
      orderId: 'gid://shopify/Order/1001',
      updatedAt: '2026-10-12T00:00:00.000Z',
      failureKind: 'provider_order_error' as const,
    };
    const claim = (await repository.claimPurchaseDiscovery(20)).find((x) => x.shopId === shopId)!;
    await expect(
      repository.completePurchaseDiscovery({
        ...claim,
        nextCursor: null,
        skipped: [{ ...skip, orderId: 'gid://shopify/Order/0' }],
      }),
    ).rejects.toThrow('INVALID_DISCOVERY_SKIP');
    // A stale claim neither advances the window nor records its skips.
    await expect(
      repository.completePurchaseDiscovery({ ...claim, claimToken: randomUUID(), nextCursor: null, skipped: [skip] }),
    ).rejects.toThrow('STALE_DISCOVERY_CLAIM');
    expect(await rows()).toEqual([]);
    await repository.completePurchaseDiscovery({ ...claim, nextCursor: null, skipped: [skip] });
    expect(await rows()).toEqual([
      {
        order_id: skip.orderId,
        order_updated_at: new Date(skip.updatedAt),
        failure_kind: 'provider_order_error',
        resolved: false,
      },
    ]);
    // Not due until an hour after the skip.
    expect((await repository.claimPurchaseDiscoverySkips(20)).filter((x) => x.shopId === shopId)).toEqual([]);
    await sql`UPDATE purchase_discovery_skips SET skipped_at=skipped_at-interval '2 hours',last_attempt_at=last_attempt_at-interval '2 hours' WHERE shop_id=${shopId}`.execute(
      db,
    );
    const due = (await repository.claimPurchaseDiscoverySkips(20)).filter((x) => x.shopId === shopId);
    expect(due).toEqual([
      { shopId, installationGeneration: generation, orderId: skip.orderId, updatedAt: skip.updatedAt },
    ]);
    // A claimed retry is not handed out again within the hour.
    expect((await repository.claimPurchaseDiscoverySkips(20)).filter((x) => x.shopId === shopId)).toEqual([]);
    // Retries stop a week after the skip; the row stays unresolved for review.
    await sql`UPDATE purchase_discovery_skips SET skipped_at=skipped_at-interval '8 days',last_attempt_at=last_attempt_at-interval '8 days' WHERE shop_id=${shopId}`.execute(
      db,
    );
    expect((await repository.claimPurchaseDiscoverySkips(20)).filter((x) => x.shopId === shopId)).toEqual([]);
    expect((await rows()).map((x) => x.resolved)).toEqual([false]);
    await repository.resolvePurchaseDiscoverySkip(due[0]!);
    expect((await rows()).map((x) => x.resolved)).toEqual([true]);
    // Shop erasure deletes the discovery cursor; its skipped order references go with it.
    await sql`DELETE FROM purchase_reconciliation_cursors WHERE shop_id=${shopId}`.execute(db);
    expect(await rows()).toEqual([]);
    // Leave no claimable shop behind for the shared database's later discovery tests.
    await sql`DELETE FROM shop_credentials WHERE shop_id=${shopId}`.execute(db);
  });
  it('seeds an eligible new shop when an already visited shop has no cursor', async () => {
    const shops = [await createTestShop(db), await createTestShop(db)].sort((a, b) => a.shopId.localeCompare(b.shopId));
    const [visited, eligible] = shops;
    if (!visited || !eligible) throw new Error('Missing test shops');
    for (const { shopId, generation } of shops)
      await sql`INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
        VALUES(${shopId},${generation}::bigint,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`.execute(
        db,
      );
    const claims = await createPurchaseCursorRepository(db).claimPurchaseDiscovery(1, [visited.shopId]);
    expect(claims.map((claim) => claim.shopId)).toEqual([eligible.shopId]);
  });
});
