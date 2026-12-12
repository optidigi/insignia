import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  type CurrentCycleUsageHistoryInput,
  createPurchaseUsageQualifier,
  type PurchaseObservation,
} from '@insignia/application';
import type { PaidOrderUsageHistory } from '@insignia/domain';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPurchaseRepository } from '../src/repositories/purchase.js';
import { createUsageLedgerRepository } from '../src/repositories/usage-ledger.js';
import { openTestDatabase, openTestDurableCore } from './support/postgres.js';
import { purchaseFixture, unverifiedCustomizedLine } from './support/purchase-fixture.js';

const policy = { id: 'single-plan', version: '2026-10-10' };
const occurredAt = '2026-10-15T12:00:00.000Z';
const unavailable = { kind: 'UNAVAILABLE' } as const;

describe.runIf(Boolean(process.env.DATABASE_URL))('durable first-paid usage qualification ledger', () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  beforeAll(async () => {
    db = await openTestDatabase();
  });
  afterAll(async () => {
    await db?.destroy();
  });
  async function fixture(options: { test?: boolean; bound?: boolean; paid?: boolean } = {}) {
    const f = await purchaseFixture(db);
    const binding: PurchaseObservation['bindings'][number] = {
      quoteId: f.quote.quoteId,
      authorizationSetId: f.authorization.setId,
      quote: f.quote,
      lines: [
        {
          orderLineId: 'gid://shopify/LineItem/55',
          lineIndex: 0,
          productId: f.productId,
          variantId: '1',
          quantity: 1,
          unitPriceMinor: '1001',
        },
        {
          orderLineId: 'gid://shopify/LineItem/56',
          lineIndex: 1,
          productId: f.productId,
          variantId: '2',
          quantity: 1,
          unitPriceMinor: '1000',
        },
      ],
      designPayload: null,
      payloadCollectedAt: '2026-10-15T10:00:00.000Z',
      payloadExpiresAt: '2026-10-22T10:00:00.000Z',
    };
    const input: PurchaseObservation = {
      order: {
        shopId: f.shopId,
        installationGeneration: f.generation,
        orderId: `gid://shopify/Order/${BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`)}`,
        createdAt: '2026-10-15T10:00:00.000Z',
        updatedAt: occurredAt,
        observedAt: '2026-10-15T12:01:00.000Z',
        currency: 'USD',
        country: 'US',
        marketId: '42',
        totalPriceMinor: '2001',
        contextVerified: true,
        test: options.test ?? false,
        sourceApiVersion: '2026-07',
        edited: false,
        complete: true,
        financialStatus: options.paid === false ? 'PENDING' : 'PAID',
        cancelledAt: null,
        lines:
          options.bound === false
            ? [unverifiedCustomizedLine()]
            : binding.lines.map((line) => ({
                lineId: line.orderLineId,
                productId: line.productId,
                variantId: line.variantId,
                quantity: line.quantity,
                currentQuantity: line.quantity,
                originalUnitPriceMinor: line.unitPriceMinor,
                sellingPlanId: null,
                attributes: [{ key: '_insignia_quote_v2', value: 'application-verified-at-repository-seam' }],
              })),
        transactions: [],
        refunds: [],
      },
      bindings: options.bound === false ? [] : [binding],
      exception: options.bound === false ? 'AUTHORIZATION_INCOMPLETE' : null,
      firstPaidAt: options.paid === false ? null : occurredAt,
    };
    // An unbound order is recorded only when the installation was active at its creation.
    if (options.bound === false)
      await sql`UPDATE installation_generations SET activated_at='2026-09-01T00:00:00Z' WHERE shop_id=${f.shopId}`.execute(
        db,
      );
    const result = await createPurchaseRepository(db).reconcile(input);
    if (!('purchaseId' in result)) throw new Error('expected customized purchase');
    const scope = { shopId: f.shopId, installationGeneration: f.generation };
    const history: PaidOrderUsageHistory = {
      kind: 'TRUSTED',
      ...scope,
      windows: [
        {
          kind: 'PAID',
          startsAt: '2026-10-01T00:00:00.000Z',
          endsAt: '2026-11-01T00:00:00.000Z',
          policy,
          cycleId: 'cycle-a',
          cycle: { startsAt: '2026-10-01T00:00:00.000Z', endsAt: '2026-11-01T00:00:00.000Z' },
        },
      ],
    };
    return { scope, purchaseId: result.purchaseId, history, input, binding };
  }
  async function compositionFixture(test = false) {
    // Start unpaid so the actual first-paid fact is established after this fixture's installation.
    const f = await fixture({ test, paid: false });
    const identity = (
      await sql<{ activated_at: Date; shopify_shop_id: string; paid_at: Date }>`
      SELECT i.activated_at,s.shopify_shop_id::text,clock_timestamp() AS paid_at
      FROM installation_generations i JOIN shops s USING(shop_id)
      WHERE i.shop_id=${f.scope.shopId} AND i.generation=${f.scope.installationGeneration}::bigint`.execute(db)
    ).rows[0];
    if (!identity) throw new Error('Expected installation identity');
    const activatedAt = identity.activated_at.toISOString(),
      firstPaidAt = identity.paid_at.toISOString();
    await createPurchaseRepository(db).reconcile({
      ...f.input,
      firstPaidAt,
      order: { ...f.input.order, financialStatus: 'PAID', updatedAt: firstPaidAt, observedAt: firstPaidAt },
    });
    const appId = 'gid://shopify/App/1234',
      shopId = `gid://shopify/Shop/${identity.shopify_shop_id}`;
    const observedAt = new Date(+identity.paid_at + 1000).toISOString();
    const through = new Date(+identity.paid_at + 2000).toISOString();
    const source: CurrentCycleUsageHistoryInput = {
      installation: {
        tenantShopId: f.scope.shopId,
        generation: f.scope.installationGeneration,
        appId,
        providerShopId: shopId,
        activatedAt,
        deactivatedAt: null,
      },
      binding: { appId, shopId, planHandle: 'qualified-plan', usageHandle: 'qualified-meter', policy },
      current: {
        schemaVersion: 'm4-active-subscription-v1',
        sourceApiVersion: '2026-07',
        appId,
        shopId,
        tenantShopId: f.scope.shopId,
        installationGeneration: f.scope.installationGeneration,
        observedAt,
        active: true,
        billingPeriod: 'EVERY_30_DAYS',
        trialEndsAt: null,
        pendingUpdate: null,
        cancelAtEndOfCycle: false,
        currentBillingCycle: {
          startTime: activatedAt,
          endTime: new Date(+identity.paid_at + 30 * 86400000).toISOString(),
        },
        items: [
          { handle: 'qualified-plan', price: { kind: 'flat', active: true }, usage: null },
          { handle: 'qualified-meter', price: { kind: 'tiered', active: true }, usage: { quantity: '0' } },
        ],
      },
      range: {
        sourceApiVersion: '2026-07',
        appId,
        shopId,
        from: new Date(+identity.activated_at - 1000).toISOString(),
        through,
        observedAt: through,
        pagesRead: 1,
        pagination: 'EXHAUSTED',
        nextCursor: null,
        trustedEntitlementIntervals: false,
        events: [
          {
            id: 'gid://partners/SubscriptionStatus/synthetic-created',
            cursor: 'one',
            occurredAt: activatedAt,
            eventType: 'SUBSCRIPTION_CREATED',
            state: 'CREATED',
            cancelEffectiveOn: null,
            plan: { handle: 'qualified-plan', billingPeriod: 'EVERY_30_DAYS', trialDays: 14, trialDaysRemaining: 0 },
          },
        ],
      },
    };
    return { ...f, source, firstPaidAt };
  }
  it('selects bounded original-scope pages and revisits unresolved facts without rewriting timestamps', async () => {
    const f = await fixture(),
      repo = createUsageLedgerRepository(db);
    await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable });
    const held = await repo.get(f.scope, f.purchaseId);
    const ids = [randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries())
      await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
      VALUES(${id}::uuid,${f.scope.shopId},${f.scope.installationGeneration}::bigint,${`gid://shopify/Order/${91001 + index}`},${new Date(occurredAt)},'USD',2001,true)`.execute(
        db,
      );
    await repo.record(f.scope, { purchaseId: ids[0] ?? '', policy, history: unavailable });
    const expected = [ids[1] ?? '', f.purchaseId].sort();
    const first = await repo.selectPending(f.scope, { limit: 1, afterPurchaseId: null });
    expect(first).toEqual({
      purchases: [{ ...f.scope, purchaseId: expected[0] }],
      nextCursor: expected[0],
      exhausted: false,
    });
    const second = await repo.selectPending(f.scope, { limit: 100, afterPurchaseId: first.nextCursor });
    expect(second.purchases.map((row) => row.purchaseId)).toEqual(expected.slice(1));
    expect(second.exhausted).toBe(true);
    expect(
      (await repo.selectPending({ ...f.scope, installationGeneration: '2' }, { limit: 100, afterPurchaseId: null }))
        .purchases,
    ).toEqual([]);
    expect(
      (await repo.selectPending({ ...f.scope, shopId: randomUUID() }, { limit: 100, afterPurchaseId: null })).purchases,
    ).toEqual([]);
    expect(await repo.get(f.scope, f.purchaseId)).toEqual(held);
    for (const limit of [0, 101, 1.5])
      await expect(repo.selectPending(f.scope, { limit, afterPurchaseId: null })).rejects.toMatchObject({
        code: 'INVALID',
      });
  });
  it('recovers eligibility after late first-paid and stages exactly once across a lost preparation response and reopened core', async () => {
    const f = await fixture({ paid: false }),
      repo = createUsageLedgerRepository(db);
    expect((await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable })).decision.kind).toBe(
      'PENDING_PAYMENT',
    );
    await createPurchaseRepository(db).reconcile({
      ...f.input,
      firstPaidAt: occurredAt,
      order: { ...f.input.order, financialStatus: 'PAID' },
    });
    expect((await repo.selectPending(f.scope, { limit: 20, afterPurchaseId: null })).purchases).toEqual([
      { ...f.scope, purchaseId: f.purchaseId },
    ]);
    await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: f.history });
    // Crash boundary after qualification commits: no outbox/callback is needed to rediscover this row.
    expect((await repo.selectPending(f.scope, { limit: 20, afterPurchaseId: null })).purchases).toHaveLength(1);
    const provider = (
      await sql<{ id: string }>`SELECT shopify_shop_id::text AS id FROM shops WHERE shop_id=${f.scope.shopId}`.execute(
        db,
      )
    ).rows[0];
    if (!provider) throw Error('Expected shop identity');
    const binding = {
      appId: 'gid://shopify/App/1234',
      providerShopId: `gid://shopify/Shop/${provider.id}`,
      meterHandle: 'qualified-meter',
      policy,
    };
    const core = openTestDurableCore();
    let first: Awaited<ReturnType<typeof core.usageDeliveryIntents.prepare>>;
    try {
      first = await core.usageDeliveryIntents.prepare(f.scope, { purchaseId: f.purchaseId, binding });
    } finally {
      await core.close();
    }
    const reopened = openTestDurableCore();
    try {
      expect(await reopened.usageDeliveryIntents.prepare(f.scope, { purchaseId: f.purchaseId, binding })).toEqual(
        first,
      );
      expect(
        (await reopened.usageLedger.selectPending(f.scope, { limit: 20, afterPurchaseId: null })).purchases,
      ).toEqual([]);
    } finally {
      await reopened.close();
    }
  });
  it('composes normalization with immutable storage once across concurrency and terminal replay after reopening', async () => {
    const f = await compositionFixture(),
      core = openTestDurableCore();
    let sourceReads = 0;
    try {
      const useCase = createPurchaseUsageQualifier({
        ledger: core.usageLedger,
        loadCurrentCycleInput: async () => {
          sourceReads++;
          return f.source;
        },
      });
      const results = await Promise.all(
        Array.from({ length: 4 }, () => useCase.qualify(f.scope, { purchaseId: f.purchaseId })),
      );
      expect(
        results.every((result) => result.record.decision.kind === 'ELIGIBLE' && result.record.decision.units === 1),
      ).toBe(true);
      expect(results[0]?.record.decision).toMatchObject({ orderId: f.input.order.orderId, occurredAt: f.firstPaidAt });
      expect(sourceReads).toBeGreaterThan(0);
      expect(
        (
          await sql<{
            count: string;
          }>`SELECT count(*)::text FROM m9_order_usage WHERE purchase_id=${f.purchaseId}::uuid`.execute(db)
        ).rows[0]?.count,
      ).toBe('1');
    } finally {
      await core.close();
    }
    const reopened = openTestDurableCore();
    let replayReads = 0;
    try {
      const replay = await createPurchaseUsageQualifier({
        ledger: reopened.usageLedger,
        loadCurrentCycleInput: async () => {
          replayReads++;
          throw new Error('source must not run');
        },
      }).qualify(f.scope, { purchaseId: f.purchaseId });
      expect(replay.record.decision).toMatchObject({ kind: 'ELIGIBLE', units: 1, occurredAt: f.firstPaidAt });
      expect(replayReads).toBe(0);
    } finally {
      await reopened.close();
    }
  });
  it('excludes actual test orders without source and keeps real missing-policy facts unresolved', async () => {
    const test = await compositionFixture(true),
      actual = await compositionFixture(),
      ledger = createUsageLedgerRepository(db);
    let sourceReads = 0;
    const useCase = createPurchaseUsageQualifier({
      ledger,
      loadCurrentCycleInput: async () => {
        sourceReads++;
        return { ...actual.source, binding: null };
      },
    });
    expect((await useCase.qualify(test.scope, { purchaseId: test.purchaseId })).record.decision).toEqual({
      kind: 'EXCLUDED',
      reason: 'TEST_ORDER',
      units: 0,
    });
    expect(sourceReads).toBe(0);
    const result = await useCase.qualify(actual.scope, { purchaseId: actual.purchaseId });
    expect(result.record.decision).toEqual({ kind: 'UNRESOLVED', reason: 'HISTORY_UNVERIFIED', units: 0 });
    expect(sourceReads).toBe(1);
    expect((await ledger.get(actual.scope, actual.purchaseId))?.firstPaidAt).toBe(actual.firstPaidAt);
  });
  it('persists one identity across concurrent calls and a fresh facade/pool, ignoring quote trial policy', async () => {
    const f = await fixture(),
      core = openTestDurableCore();
    let closed = false;
    try {
      const rows = await Promise.all(
        Array.from({ length: 6 }, () =>
          core.usageLedger.record(f.scope, { purchaseId: f.purchaseId, policy, history: f.history }),
        ),
      );
      expect(rows.every((row) => row.decision.kind === 'ELIGIBLE' && row.decision.units === 1)).toBe(true);
      expect(new Set(rows.map((row) => row.createdAt)).size).toBe(1);
      expect(rows[0]?.firstPaidAt).toBe(occurredAt);
      expect(rows[0]?.historyPolicyHash).toMatch(/^[a-f0-9]{64}$/);
      expect(await core.usageLedger.get(f.scope, f.purchaseId)).toEqual(rows[0]);
      await core.close();
      closed = true;
      const reopened = openTestDurableCore();
      try {
        expect(
          await reopened.usageLedger.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable }),
        ).toEqual(rows[0]);
      } finally {
        await reopened.close();
      }
      expect(
        (
          await sql<{
            count: string;
          }>`SELECT count(*)::text FROM m9_order_usage WHERE shop_id=${f.scope.shopId}`.execute(db)
        ).rows[0]?.count,
      ).toBe('1');
    } finally {
      if (!closed) await core.close();
    }
  });
  it('excludes actual test facts despite caller overrides and holds immutable unknown legacy test status', async () => {
    const f = await fixture({ test: true }),
      repo = createUsageLedgerRepository(db);
    const attemptedOverride = {
      purchaseId: f.purchaseId,
      policy,
      history: unavailable,
      isTest: false,
      units: 1,
      firstPaidAt: occurredAt,
    };
    expect((await repo.record(f.scope, attemptedOverride)).decision).toEqual({
      kind: 'EXCLUDED',
      reason: 'TEST_ORDER',
      units: 0,
    });
    const legacyId = randomUUID();
    await sql`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor)
      VALUES(${legacyId}::uuid,${f.scope.shopId},${f.scope.installationGeneration}::bigint,'gid://shopify/Order/9881',${new Date(occurredAt)},'USD',2001)`.execute(
      db,
    );
    expect((await repo.record(f.scope, { purchaseId: legacyId, policy, history: f.history })).decision).toEqual({
      kind: 'UNRESOLVED',
      reason: 'TEST_STATUS_UNKNOWN',
      units: 0,
    });
  });
  it('keeps missing bindings unresolved, then uses late immutable binding/payment and historical evidence', async () => {
    const f = await fixture({ bound: false, paid: false }),
      repo = createUsageLedgerRepository(db);
    const first = await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable });
    expect(first.decision).toEqual({ kind: 'UNRESOLVED', reason: 'CUSTOMIZATION_UNVERIFIED', units: 0 });
    const complete = {
      ...f.input,
      bindings: [f.binding],
      exception: null,
      order: {
        ...f.input.order,
        lines: f.binding.lines.map((line) => ({
          lineId: line.orderLineId,
          productId: line.productId,
          variantId: line.variantId,
          quantity: line.quantity,
          currentQuantity: line.quantity,
          originalUnitPriceMinor: line.unitPriceMinor,
          sellingPlanId: null,
          attributes: [{ key: '_insignia_quote_v2', value: 'application-verified-at-repository-seam' }],
        })),
      },
    };
    await createPurchaseRepository(db).reconcile(complete);
    expect((await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable })).decision).toEqual({
      kind: 'PENDING_PAYMENT',
      units: 0,
    });
    await createPurchaseRepository(db).reconcile({
      ...complete,
      firstPaidAt: occurredAt,
      order: { ...complete.order, financialStatus: 'PAID' },
    });
    const held = await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable });
    expect(held.firstPaidAt).toBe(occurredAt);
    expect(held.decision).toEqual({ kind: 'UNRESOLVED', reason: 'HISTORY_UNAVAILABLE', units: 0 });
    const eligible = await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: f.history });
    expect(eligible.decision).toMatchObject({ kind: 'ELIGIBLE', units: 1, occurredAt });
    expect(eligible.createdAt).toBe(first.createdAt);
  });
  it('permanently waives the event-time trial despite paid history, refund/cancellation observations or reinstall', async () => {
    const f = await fixture(),
      repo = createUsageLedgerRepository(db);
    const trial: PaidOrderUsageHistory = {
      kind: 'TRUSTED',
      ...f.scope,
      windows: [
        {
          kind: 'TRIAL',
          startsAt: '2026-10-10T00:00:00.000Z',
          endsAt: '2026-10-24T00:00:00.000Z',
          policy,
          trial: { startsAt: '2026-10-10T00:00:00.000Z', endsAt: '2026-10-24T00:00:00.000Z' },
        },
      ],
    };
    const waived = await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: trial });
    expect(waived.decision).toMatchObject({ kind: 'WAIVED_TRIAL', units: 0, occurredAt });
    await createPurchaseRepository(db).reconcile({
      ...f.input,
      firstPaidAt: null,
      order: {
        ...f.input.order,
        updatedAt: '2026-10-15T13:00:00.000Z',
        financialStatus: 'REFUNDED',
        cancelledAt: '2026-10-15T13:00:00.000Z',
        refunds: [
          {
            refundId: 'gid://shopify/Refund/8191',
            occurredAt: '2026-10-15T13:00:00.000Z',
            currency: 'USD',
            amountMinor: '2001',
            lines: [],
          },
        ],
      },
    });
    const core = openTestDurableCore();
    try {
      await core.transactions.run((tx) => core.tenants.startInstallation(tx, f.scope.shopId));
    } finally {
      await core.close();
    }
    expect(await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: f.history })).toEqual(waived);
    expect(await repo.get({ ...f.scope, installationGeneration: '2' }, f.purchaseId)).toBeNull();
    await expect(
      repo.record(
        { ...f.scope, installationGeneration: '2' },
        { purchaseId: f.purchaseId, policy, history: f.history },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('rejects another tenant, stale scope, malformed scope and unknown purchase identity', async () => {
    const f = await fixture(),
      repo = createUsageLedgerRepository(db);
    for (const scope of [
      { ...f.scope, shopId: randomUUID() },
      { ...f.scope, installationGeneration: '2' },
    ]) {
      expect(await repo.get(scope, f.purchaseId)).toBeNull();
      await expect(repo.record(scope, { purchaseId: f.purchaseId, policy, history: f.history })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    await expect(
      repo.record(
        { ...f.scope, installationGeneration: '0' },
        { purchaseId: f.purchaseId, policy, history: f.history },
      ),
    ).rejects.toMatchObject({ code: 'INVALID' });
    await expect(repo.record(f.scope, { purchaseId: randomUUID(), policy, history: f.history })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('guards terminal rewrite, identity mutation, deletion and populated rollback in PostgreSQL', async () => {
    const f = await fixture(),
      repo = createUsageLedgerRepository(db);
    await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: f.history });
    await expect(
      sql`UPDATE m9_order_usage SET qualification='UNRESOLVED',decision='{"kind":"UNRESOLVED","reason":"HISTORY_UNAVAILABLE","units":0}' WHERE purchase_id=${f.purchaseId}::uuid`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sql`UPDATE m9_order_usage SET order_id='gid://shopify/Order/777' WHERE purchase_id=${f.purchaseId}::uuid`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sql`DELETE FROM m9_order_usage WHERE purchase_id=${f.purchaseId}::uuid`.execute(db),
    ).rejects.toMatchObject({ code: '23514' });
    const down = readFileSync(
      new URL('../migrations/20261015000300_m9_usage_ledger.sql', import.meta.url),
      'utf8',
    ).split('-- migrate:down')[1];
    expect(down).toBeTruthy();
    await expect(db.transaction().execute((tx) => sql.raw(down ?? '').execute(tx))).rejects.toThrow(
      'persisted usage facts prevent rollback',
    );
    expect((await repo.get(f.scope, f.purchaseId))?.decision.kind).toBe('ELIGIBLE');
  });
  it('guards direct eligible SQL against test/unknown/unbound facts, wrong occurrence and nonfinancial JSON', async () => {
    for (const options of [{ test: true }, { bound: false }]) {
      const f = await fixture(options);
      const decision = {
        kind: 'ELIGIBLE',
        units: 1,
        ...f.scope,
        orderId: f.input.order.orderId,
        occurredAt,
        policy,
        cycleId: 'cycle-a',
      };
      await expect(
        sql`INSERT INTO m9_order_usage(purchase_id,shop_id,installation_generation,order_id,first_paid_at,qualification,decision,history_policy_hash)
        VALUES(${f.purchaseId}::uuid,${f.scope.shopId},${f.scope.installationGeneration}::bigint,${f.input.order.orderId},${options.bound === false ? null : new Date(occurredAt)},'ELIGIBLE',${JSON.stringify(decision)}::jsonb,${'a'.repeat(64)})`.execute(
          db,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }
    const f = await fixture(),
      repo = createUsageLedgerRepository(db);
    await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable });
    await expect(
      sql`UPDATE m9_order_usage SET first_paid_at='2026-10-15T12:01:00Z' WHERE purchase_id=${f.purchaseId}::uuid`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sql`UPDATE m9_order_usage SET decision=decision||'{"design":{"private":"not financial"}}'::jsonb WHERE purchase_id=${f.purchaseId}::uuid`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('keeps explicit event-time inactivity permanently unbillable after reactivation', async () => {
    const f = await fixture(),
      repo = createUsageLedgerRepository(db);
    const history: PaidOrderUsageHistory = {
      kind: 'TRUSTED',
      ...f.scope,
      windows: [{ kind: 'INACTIVE', startsAt: '2026-10-01T00:00:00.000Z', endsAt: '2026-11-01T00:00:00.000Z' }],
    };
    const first = await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history });
    expect(first.decision).toMatchObject({ kind: 'UNBILLABLE_INACTIVE', units: 0, occurredAt });
    expect(await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: f.history })).toEqual(first);
  });

  it('retains an early terminal test exclusion when payment arrives later', async () => {
    const f = await fixture({ test: true, paid: false }),
      repo = createUsageLedgerRepository(db);
    const first = await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: unavailable });
    expect(first.firstPaidAt).toBeNull();
    expect(first.decision).toEqual({ kind: 'EXCLUDED', reason: 'TEST_ORDER', units: 0 });
    await createPurchaseRepository(db).reconcile({
      ...f.input,
      firstPaidAt: occurredAt,
      order: { ...f.input.order, financialStatus: 'PAID' },
    });
    expect(await repo.record(f.scope, { purchaseId: f.purchaseId, policy, history: f.history })).toEqual(first);
  });
});
