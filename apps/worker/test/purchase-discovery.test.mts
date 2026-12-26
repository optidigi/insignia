import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  CheckoutUnverifiedError,
  reconcilePurchase,
  StoreReleaseError,
  type VerifiedOrder,
} from '@insignia/application';
import { currencyExponent, LINE_ATTRIBUTE } from '@insignia/cart-authorization';
import type { PurchaseDiscoverySkip } from '@insignia/database';
import { createDurableCore } from '@insignia/database';
import { readShopifyOrder, ShopifyOrderReadError } from '@insignia/shopify';
import { Pool } from 'pg';
import { createDatabase } from '../../../packages/database/dist/client/database.js';
import { createPurchaseRunner } from '../dist/purchase-runner.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';
import { orderFixture } from './support/order-fixture.mts';
import { purchaseFixture } from './support/purchase-role-fixture.mts';

test('each shop gets a fresh discovery lease and at most one page per pass', async () => {
  const claims = Array.from({ length: 5 }, (_, index) => ({
    shopId: `shop-${index}`,
    installationGeneration: '1',
    since: '2026-10-12T00:00:00.000Z',
    until: '2026-10-13T00:00:00.000Z',
    cursor: 'page-1',
    claimToken: `claim-${index}`,
  }));
  let clock = 0;
  const leases = new Map<string, number>();
  const completed: string[] = [];
  const failed: string[] = [];
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        async claimPurchaseDiscovery(limit = 5, seen: readonly string[] = []) {
          const next = claims.filter((claim) => !seen.includes(claim.shopId)).slice(0, limit);
          for (const claim of next) leases.set(claim.shopId, clock + 600_000);
          return next;
        },
        async completePurchaseDiscovery(claim) {
          if ((leases.get(claim.shopId) ?? 0) <= clock) throw new Error('STALE_DISCOVERY_CLAIM');
          completed.push(claim.shopId);
        },
        async failPurchaseDiscovery(claim) {
          failed.push(claim.shopId);
        },
        async reconcile() {
          return { kind: 'not_customized' };
        },
      },
    }),
    orders: {
      async changes(claim) {
        return {
          ...claim,
          orders: Array.from({ length: 20 }, (_, index) => ({
            orderId: `gid://shopify/Order/${index + 1}`,
            updatedAt: claim.since,
          })),
          observedAt: claim.until,
          nextCursor: 'page-2',
        };
      },
      async read(target) {
        clock += 9_000;
        return orderFixture({ ...target, lines: [] });
      },
    },
  });
  assert.equal(await runner.discoverChanges(), 100);
  assert.deepEqual(
    completed,
    claims.map((claim) => claim.shopId),
  );
  assert.deepEqual(failed, []);
  assert.equal(clock, 900_000);
});

test('a failed order within a discovered page retains the durable window; retry finishes only after every fact is stored', async () => {
  const claim = {
    shopId: 'shop',
    installationGeneration: '1',
    since: '2026-10-12T00:00:00.000Z',
    until: '2026-10-13T00:00:00.000Z',
    cursor: 'page-1',
    claimToken: 'token',
  };
  const calls: ['complete' | 'failed' | 'fact', unknown][] = [];
  let failing = true;
  const core = durableCoreFixture({
    purchases: {
      async claimPurchaseDiscovery(_limit, seen = []) {
        return seen.includes(claim.shopId) ? [] : [claim];
      },
      async completePurchaseDiscovery(x) {
        calls.push(['complete', x]);
      },
      async failPurchaseDiscovery(x) {
        calls.push(['failed', x]);
      },
      async getOffer() {
        return null;
      },
      async reconcile(x) {
        calls.push(['fact', x.order.orderId]);
        return { kind: 'not_customized' };
      },
    },
  });
  const orders: Parameters<typeof createPurchaseRunner>[0]['orders'] = {
    async changes(target) {
      assert.deepEqual(target, claim);
      return {
        ...claim,
        orders: [
          { orderId: 'gid://shopify/Order/1', updatedAt: claim.since },
          { orderId: 'gid://shopify/Order/2', updatedAt: claim.since },
        ],
        observedAt: claim.until,
        nextCursor: 'page-2',
      };
    },
    async read(target) {
      if (failing && target.orderId.endsWith('/2')) throw new Error('provider failure');
      return orderFixture({
        ...target,
        complete: true,
        sourceApiVersion: '2026-07',
        createdAt: claim.since,
        updatedAt: claim.since,
        observedAt: claim.until,
        edited: false,
        lines: [],
        transactions: [],
        refunds: [],
        totalPriceMinor: '0',
        currency: 'EUR',
      });
    },
  };
  const runner = createPurchaseRunner({ core, orders });
  assert.equal(await runner.discoverChanges(), 0);
  assert.deepEqual(
    calls.map((x) => x[0]),
    ['fact', 'failed'],
  );
  failing = false;
  assert.equal(await runner.discoverChanges(), 2);
  assert.deepEqual(
    calls.map((x) => x[0]),
    ['fact', 'failed', 'fact', 'fact', 'complete'],
  );
  const last = calls.at(-1)?.[1];
  assert(last && typeof last === 'object' && 'cursor' in last && 'nextCursor' in last);
  assert.equal(last.cursor, 'page-1');
  assert.equal(last.nextCursor, 'page-2');
});

type Page = { orderId: string; updatedAt: string }[];
const SINCE = '2026-10-12T00:00:00.000Z';
const order = (id: string, updatedAt = SINCE) => ({ orderId: `gid://shopify/Order/${id}`, updatedAt });

function stallFixture(failures: Map<string, () => Error>, page: Page = [order('1001'), order('1002')]) {
  const claim = {
    shopId: 'shop',
    installationGeneration: '1',
    since: SINCE,
    until: '2026-10-13T00:00:00.000Z',
    cursor: null,
    claimToken: 'token',
  };
  const outcomes: string[] = [];
  const skips: PurchaseDiscoverySkip[][] = [];
  const reconciled: string[] = [];
  const errors: { errorClass: string; failure: unknown }[] = [];
  const state = { page };
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        async claimPurchaseDiscovery(_limit, seen = []) {
          return seen.includes(claim.shopId) ? [] : [claim];
        },
        async completePurchaseDiscovery(x) {
          outcomes.push('complete');
          skips.push([...(x.skipped ?? [])]);
        },
        async failPurchaseDiscovery() {
          outcomes.push('failed');
        },
        async getOffer() {
          return null;
        },
        async reconcile(x) {
          reconciled.push(x.order.orderId);
          return { kind: 'not_customized' };
        },
      },
    }),
    orders: {
      async changes() {
        return { ...claim, orders: state.page, observedAt: claim.until, nextCursor: null };
      },
      async read(target) {
        const failure = failures.get(target.orderId);
        if (failure) throw failure();
        return orderFixture({ ...target, lines: [] });
      },
    },
    onError: (errorClass, failure) => errors.push({ errorClass, failure }),
  });
  return { runner, outcomes, skips, reconciled, errors, state };
}
const fails = (id: string, error: () => Error) => new Map([[`gid://shopify/Order/${id}`, error]]);

for (const kind of ['invalid_provider_shape', 'incomplete_order', 'order_unavailable'] as const)
  test(`an order whose read fails with ${kind} every time is skipped as a stored exception, so later orders are still discovered`, async () => {
    const { runner, outcomes, skips, reconciled, errors } = stallFixture(
      fails('1001', () => new ShopifyOrderReadError(kind)),
    );
    for (let pass = 0; pass < 5 && !outcomes.includes('complete'); pass++) await runner.discoverChanges();
    assert.deepEqual(outcomes, ['failed', 'failed', 'complete']);
    assert.deepEqual(skips, [[{ orderId: 'gid://shopify/Order/1001', updatedAt: SINCE, failureKind: kind }]]);
    assert.deepEqual(reconciled, ['gid://shopify/Order/1002']);
    const skipped = errors.filter((x) => x.errorClass === 'PURCHASE_DISCOVERY_ORDER_SKIPPED');
    assert.equal(skipped.length, 1);
    const failure = skipped[0]?.failure;
    assert(failure instanceof Error && 'target' in failure && 'final' in failure);
    assert.deepEqual(failure.target, { shopId: 'shop', installationGeneration: '1' });
    assert.equal(failure.final, true);
    assert(failure.cause instanceof ShopifyOrderReadError);
    assert.equal(failure.cause.kind, kind);
  });

test('a customized order in a currency without a known exponent is skipped as a stored exception', async () => {
  const reader = (orderId: string) =>
    readShopifyOrder(
      { shopId: 'shop', installationGeneration: '1', orderId },
      {
        credentials: {
          acquire: async () => ({
            kind: 'usable',
            shopDomain: 'owned.myshopify.com',
            accessToken: 'synthetic',
            accessExpiresAt: new Date(Date.now() + 3_600_000),
          }),
        },
        currency: { exponent: (code) => currencyExponent(code) ?? null },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: {
                order: {
                  id: orderId,
                  presentmentCurrencyCode: 'COP',
                  checkoutToken: null,
                  app: null,
                  sourceName: 'web',
                  edited: false,
                  lineItems: {
                    nodes: [{ customAttributes: [{ key: '_insignia_line_v3', value: 'signed-carrier' }] }],
                  },
                },
              },
            }),
          ),
      },
    );
  const readFailure = await reader('gid://shopify/Order/1001').then(
    () => assert.fail('a COP order must not read'),
    (error: unknown) => error,
  );
  assert(readFailure instanceof ShopifyOrderReadError);
  assert.equal(readFailure.kind, 'invalid_provider_shape');
  const { runner, outcomes, skips, reconciled } = stallFixture(fails('1001', () => readFailure));
  for (let pass = 0; pass < 3; pass++) await runner.discoverChanges();
  assert.deepEqual(outcomes, ['failed', 'failed', 'complete']);
  assert.deepEqual(skips, [
    [{ orderId: 'gid://shopify/Order/1001', updatedAt: SINCE, failureKind: 'invalid_provider_shape' }],
  ]);
  assert.deepEqual(reconciled, ['gid://shopify/Order/1002']);
});

test('an order Shopify answers with a GraphQL error on every read is skipped only after about an hour of attempts', async () => {
  const { runner, outcomes, skips, reconciled } = stallFixture(
    fails('1001', () => new ShopifyOrderReadError('provider_order_error')),
  );
  for (let pass = 0; pass < 11; pass++) await runner.discoverChanges();
  assert.deepEqual(outcomes, Array(11).fill('failed'));
  await runner.discoverChanges();
  assert.deepEqual(outcomes, [...Array(11).fill('failed'), 'complete']);
  assert.deepEqual(skips, [
    [{ orderId: 'gid://shopify/Order/1001', updatedAt: SINCE, failureKind: 'provider_order_error' }],
  ]);
  assert.deepEqual(reconciled, ['gid://shopify/Order/1002']);
});

test('a change of failure kind starts the count again, so one shape failure after provider errors does not skip', async () => {
  const kinds: ('provider_order_error' | 'invalid_provider_shape')[] = [
    'provider_order_error',
    'provider_order_error',
    'invalid_provider_shape',
    'invalid_provider_shape',
    'invalid_provider_shape',
  ];
  let read = 0;
  const { runner, outcomes, skips } = stallFixture(
    fails('1001', () => new ShopifyOrderReadError(kinds[read++] ?? 'invalid_provider_shape')),
  );
  for (let pass = 0; pass < 4; pass++) await runner.discoverChanges();
  assert.deepEqual(outcomes, Array(4).fill('failed'));
  await runner.discoverChanges();
  assert.deepEqual(outcomes, [...Array(4).fill('failed'), 'complete']);
  assert.deepEqual(skips, [
    [{ orderId: 'gid://shopify/Order/1001', updatedAt: SINCE, failureKind: 'invalid_provider_shape' }],
  ]);
});

test('an order that keeps failing transiently keeps retrying the window and is never skipped', async () => {
  for (const kind of ['throttled', 'provider_unavailable', 'order_changed', 'credential_unavailable'] as const) {
    const { runner, outcomes, reconciled, errors } = stallFixture(fails('1001', () => new ShopifyOrderReadError(kind)));
    for (let pass = 0; pass < 6; pass++) await runner.discoverChanges();
    assert.deepEqual(outcomes, Array(6).fill('failed'), kind);
    assert.deepEqual(reconciled, [], kind);
    assert(
      errors.every((x) => x.errorClass === 'PURCHASE_DISCOVERY_UNAVAILABLE'),
      kind,
    );
  }
  const { runner, outcomes } = stallFixture(fails('1001', () => new Error('database unavailable')));
  for (let pass = 0; pass < 6; pass++) await runner.discoverChanges();
  assert.deepEqual(outcomes, Array(6).fill('failed'));
});

test('only consecutive deterministic failures of one order version count toward a skip', async () => {
  let next: 'shape' | 'throttled' = 'shape';
  const { runner, outcomes, skips, state } = stallFixture(
    fails('1001', () => new ShopifyOrderReadError(next === 'shape' ? 'invalid_provider_shape' : 'throttled')),
  );
  await runner.discoverChanges();
  await runner.discoverChanges();
  next = 'throttled';
  await runner.discoverChanges();
  next = 'shape';
  await runner.discoverChanges();
  await runner.discoverChanges();
  assert.deepEqual(outcomes, Array(5).fill('failed'));
  state.page = [order('1001', '2026-10-12T06:00:00.000Z'), order('1002')];
  await runner.discoverChanges();
  await runner.discoverChanges();
  assert.deepEqual(outcomes, Array(7).fill('failed'));
  await runner.discoverChanges();
  assert.deepEqual(outcomes, [...Array(7).fill('failed'), 'complete']);
  assert.deepEqual(skips, [
    [
      {
        orderId: 'gid://shopify/Order/1001',
        updatedAt: '2026-10-12T06:00:00.000Z',
        failureKind: 'invalid_provider_shape',
      },
    ],
  ]);
});

test('a skip is stored only with a completed window; a later failing order on the page holds both', async () => {
  const failures = new Map<string, () => Error>([
    ['gid://shopify/Order/1001', () => new ShopifyOrderReadError('invalid_provider_shape')],
    ['gid://shopify/Order/1003', () => new ShopifyOrderReadError('throttled')],
  ]);
  const { runner, outcomes, skips, reconciled, errors } = stallFixture(failures, [
    order('1001'),
    order('1002'),
    order('1003'),
  ]);
  for (let pass = 0; pass < 4; pass++) await runner.discoverChanges();
  assert.deepEqual(outcomes, Array(4).fill('failed'));
  assert.deepEqual(skips, []);
  assert.equal(errors.filter((x) => x.errorClass === 'PURCHASE_DISCOVERY_ORDER_SKIPPED').length, 0);
  failures.delete('gid://shopify/Order/1003');
  await runner.discoverChanges();
  assert.deepEqual(outcomes, [...Array(4).fill('failed'), 'complete']);
  assert.deepEqual(skips, [
    [{ orderId: 'gid://shopify/Order/1001', updatedAt: SINCE, failureKind: 'invalid_provider_shape' }],
  ]);
  assert.deepEqual(reconciled.slice(-2), ['gid://shopify/Order/1002', 'gid://shopify/Order/1003']);
});

test('a skipped order is read again and resolved once its read succeeds', async () => {
  const due = [
    { shopId: 'shop', installationGeneration: '1', orderId: 'gid://shopify/Order/1001', updatedAt: SINCE },
    { shopId: 'shop', installationGeneration: '1', orderId: 'gid://shopify/Order/1002', updatedAt: SINCE },
  ];
  const resolved: unknown[] = [];
  const reconciled: string[] = [];
  const errors: { errorClass: string; failure: unknown }[] = [];
  let claimed = 0;
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        async claimPurchaseDiscoverySkips(limit) {
          claimed = limit ?? 0;
          return due;
        },
        async resolvePurchaseDiscoverySkip(x) {
          resolved.push(x);
        },
        async getOffer() {
          return null;
        },
        async reconcile(x) {
          reconciled.push(x.order.orderId);
          return { kind: 'not_customized' };
        },
      },
    }),
    orders: {
      async changes() {
        throw new Error('not used');
      },
      async read(target) {
        if (target.orderId.endsWith('/1002')) throw new ShopifyOrderReadError('invalid_provider_shape');
        return orderFixture({ ...target, lines: [] });
      },
    },
    onError: (errorClass, failure) => errors.push({ errorClass, failure }),
  });
  assert.equal(await runner.retryDiscoverySkips(), 1);
  assert.equal(claimed, 5);
  assert.deepEqual(reconciled, ['gid://shopify/Order/1001']);
  assert.deepEqual(resolved, [due[0]]);
  assert.equal(errors.length, 1);
  const [reported] = errors;
  assert.equal(reported?.errorClass, 'PURCHASE_DISCOVERY_UNAVAILABLE');
  const failure = reported?.failure;
  assert(failure instanceof Error && 'target' in failure);
  assert.deepEqual(failure.target, { shopId: 'shop', installationGeneration: '1' });
  assert(failure.cause instanceof ShopifyOrderReadError);
  assert.equal(failure.cause.kind, 'invalid_provider_shape');
});

test('a reinstalled generation without checkout Functions reconciles earlier-generation orders and completes its window', {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const core = createDurableCore(pool);
  const shopId = randomUUID();
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, { shopId, shopDomain: `${shopId}.myshopify.com`, shopifyShopId: '9182736451' }),
    );
    assert.equal(await core.transactions.run((tx) => core.tenants.startInstallation(tx, shopId)), '2');
    await pool.query(
      `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
       VALUES($1,2,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`,
      [shopId],
    );
    const runner = createPurchaseRunner({
      core,
      checkout: { admit: () => Promise.reject(new Error('This order needs no look at the store')) },
      orders: {
        async changes(target) {
          return {
            ...target,
            orders: ['710001', '710002'].map((id) => ({
              orderId: `gid://shopify/Order/${id}`,
              updatedAt: target.since,
            })),
            observedAt: target.until,
            nextCursor: null,
          };
        },
        async read(target) {
          return orderFixture({
            ...target,
            createdAt: target.orderId.endsWith('1') ? '2026-10-01T00:00:00.000Z' : '2026-10-02T00:00:00.000Z',
            updatedAt: '2026-10-02T00:00:00.000Z',
            observedAt: new Date().toISOString(),
            lines: [
              {
                lineId: target.orderId.replace('Order', 'LineItem'),
                productId: 'gid://shopify/Product/1',
                variantId: 'gid://shopify/ProductVariant/1',
                quantity: 1,
                currentQuantity: 1,
                originalUnitPriceMinor: '100',
                sellingPlanId: null,
                attributes: [],
              },
            ],
            totalPriceMinor: '100',
          });
        },
      },
    });
    const cursor = async () =>
      (
        await pool.query<{ window_until: Date | null; last_error_class: string | null; completed: boolean }>(
          `SELECT window_until, last_error_class, watermark > clock_timestamp() - interval '1 minute' AS completed
           FROM purchase_reconciliation_cursors WHERE shop_id=$1 AND installation_generation=2`,
          [shopId],
        )
      ).rows[0];
    for (let attempt = 0; attempt < 20 && !(await cursor())?.completed; attempt++) await runner.discoverChanges(20);
    assert.deepEqual(await cursor(), { window_until: null, last_error_class: null, completed: true });
  } finally {
    await core.close();
  }
});

test("a reinstalled generation records an earlier generation's customized order unbound, without admission or a blocked window", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL }));
  const core = createDurableCore(pool);
  try {
    const fixture = await purchaseFixture(db);
    await pool.query("UPDATE installation_generations SET activated_at='2026-09-01T00:00:00Z' WHERE shop_id=$1", [
      fixture.shopId,
    ]);
    await pool.query(
      "INSERT INTO purchase_offer_payloads(shop_id,installation_generation,quote_id,collected_at,expires_at,payload,erased_at) VALUES($1,1,$2,'2026-09-29T11:00:00Z','2026-10-06T11:00:00Z',NULL,'2026-10-06T11:00:00Z')",
      [fixture.shopId, fixture.quote.quoteId],
    );
    const bound = 'gid://shopify/Order/730001';
    const customizedOrder = (target: { shopId: string; installationGeneration: string; orderId: string }) =>
      orderFixture({
        ...target,
        createdAt: '2026-09-29T13:00:00.000Z',
        updatedAt: '2026-09-29T13:00:00.000Z',
        observedAt: new Date().toISOString(),
        currency: 'USD',
        totalPriceMinor: '2001',
        checkoutOrigin: {
          creatorAppId: 'gid://shopify/App/77',
          sourceName: 'web',
          checkoutTokenDigest: 'a'.repeat(64),
        },
        lines: fixture.quote.economics.lines.map((line) => ({
          lineId: `gid://shopify/LineItem/${target.orderId.slice(-6)}${line.lineIndex}`,
          productId: '101',
          variantId: line.variantId,
          quantity: 1,
          currentQuantity: 1,
          originalUnitPriceMinor: line.unitPriceMinor,
          sellingPlanId: null,
          attributes: [{ key: LINE_ATTRIBUTE, value: fixture.authorization.members[line.lineIndex]?.carrier ?? '' }],
        })),
      });
    const scope1 = { shopId: fixture.shopId, installationGeneration: '1' };
    const verified = (await reconcilePurchase(
      { ...scope1, orderId: bound },
      {
        checkout: {
          admit: async ({ order }) => ({
            creatorAppId: 'gid://shopify/App/77',
            enforcementObservedAt: order.observedAt,
          }),
        },
        orders: { read: async (target) => customizedOrder(target) },
        offers: { get: (target) => core.purchases.getOffer(target) },
        store: core.purchases,
      },
    )) as Awaited<ReturnType<typeof core.purchases.reconcile>>;
    assert.ok('purchaseId' in verified);
    assert.equal(verified.bindings.length, 1);
    const purchaseId = verified.purchaseId;
    assert.equal(await core.transactions.run((tx) => core.tenants.startInstallation(tx, fixture.shopId)), '2');
    await pool.query(
      `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
       VALUES($1,2,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`,
      [fixture.shopId],
    );
    const customized = 'gid://shopify/Order/720001';
    const recorded: { orderId: string; exception: string | null; bindings: number }[] = [];
    const purchases = Object.assign(Object.create(core.purchases), {
      async reconcile(observation: Parameters<typeof core.purchases.reconcile>[0]) {
        recorded.push({
          orderId: observation.order.orderId,
          exception: observation.exception,
          bindings: observation.bindings.length,
        });
        return core.purchases.reconcile(observation);
      },
    });
    let admissions = 0;
    const runner = createPurchaseRunner({
      core: Object.assign(Object.create(core), { purchases }),
      checkout: {
        async admit({ order }) {
          admissions++;
          return { creatorAppId: 'gid://shopify/App/77', enforcementObservedAt: order.observedAt };
        },
      },
      orders: {
        async changes(target) {
          return {
            ...target,
            orders:
              target.shopId === fixture.shopId
                ? [customized, 'gid://shopify/Order/720002', bound].map((orderId) => ({
                    orderId,
                    updatedAt: target.since,
                  }))
                : [],
            observedAt: target.until,
            nextCursor: null,
          };
        },
        async read(target) {
          if (target.orderId === bound) return { ...customizedOrder(target), updatedAt: '2026-10-02T00:00:00.000Z' };
          const plain = target.orderId !== customized;
          return orderFixture({
            ...target,
            createdAt: '2026-09-29T13:00:00.000Z',
            updatedAt: '2026-09-29T13:00:00.000Z',
            observedAt: new Date().toISOString(),
            currency: 'USD',
            totalPriceMinor: '2001',
            checkoutOrigin: {
              creatorAppId: 'gid://shopify/App/77',
              sourceName: 'web',
              checkoutTokenDigest: 'a'.repeat(64),
            },
            lines: fixture.quote.economics.lines.map((line) => ({
              lineId: `gid://shopify/LineItem/${target.orderId.slice(-6)}${line.lineIndex}`,
              productId: '101',
              variantId: line.variantId,
              quantity: 1,
              currentQuantity: 1,
              originalUnitPriceMinor: line.unitPriceMinor,
              sellingPlanId: null,
              attributes: plain
                ? []
                : [{ key: LINE_ATTRIBUTE, value: fixture.authorization.members[line.lineIndex]?.carrier ?? '' }],
            })),
          });
        },
      },
    });
    const cursor = async () =>
      (
        await pool.query<{ window_until: Date | null; last_error_class: string | null; completed: boolean }>(
          `SELECT window_until, last_error_class, watermark > clock_timestamp() - interval '1 minute' AS completed
           FROM purchase_reconciliation_cursors WHERE shop_id=$1 AND installation_generation=2`,
          [fixture.shopId],
        )
      ).rows[0];
    for (let attempt = 0; attempt < 20 && !(await cursor())?.completed; attempt++) await runner.discoverChanges(20);
    assert.deepEqual(await cursor(), { window_until: null, last_error_class: null, completed: true });
    assert.equal(admissions, 0, "Generation 2's checkout enforcement never admits generation 1's order");
    assert.deepEqual(
      recorded.filter((entry) => entry.orderId.startsWith('gid://shopify/Order/72000')),
      [
        { orderId: customized, exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED', bindings: 0 },
        { orderId: 'gid://shopify/Order/720002', exception: null, bindings: 0 },
      ],
    );
    const kept = await core.purchases.get({ ...scope1, installationGeneration: '2' }, purchaseId);
    assert.ok(kept && 'bindings' in kept);
    assert.equal(kept.bindings.length, 1);
    assert.equal(kept.observations.length, 2);
    assert.equal(kept.observations[0]?.exception, null);
  } finally {
    await db.destroy();
    await core.close();
  }
});

test("first discovery does not record a customized order created before the shop's first installation", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL }));
  const core = createDurableCore(pool);
  const shopId = randomUUID();
  try {
    const elsewhere = await purchaseFixture(db);
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, { shopId, shopDomain: `${shopId}.myshopify.com`, shopifyShopId: '9182736452' }),
    );
    await pool.query(
      `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
       VALUES($1,1,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`,
      [shopId],
    );
    const [{ activated }] = (
      await pool.query<{ activated: Date }>(
        'SELECT activated_at AS activated FROM installation_generations WHERE shop_id=$1 AND generation=1',
        [shopId],
      )
    ).rows as [{ activated: Date }];
    const preInstall = 'gid://shopify/Order/740001';
    const afterInstall = 'gid://shopify/Order/740002';
    const recorded: { orderId: string; exception: string | null }[] = [];
    const purchases = Object.assign(Object.create(core.purchases), {
      async reconcile(observation: Parameters<typeof core.purchases.reconcile>[0]) {
        recorded.push({ orderId: observation.order.orderId, exception: observation.exception });
        return core.purchases.reconcile(observation);
      },
    });
    const runner = createPurchaseRunner({
      core: Object.assign(Object.create(core), { purchases }),
      checkout: { admit: () => Promise.reject(new Error('This order needs no look at the store')) },
      orders: {
        async changes(target) {
          return {
            ...target,
            orders:
              target.shopId === shopId
                ? [preInstall, afterInstall].map((orderId) => ({ orderId, updatedAt: target.since }))
                : [],
            observedAt: target.until,
            nextCursor: null,
          };
        },
        async read(target) {
          const createdAt =
            target.orderId === preInstall
              ? new Date(+activated - 40 * 86400000).toISOString()
              : new Date(+activated + 1000).toISOString();
          return orderFixture({
            ...target,
            createdAt,
            updatedAt: createdAt,
            observedAt: new Date(Math.max(Date.now(), +activated + 2000)).toISOString(),
            currency: 'USD',
            totalPriceMinor: '2001',
            test: true,
            lines: elsewhere.quote.economics.lines.map((line) => ({
              lineId: `gid://shopify/LineItem/${target.orderId.slice(-6)}${line.lineIndex}`,
              productId: '101',
              variantId: line.variantId,
              quantity: 1,
              currentQuantity: 1,
              originalUnitPriceMinor: line.unitPriceMinor,
              sellingPlanId: null,
              attributes: [
                { key: LINE_ATTRIBUTE, value: elsewhere.authorization.members[line.lineIndex]?.carrier ?? '' },
              ],
            })),
          });
        },
      },
    });
    const cursor = async () =>
      (
        await pool.query<{ window_until: Date | null; last_error_class: string | null; completed: boolean }>(
          `SELECT window_until, last_error_class, watermark > clock_timestamp() - interval '1 minute' AS completed
           FROM purchase_reconciliation_cursors WHERE shop_id=$1 AND installation_generation=1`,
          [shopId],
        )
      ).rows[0];
    for (let attempt = 0; attempt < 20 && !(await cursor())?.completed; attempt++) await runner.discoverChanges(20);
    assert.deepEqual(await cursor(), { window_until: null, last_error_class: null, completed: true });
    assert.deepEqual(recorded, [
      { orderId: preInstall, exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE' },
      { orderId: afterInstall, exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE' },
    ]);
    const stored = await pool.query<{ order_id: string; exception: string | null }>(
      `SELECT o.order_id, b.exception FROM purchase_orders o JOIN purchase_observations b USING(purchase_id)
       WHERE o.shop_id=$1 ORDER BY o.order_id`,
      [shopId],
    );
    assert.deepEqual(stored.rows, [{ order_id: afterInstall, exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE' }]);
  } finally {
    await db.destroy();
    await core.close();
  }
});

test('an order the store check refuses is recorded, holds up no other, and gets its design once the store passes', {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL }));
  const core = createDurableCore(pool);
  try {
    const fixture = await purchaseFixture(db);
    const scope = { shopId: fixture.shopId, installationGeneration: '1', kind: 'merchant' as const };
    await pool.query("UPDATE installation_generations SET activated_at='2026-09-01T00:00:00Z' WHERE shop_id=$1", [
      fixture.shopId,
    ]);
    await pool.query(
      "INSERT INTO purchase_offer_payloads(shop_id,installation_generation,quote_id,collected_at,expires_at,payload,erased_at) VALUES($1,1,$2,'2026-09-29T11:00:00Z','2026-10-06T11:00:00Z',NULL,'2026-10-06T11:00:00Z')",
      [fixture.shopId, fixture.quote.quoteId],
    );
    await pool.query(
      `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
       VALUES($1,1,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_orders','synthetic','{}','{}')`,
      [fixture.shopId],
    );
    const refusedOrder = 'gid://shopify/Order/750001';
    const laterOrder = 'gid://shopify/Order/750002';
    const line = (index: number, lineId = `gid://shopify/LineItem/75000${index}`): VerifiedOrder['lines'][number] => {
      const economic = fixture.quote.economics.lines[index];
      assert.ok(economic);
      return {
        lineId,
        productId: '101',
        variantId: economic.variantId,
        quantity: 1,
        currentQuantity: 1,
        originalUnitPriceMinor: economic.unitPriceMinor,
        sellingPlanId: null,
        attributes: [{ key: LINE_ATTRIBUTE, value: fixture.authorization.members[index]?.carrier ?? '' }],
      };
    };
    let change: Partial<VerifiedOrder> = {};
    let store: Error | null = new StoreReleaseError('functions_not_blocking');
    let looks = 0;
    const runner = createPurchaseRunner({
      core,
      checkout: {
        async admit({ order }) {
          looks++;
          if (store) throw store;
          return { creatorAppId: 'gid://shopify/App/77', enforcementObservedAt: order.observedAt };
        },
      },
      orders: {
        async changes(target) {
          return {
            ...target,
            orders:
              target.shopId === fixture.shopId
                ? [refusedOrder, laterOrder].map((orderId) => ({ orderId, updatedAt: SINCE }))
                : [],
            observedAt: target.until,
            nextCursor: null,
          };
        },
        async read(target) {
          return orderFixture({
            ...target,
            createdAt: '2026-09-29T13:00:00.000Z',
            updatedAt: '2026-09-29T13:00:00.000Z',
            observedAt: new Date().toISOString(),
            currency: 'USD',
            totalPriceMinor: '2001',
            financialStatus: 'PAID',
            checkoutOrigin: {
              creatorAppId: 'gid://shopify/App/77',
              sourceName: 'web',
              checkoutTokenDigest: 'a'.repeat(64),
            },
            lines:
              target.orderId === refusedOrder
                ? [line(0), line(1)]
                : // A carrier that names no offer: recorded for review without a look at the store.
                  [{ ...line(0, 'gid://shopify/LineItem/750009'), attributes: [{ key: LINE_ATTRIBUTE, value: 'x' }] }],
            ...(target.orderId === refusedOrder ? change : {}),
          });
        },
      },
    });
    const discover = async () => {
      await pool.query(
        'UPDATE purchase_reconciliation_cursors SET next_attempt_at=clock_timestamp() WHERE shop_id=$1',
        [fixture.shopId],
      );
      const { rows } = await pool.query('SELECT clock_timestamp() AS at');
      const done = async () =>
        (
          await pool.query(
            'SELECT 1 FROM purchase_reconciliation_cursors WHERE shop_id=$1 AND watermark>=$2 AND window_until IS NULL',
            [fixture.shopId, rows[0].at],
          )
        ).rowCount === 1;
      for (let attempt = 0; attempt < 20 && !(await done()); attempt++) await runner.discoverChanges(20);
      assert.equal(await done(), true, 'the window completes');
    };
    const skips = async () =>
      (
        await pool.query(
          'SELECT order_id,failure_kind,resolved_at IS NOT NULL AS resolved FROM purchase_discovery_skips WHERE shop_id=$1',
          [fixture.shopId],
        )
      ).rows;
    const retry = async () => {
      await pool.query(
        "UPDATE purchase_discovery_skips SET skipped_at=skipped_at-interval '1 hour',last_attempt_at=last_attempt_at-interval '1 hour' WHERE shop_id=$1",
        [fixture.shopId],
      );
      await runner.retryDiscoverySkips(20);
    };
    const stored = async () => {
      const purchase = await core.purchases.getByOrder(scope, refusedOrder);
      assert.ok(purchase);
      return purchase;
    };

    await discover();
    const refused = await stored();
    assert.deepEqual(
      [refused.bindings.length, refused.observations[0]?.exception, refused.beingMatched, refused.firstPaidAt],
      [0, 'CHECKOUT_ENFORCEMENT_UNVERIFIED', true, null],
    );
    assert.ok(await core.purchases.getByOrder(scope, laterOrder), 'the later order is found too');
    const open = { order_id: refusedOrder, failure_kind: 'store_mismatch', resolved: false };
    assert.deepEqual(await skips(), [open]);
    await retry();
    assert.deepEqual(await skips(), [open]);
    assert.equal((await stored()).bindings.length, 0);

    store = null;
    await retry();
    assert.deepEqual(await skips(), [{ ...open, resolved: true }]);
    const matched = await stored();
    assert.deepEqual(
      [matched.bindings[0]?.lines.length, matched.observations[0]?.exception, matched.firstPaidAt],
      [2, null, '2026-09-29T13:00:00.000Z'],
    );

    store = new CheckoutUnverifiedError();
    looks = 0;
    const refund = {
      refundId: 'gid://shopify/Refund/750001',
      occurredAt: '2026-09-30T09:00:00.000Z',
      currency: 'USD',
      amountMinor: '2001',
      lines: [],
    };
    change = {
      updatedAt: '2026-09-30T10:00:00.000Z',
      cancelledAt: '2026-09-30T09:00:00.000Z',
      financialStatus: 'REFUNDED',
      refunds: [refund],
    };
    await discover();
    const cancelled = await stored();
    assert.deepEqual(cancelled.refunds, [refund]);
    assert.equal(cancelled.observations[0]?.cancelledAt, '2026-09-30T09:00:00.000Z');
    assert.equal(cancelled.observations[0]?.exception, null);

    change = {
      updatedAt: '2026-10-01T10:00:00.000Z',
      edited: true,
      lines: [line(0), line(1), line(1, 'gid://shopify/LineItem/750003')],
    };
    await discover();
    const edited = await stored();
    assert.equal(edited.observations[0]?.exception, 'UNSUPPORTED_ORDER_EDIT');
    assert.deepEqual(edited.bindings, matched.bindings, 'an added line gets no design');
    assert.equal(looks, 0);
  } finally {
    await db.destroy();
    await core.close();
  }
});
