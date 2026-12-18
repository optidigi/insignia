import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { createDurableCore } from '@insignia/database';
import { createObservability } from '@insignia/observability';
import { Pool } from 'pg';
import { createWorkerFailureReporter } from '../dist/failure-detail.js';
import { createDurableWorkerHandlers } from '../dist/handlers.js';
import { createWorkerProductPresence } from '../dist/product-presence.js';
import { createWorkerReconciliation } from '../dist/reconciliation.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';
import { queueFixture } from './support/queue-fixture.mts';

const connectionString = process.env.DATABASE_URL;
const postgres = { skip: !connectionString && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1', timeout: 60_000 };
type Input = Parameters<typeof createWorkerProductPresence>[0];

test('#945: the presence sweep is on by default, off with its switch, and refuses an unknown value at startup', () => {
  const core = durableCoreFixture({});
  const credentials: Input['credentials'] = { acquire: async () => ({ kind: 'missing' }) };
  assert.ok(createWorkerProductPresence({ core, env: {}, credentials }));
  assert.ok(createWorkerProductPresence({ core, env: { INSIGNIA_PRODUCT_PRESENCE_SWEEP: 'on' }, credentials }));
  assert.equal(
    createWorkerProductPresence({ core, env: { INSIGNIA_PRODUCT_PRESENCE_SWEEP: 'off' }, credentials }),
    undefined,
  );
  assert.throws(
    () => createWorkerProductPresence({ core, env: { INSIGNIA_PRODUCT_PRESENCE_SWEEP: 'yes' }, credentials }),
    /INSIGNIA_PRODUCT_PRESENCE_SWEEP/,
  );
});

test('#945: a products/delete receipt is processed through its own handler, never deferred', async () => {
  const outcomes = ['marked', 'unknown_product', 'malformed', 'stale', 'unresolved', 'already_processed'] as const;
  for (const outcome of outcomes) {
    const processed: string[] = [];
    const core = durableCoreFixture({
      webhooks: {
        getById: async (id) => ({
          kind: 'duplicate',
          id,
          shopId: null,
          installationGeneration: null,
          topic: 'products/delete',
          shopDomain: 'example.myshopify.com',
          state: 'pending',
          resolution: 'stale',
        }),
      },
      productPresence: {
        processDeleteInbox: async (id) => {
          processed.push(id);
          return outcome;
        },
      },
    });
    const handlers = createDurableWorkerHandlers(core, { refresh: async () => assert.fail('no refresh') } as never);
    const id = randomUUID();
    assert.equal(
      await handlers.processInbox(id, { jobId: id, attempt: 0, signal: new AbortController().signal }),
      undefined,
    );
    assert.deepEqual(processed, [id]);
  }
});

test('#945: the reconciliation loop runs the presence sweep and reports its failure', async () => {
  const lines: Record<string, unknown>[] = [];
  const observability = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    }),
  });
  let runs = 0;
  const reconciliation = createWorkerReconciliation({
    // Every other pass meets a database that refuses it and reports its own class.
    core: durableCoreFixture({}),
    queue: queueFixture({ observability }),
    productPresence: {
      async runOnce() {
        runs += 1;
        throw new Error('synthetic presence failure');
      },
    },
  });
  await reconciliation.runOnce();
  await reconciliation.stop();
  assert.equal(runs, 1);
  assert.ok(
    lines.some((line) => line.event === 'queue_job_rejected' && line.errorClass === 'PRODUCT_PRESENCE_UNAVAILABLE'),
  );
});

test(
  '#945: the sweep marks missing products, checks present ones and writes nothing on any failed read',
  postgres,
  async () => {
    assert.ok(connectionString);
    const pool = new Pool({ connectionString });
    const core = createDurableCore(new Pool({ connectionString }));
    try {
      // Setups other tests left due would compete for the 5 shops of a pass.
      await pool.query(
        'UPDATE product_configs SET shopify_checked_at=clock_timestamp() WHERE shopify_deleted_at IS NULL',
      );
      const shops = new Map<string, { shopId: string; domain: string; gid: string; products: string[] }>();
      let product = 600_000_000 + Math.floor(Math.random() * 1_000_000);
      async function shop(name: string, count: number, credentialState = 'active') {
        const shopId = randomUUID();
        const domain = `m${shopId.replaceAll('-', '')}.myshopify.com`;
        const shopifyShopId = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 13)}`).toString();
        await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain: domain, shopifyShopId }));
        await pool.query(
          `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
         VALUES($1,1,$2,clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_products','synthetic',$3,$3)`,
          [shopId, credentialState, credentialState === 'reauth-required' ? null : '{}'],
        );
        const products: string[] = [];
        // A pass takes unchecked setups in config ID order, so the first product is always in the first pass.
        for (const configId of Array.from({ length: count }, () => randomUUID()).sort()) {
          const number = String(product++);
          products.push(number);
          await pool.query(
            `INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value)
           VALUES($1,$2,$3,'m5-merchant-draft-v1','{}')`,
            [shopId, configId, number],
          );
        }
        const entry = { shopId, domain, gid: `gid://shopify/Shop/${shopifyShopId}`, products };
        shops.set(name, entry);
        return entry;
      }
      const healthy = await shop('healthy', 101);
      const errors = await shop('errors', 1);
      const mismatch = await shop('mismatch', 1);
      const thrown = await shop('thrown', 1);
      const reauth = await shop('reauth', 1, 'reauth-required');
      const byDomain = new Map([...shops.values()].map((entry) => [entry.domain, entry]));
      const acquired: string[] = [];
      const requests: { shop: string; ids: string[] }[] = [];
      const failures: unknown[] = [];
      let now = 1_000_000;
      const presence = createWorkerProductPresence({
        core,
        env: {},
        clock: () => now,
        credentials: {
          async acquire(scope) {
            acquired.push(scope.shopId);
            const entry = [...shops.values()].find((item) => item.shopId === scope.shopId);
            if (!entry) return { kind: 'missing' };
            return {
              kind: 'usable',
              shopDomain: entry.domain,
              accessToken: 'synthetic',
              accessExpiresAt: new Date(Date.now() + 3_600_000),
            };
          },
        },
        onFailure: (failure) => failures.push(failure),
        fetchImpl: async (url, init) => {
          const domain = new URL(String(url)).hostname;
          const entry = byDomain.get(domain);
          const ids = (JSON.parse(String(init?.body)) as { variables: { ids: string[] } }).variables.ids;
          requests.push({ shop: domain, ids });
          if (entry === thrown) throw new TypeError('synthetic network failure');
          if (entry === errors)
            return new Response(
              JSON.stringify({
                errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }],
                data: { shop: { id: entry.gid }, nodes: ids.map(() => null) },
              }),
            );
          const shopGid = entry === mismatch ? 'gid://shopify/Shop/1' : entry?.gid;
          // The first of the healthy shop's products is gone; every other product exists.
          return new Response(
            JSON.stringify({
              data: {
                shop: { id: shopGid },
                nodes: ids.map((id) => (id === `gid://shopify/Product/${healthy.products[0]}` ? null : { id })),
              },
            }),
          );
        },
      });
      assert.ok(presence);
      await presence.runOnce();
      const state = async (entry: { shopId: string }) =>
        (
          await pool.query<{ product: string; deleted: boolean; checked: boolean }>(
            `SELECT external_product_id AS product, shopify_deleted_at IS NOT NULL AS deleted,
             shopify_checked_at IS NOT NULL AS checked FROM product_configs WHERE shop_id=$1 ORDER BY external_product_id`,
            [entry.shopId],
          )
        ).rows;
      // One request per shop; the healthy shop sends its first 100 ids.
      const healthyRequests = requests.filter((request) => request.shop === healthy.domain);
      assert.equal(healthyRequests.length, 1);
      assert.equal(healthyRequests[0]?.ids.length, 100);
      const healthyState = await state(healthy);
      assert.deepEqual(
        healthyState.filter((row) => row.deleted).map((row) => row.product),
        [healthy.products[0]],
      );
      assert.equal(healthyState.filter((row) => row.checked).length, 99);
      // GraphQL errors, another shop's answer and a thrown read write nothing and are reported.
      for (const entry of [errors, mismatch, thrown])
        assert.deepEqual(await state(entry), [{ product: entry.products[0], deleted: false, checked: false }]);
      assert.equal(failures.length, 3);
      // A shop whose credential needs reauthorization is never read.
      assert.equal(acquired.includes(reauth.shopId), false);
      assert.deepEqual(await state(reauth), [{ product: reauth.products[0], deleted: false, checked: false }]);

      // The next pass (a full batch keeps the sweep going) finishes the healthy shop and leaves failed shops alone.
      requests.length = 0;
      now += 30_000;
      await presence.runOnce();
      assert.deepEqual(
        requests.map((request) => [request.shop, request.ids.length]),
        [[healthy.domain, 1]],
      );
      assert.equal((await state(healthy)).filter((row) => row.checked).length, 100);
      // Nothing is due now, so the sweep rests before it selects again.
      requests.length = 0;
      now += 30_000;
      await presence.runOnce();
      assert.deepEqual(requests, []);
    } finally {
      await Promise.all([core.close(), pool.end()]);
    }
  },
);

test('#945: a failed presence read is reported for its installation', async () => {
  const lines: Record<string, unknown>[] = [];
  const logger = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    }),
  }).logger;
  const shopId = randomUUID();
  const report = createWorkerFailureReporter({
    core: { credentials: { metadata: async () => undefined } },
    logger,
  });
  const presence = createWorkerProductPresence({
    core: durableCoreFixture({
      productPresence: {
        selectDue: async () => [
          { shopId, installationGeneration: '1', shopGid: 'gid://shopify/Shop/7', productIds: ['1'] },
        ],
        apply: async () => assert.fail('a failed read writes nothing'),
      },
    }),
    env: {},
    credentials: { acquire: async () => ({ kind: 'reauth_required' }) },
    onFailure: (failure) => void report('PRODUCT_PRESENCE_UNAVAILABLE', failure),
  });
  await presence?.runOnce();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    lines.map((line) => [line.event, line.errorClass, line.shopId, line.failureKind]),
    [['queue_job_rejected', 'PRODUCT_PRESENCE_UNAVAILABLE', shopId, 'credential.reauth_required']],
  );
});

test('#945: a failed due-setup selection rests the sweep, so a database fault is reported once per rest', async () => {
  let now = 1_000_000;
  let selects = 0;
  let failing = true;
  const presence = createWorkerProductPresence({
    core: durableCoreFixture({
      productPresence: {
        selectDue: async () => {
          selects += 1;
          if (failing) throw new Error('column "shopify_deleted_at" does not exist');
          return [];
        },
      },
    }),
    env: {},
    credentials: { acquire: async () => assert.fail('nothing is due') },
    clock: () => now,
  });
  await assert.rejects(presence!.runOnce(), /shopify_deleted_at/);
  // The reconciliation loop ticks every 30 seconds; within the rest no selection runs and nothing is reported.
  now += 30_000;
  await presence!.runOnce();
  now += 4 * 60_000;
  await presence!.runOnce();
  assert.equal(selects, 1);
  // After the rest the sweep tries again.
  failing = false;
  now += 60_000;
  await presence!.runOnce();
  assert.equal(selects, 2);
});
