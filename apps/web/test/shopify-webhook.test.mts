import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { PgBoss as Schema48PgBoss } from 'pg-boss-v48';
import { installQueue, queueUpgradeSql } from '../../../scripts/database/install-queue.mts';
import { QUEUE_POLICY, REFRESH_QUEUE, WEBHOOK_QUEUE } from '../../worker/dist/queue-contract.js';
import { record, required, text } from './http-fixtures.mts';
import { type BuiltProcess, startBuilt } from './support/built-process.mts';
import { isolatedDatabase } from './support/isolated-database.mts';

async function upgradeExistingQueue(connectionString: string) {
  const owner = new Pool({ connectionString });
  const oldQueue = new Schema48PgBoss({ connectionString, supervise: false, schedule: false });
  const version = async () => (await owner.query('select version from pgboss.version')).rows[0]?.version;
  // pg-boss reformats its copies of the function between releases; compare the code, not its layout.
  const createQueueSource = async () =>
    String(
      (await owner.query("select prosrc from pg_proc where oid='pgboss.create_queue(text,jsonb)'::regprocedure"))
        .rows[0]?.prosrc,
    )
      .replace(/\s+/g, ' ')
      .trim();
  const aclSql = await readFile(new URL('../../../deployment/m5-runtime/queue-acl.sql', import.meta.url), 'utf8');
  const acl = async () => (await owner.query(aclSql)).rows.map(({ line }) => line);
  const jobs = async () =>
    (await owner.query('select name,id,state,data,retry_count,created_on,start_after from pgboss.job order by id'))
      .rows;
  try {
    try {
      await oldQueue.start();
      assert.equal(await version(), 48);
      await oldQueue.createQueue(WEBHOOK_QUEUE, QUEUE_POLICY);
      await oldQueue.createQueue(REFRESH_QUEUE, QUEUE_POLICY);
      assert.ok(await oldQueue.send(WEBHOOK_QUEUE, { inboxId: randomUUID() }));
      const retry = await oldQueue.send(REFRESH_QUEUE, { shopId: randomUUID(), installationGeneration: 1 });
      assert.ok(retry);
      assert.equal((await oldQueue.fetch(REFRESH_QUEUE))[0]?.id, retry);
      await oldQueue.fail(REFRESH_QUEUE, retry);
    } finally {
      await oldQueue.stop();
    }
    const expected = await jobs();
    assert.deepEqual(expected.map(({ state }) => state).sort(), ['created', 'retry']);
    const schema48CreateQueue = await createQueueSource();
    const schema48Acl = await acl();
    assert.ok(schema48Acl.includes('function|pgboss.create_queue(text,jsonb)|PUBLIC|EXECUTE'));

    // Fail at the index build, after the DDL. The version, function and jobs must roll back together.
    await owner.query('create table pgboss.job_common_i18 (id integer)');
    await assert.rejects(installQueue(connectionString, 'pgboss', 'upgrade-from-48'), { code: '42P07' });
    assert.equal(await version(), 48);
    assert.equal(await createQueueSource(), schema48CreateQueue);
    assert.deepEqual(await jobs(), expected);
    await owner.query('drop table pgboss.job_common_i18');

    // The runbook's dry run: the printed SQL with its COMMIT swapped for ROLLBACK changes nothing.
    const dryRun = queueUpgradeSql()
      .replace(/^\\set .*\n/, '')
      .replace(/^COMMIT;$/m, 'ROLLBACK;');
    await owner.query(dryRun);
    assert.equal(await version(), 48);
    assert.equal(await createQueueSource(), schema48CreateQueue);

    const upgraded = async () => {
      await installQueue(connectionString, 'pgboss', 'upgrade-from-48');
      assert.equal(await version(), 49);
      assert.notEqual(await createQueueSource(), schema48CreateQueue);
      assert.deepEqual(await jobs(), expected);
      const indexes = await owner.query(`
        select c.relname, i.indisready, i.indisvalid
        from pg_index i join pg_class c on c.oid=i.indexrelid
        where i.indrelid='pgboss.job_common'::regclass and c.relname = 'job_common_i18'
      `);
      assert.deepEqual(indexes.rows, [{ relname: 'job_common_i18', indisready: true, indisvalid: true }]);
      assert.deepEqual(await acl(), schema48Acl);
    };
    await upgraded();
    await assert.rejects(installQueue(connectionString, 'pgboss', 'upgrade-from-48'), /Expected queue schema 48/);

    // pg-boss's own reverse restores schema 48 exactly, keeping the jobs, and the upgrade applies again.
    await installQueue(connectionString, 'pgboss', 'rollback-to-48');
    assert.equal(await version(), 48);
    assert.equal(await createQueueSource(), schema48CreateQueue);
    assert.equal((await owner.query("select to_regclass('pgboss.job_common_i18') as index")).rows[0]?.index, null);
    assert.deepEqual(await jobs(), expected);
    assert.deepEqual(await acl(), schema48Acl);
    await assert.rejects(installQueue(connectionString, 'pgboss', 'rollback-to-48'), /Expected queue schema 49/);
    await upgraded();

    // Only the seeded transport rows are synthetic. Leave the built process test its own inbox-linked jobs.
    await owner.query('delete from pgboss.job where id = any($1::uuid[])', [expected.map(({ id }) => id)]);
  } finally {
    await owner.end();
  }
}

test('built HTTP ingress authenticates raw bytes and durably deduplicates through the upgraded queue', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 60_000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the HTTP/PostgreSQL test');
  const database = await isolatedDatabase();
  t.after(() => database.close());
  const { connectionString } = database;
  await upgradeExistingQueue(connectionString);
  const secret = 'synthetic-webhook-hmac-test-secret';
  const server = await startBuilt(
    'web',
    {
      ...process.env,
      DATABASE_URL: connectionString,
      SHOPIFY_WEBHOOK_SECRET: secret,
      INSIGNIA_METRICS_TOKEN: 'synthetic-metrics-token',
    },
    { webPackage: process.env.M5_WEB_PACKAGE },
  );
  const pool = new Pool({ connectionString });
  const core = createDurableCore(new Pool({ connectionString }));
  const domain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopId = randomUUID();
  const shopifyShopId = (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n).toString();
  let worker: BuiltProcess | undefined;
  const id = randomUUID();
  const body = Buffer.from(JSON.stringify({ id: Number(shopifyShopId), myshopify_domain: domain }));
  const headers = {
    'content-type': 'application/json',
    'x-shopify-hmac-sha256': createHmac('sha256', secret).update(body).digest('base64'),
    'x-shopify-shop-domain': domain,
    'x-shopify-topic': 'app/uninstalled',
    'x-shopify-api-version': '2026-07',
    'x-shopify-webhook-id': id,
    'x-shopify-triggered-at': new Date().toISOString(),
  };
  const endpoint = `${server.url}/api/webhooks/shopify`;
  try {
    assert.equal((await fetch(`${server.url}/live`)).status, 200, server.output());
    const invalid = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'x-shopify-hmac-sha256': `${'A'.repeat(43)}=` },
      body,
    });
    assert.equal(invalid.status, 401);
    assert.equal(required(await fetch(`${server.url}/api/internal/metrics`)).status, 403);
    await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain: domain, shopifyShopId }));
    headers['x-shopify-triggered-at'] = new Date().toISOString();
    const first = await fetch(endpoint, { method: 'POST', headers, body });
    assert.equal(first.status, 200);
    const receipt = await first.json();
    const replay = await fetch(endpoint, { method: 'POST', headers, body });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { inboxId: receipt.inboxId, status: 'duplicate' });
    const changedBody = Buffer.from(
      JSON.stringify({ id: Number(shopifyShopId), myshopify_domain: domain, changed: true }),
    );
    for (const conflict of [
      { headers: { ...headers, 'x-shopify-topic': 'shop/update' }, body },
      {
        headers: {
          ...headers,
          'x-shopify-triggered-at': new Date(Date.parse(headers['x-shopify-triggered-at']) + 1000).toISOString(),
        },
        body,
      },
      {
        headers: {
          ...headers,
          'x-shopify-hmac-sha256': createHmac('sha256', secret).update(changedBody).digest('base64'),
        },
        body: changedBody,
      },
    ]) {
      const response = await fetch(endpoint, { method: 'POST', ...conflict });
      assert.equal(response.status, 503);
    }
    const rows = await pool.query('select id, payload from inbox_messages where id = $1', [receipt.inboxId]);
    assert.equal(rows.rowCount, 1);
    assert.deepEqual(rows.rows[0].payload, body);
    const route = await pool.query(
      'select inbox_id from shopify_webhook_deliveries where shop_domain = $1 and delivery_id = $2',
      [domain, id],
    );
    assert.equal(route.rows[0]?.inbox_id, receipt.inboxId);
    const thirdReplay = await fetch(endpoint, { method: 'POST', headers, body });
    assert.equal(thirdReplay.status, 200);
    assert.equal(text(record(await thirdReplay.json()).inboxId), receipt.inboxId);
    const metricsResponse = await fetch(`${server.url}/api/internal/metrics`, {
      headers: { authorization: 'Bearer synthetic-metrics-token' },
    });
    assert.equal(metricsResponse.status, 200);
    const metrics = await metricsResponse.text();
    assert.match(metrics, /insignia_webhook_total\{outcome="rejected"\} 4/);
    assert.match(metrics, /insignia_webhook_total\{outcome="received"\} 1/);
    assert.match(metrics, /insignia_webhook_total\{outcome="duplicate"\} 2/);
    assert.match(metrics, /insignia_inbox_ingress_resolution_total\{outcome="unresolved"\} 3/);
    assert.match(metrics, /insignia_unresolved_inbox_backlog 1/);
    worker = await startBuilt('worker', {
      ...process.env,
      DATABASE_URL: connectionString,
      APP_URL: 'https://synthetic.example',
      INSIGNIA_CREDENTIAL_KEY_ID: 'synthetic-k1',
      INSIGNIA_CREDENTIAL_KEY_BASE64: Buffer.alloc(32, 7).toString('base64'),
      SHOPIFY_CLIENT_ID: 'synthetic-client-id',
      SHOPIFY_CLIENT_SECRET: 'synthetic-client-secret',
    });
    let workerReady = false;
    for (let i = 0; i < 100; i++) {
      if (worker.child.exitCode !== null) break;
      try {
        if (required(await fetch(`${worker.url}/ready`)).status === 200) {
          workerReady = true;
          break;
        }
      } catch {
        /* worker starting */
      }
      await delay(100);
    }
    assert.ok(workerReady, 'worker did not reach durable readiness');
    let completed = false;
    for (let i = 0; i < 100; i++) {
      const job = await pool.query('select state from pgboss.job where id=$1', [receipt.inboxId]);
      if (job.rows[0]?.state === 'completed') {
        completed = true;
        break;
      }
      await delay(100);
    }
    assert.ok(completed, 'worker did not settle quarantine transport');
    assert.equal(required(await core.tenants.getCurrentAdminInstallation(shopId)).active, true);
    assert.equal(required(await core.webhooks.getById(receipt.inboxId)).state, 'pending');
    assert.equal(required(await core.webhooks.getById(receipt.inboxId)).resolution, 'unqualified');
    assert.equal(required(await core.webhooks.getById(receipt.inboxId)).installationGeneration, null);
    const completedReplay = await fetch(endpoint, { method: 'POST', headers, body });
    assert.equal(completedReplay.status, 200);
    assert.deepEqual(await completedReplay.json(), { inboxId: receipt.inboxId, status: 'duplicate' });
    assert.equal(
      required(
        await pool.query('select count(*)::int as n from inbox_messages where external_delivery_id = $1', [
          `${domain}:${id}`,
        ]),
      ).rows[0].n,
      1,
    );
  } finally {
    await worker?.stop();
    await server.stop();
    await core.close();
    await pool.end();
  }
});
