import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { required } from './http-fixtures.mts';
import { type BuiltProcess, startBuilt } from './support/built-process.mts';
import { isolatedDatabase } from './support/isolated-database.mts';

const TAG = 'insignia_restart_';

function poolErrorEvents(output: string, databasePool: string) {
  return output
    .split('\n')
    .flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        return value && typeof value === 'object' ? [value as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    })
    .filter((entry) => entry.event === 'database_pool_client_error' && entry.databasePool === databasePool);
}

async function until(condition: () => Promise<boolean> | boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await delay(100);
  }
  return false;
}

test('built web and worker survive Postgres ending their connections and keep processing webhooks', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 90_000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the HTTP/PostgreSQL test');
  const database = await isolatedDatabase('insignia_restart');
  t.after(() => database.close());
  const { connectionString } = database;
  await installQueue(connectionString, 'pgboss');
  const tagged = (name: string) => {
    const url = new URL(connectionString);
    url.searchParams.set('application_name', `${TAG}${name}`);
    return url.href;
  };
  const secret = 'synthetic-webhook-hmac-test-secret';
  const metricsToken = 'synthetic-metrics-token';
  const server = await startBuilt(
    'web',
    {
      ...process.env,
      DATABASE_URL: tagged('web'),
      SHOPIFY_WEBHOOK_SECRET: secret,
      INSIGNIA_METRICS_TOKEN: metricsToken,
    },
    { webPackage: process.env.M5_WEB_PACKAGE, outputTail: Number.POSITIVE_INFINITY },
  );
  let worker: BuiltProcess | undefined;
  const pool = new Pool({ connectionString, max: 2 });
  const core = createDurableCore(new Pool({ connectionString, max: 2 }));
  const domain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n).toString();
  const body = Buffer.from(JSON.stringify({ id: Number(shopifyShopId), myshopify_domain: domain }));
  const deliver = async () => {
    const response = await fetch(`${server.url}/api/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-hmac-sha256': createHmac('sha256', secret).update(body).digest('base64'),
        'x-shopify-shop-domain': domain,
        'x-shopify-topic': 'app/uninstalled',
        'x-shopify-api-version': '2026-07',
        'x-shopify-webhook-id': randomUUID(),
        'x-shopify-triggered-at': new Date().toISOString(),
      },
      body,
    });
    assert.equal(response.status, 200, server.output());
    const { inboxId } = (await response.json()) as { inboxId: string };
    assert.ok(
      await until(
        async () =>
          (await pool.query('select state from pgboss.job where id = $1', [inboxId])).rows[0]?.state === 'completed',
        20_000,
      ),
      `worker did not complete the webhook job\n${worker?.output()}`,
    );
  };
  const alive = (process: BuiltProcess) => process.child.exitCode === null && process.child.signalCode === null;
  const exited = (process: BuiltProcess) => `exited (${process.child.exitCode ?? process.child.signalCode})`;
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, { shopId: randomUUID(), shopDomain: domain, shopifyShopId }),
    );
    worker = await startBuilt(
      'worker',
      {
        ...process.env,
        DATABASE_URL: tagged('worker'),
        APP_URL: 'https://synthetic.example',
        INSIGNIA_CREDENTIAL_KEY_ID: 'synthetic-k1',
        INSIGNIA_CREDENTIAL_KEY_BASE64: Buffer.alloc(32, 7).toString('base64'),
        SHOPIFY_CLIENT_ID: 'synthetic-client-id',
        SHOPIFY_CLIENT_SECRET: 'synthetic-client-secret',
      },
      { outputTail: Number.POSITIVE_INFINITY },
    );
    const ready = async (url: string) => {
      try {
        return (await fetch(`${url}/ready`)).status === 200;
      } catch {
        return false;
      }
    };
    const started = worker;
    assert.ok(await until(() => ready(started.url), 15_000), `worker not ready\n${started.output()}`);
    // pg closes idle clients only after 10 s.
    await deliver();

    const scrape = await fetch(`${server.url}/api/internal/metrics`, {
      headers: { authorization: `Bearer ${metricsToken}` },
    });
    assert.equal(scrape.status, 200, server.output());
    await scrape.arrayBuffer();

    const ended = await pool.query<{ application_name: string }>(
      `SELECT application_name FROM pg_stat_activity
        WHERE application_name LIKE $1 AND pg_terminate_backend(pid)`,
      [`${TAG}%`],
    );
    const names = new Set(ended.rows.map((row) => row.application_name));
    assert.ok(names.has(`${TAG}web`) && names.has(`${TAG}worker`), 'no web and worker backends to end');
    const logged = () =>
      poolErrorEvents(started.output(), 'worker-core').length > 0 &&
      poolErrorEvents(server.output(), 'web-runtime').length > 0;
    await until(() => logged() || !alive(server) || !alive(started), 10_000);
    await delay(1000);
    assert.ok(alive(started), `worker process ${exited(started)}\n${started.output()}`);
    assert.ok(alive(server), `web process ${exited(server)}\n${server.output()}`);
    assert.ok(logged(), `no database_pool_client_error line\n${started.output()}\n${server.output()}`);
    for (const [output, databasePool] of [
      [started.output(), 'worker-core'],
      [server.output(), 'web-runtime'],
    ] as const) {
      for (const entry of poolErrorEvents(output, databasePool)) {
        assert.equal(entry.level, 40);
        assert.deepEqual(Object.keys(entry).sort(), [
          'databasePool',
          'errorClass',
          'errorCode',
          'event',
          'level',
          'time',
        ]);
        assert.equal(entry.errorClass, 'DatabaseError');
        assert.equal(entry.errorCode, '57P01');
      }
      assert.doesNotMatch(output, /insignia-isolated-pg|postgresql:\/\/|application_name/);
    }

    assert.ok(await until(() => ready(started.url), 30_000), `worker did not recover\n${started.output()}`);
    await deliver();
    assert.equal(required(await fetch(`${server.url}/live`)).status, 200);
    assert.ok(alive(server) && alive(started));
  } finally {
    await worker?.stop();
    await server.stop();
    await core.close();
    await pool.end();
  }
});
