import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { isolatedDatabase } from '../../web/test/support/isolated-database.mts';
import { createWorkerDatabase } from '../dist/database.js';

test('worker core and pinned queue complete overlapping demand within a four-session LOGIN ceiling', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 30000,
}, async () => {
  const allocated = process.env.DATABASE_URL;
  assert(allocated);
  const source = new URL(allocated);
  const ownsCluster = /^\/tmp\/insignia-isolated-pg-/.test(source.searchParams.get('host') ?? '');
  if (!ownsCluster) {
    // The CI PostgreSQL service is separately admitted; never edit its host HBA.
    assert.equal(process.env.INSIGNIA_REQUIRE_POSTGRES_TEST, '1');
    assert.equal(source.username, 'synthetic_runtime_owner');
    assert.equal(source.pathname, '/insignia_test');
    assert.ok(['localhost', '127.0.0.1'].includes(source.hostname));
  }
  const database = await isolatedDatabase('worker_budget');
  const endpoint = database.connectionString;
  const owner = new Pool({ connectionString: endpoint });
  const login = `budget_${randomUUID().replaceAll('-', '')}`;
  const password = randomBytes(32).toString('hex');
  const hba = ownsCluster ? (await owner.query('SHOW hba_file')).rows[0].hba_file : undefined;
  const previous = hba ? await readFile(hba, 'utf8') : undefined;
  let hbaChanged = false;
  let roleCreated = false;
  let worker: ReturnType<typeof createWorkerDatabase> | undefined;
  const pending: Promise<unknown>[] = [];
  const seed = createDurableCore(new Pool({ connectionString: endpoint }));
  try {
    await installQueue(endpoint);
    await owner.query(await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8'));
    await owner.query("SET password_encryption='scram-sha-256'");
    await owner.query(`CREATE ROLE ${login} LOGIN CONNECTION LIMIT 4 PASSWORD '${password}'`);
    roleCreated = true;
    await owner.query(`GRANT insignia_queue_consume TO ${login}`);
    if (hba && previous !== undefined) {
      await writeFile(hba, `local all ${login} scram-sha-256\n${previous}`);
      hbaChanged = true;
      await owner.query('SELECT pg_reload_conf()');
    }
    assert.equal(
      (await owner.query("SELECT rolpassword LIKE 'SCRAM-SHA-256$%' AS scram FROM pg_authid WHERE rolname=$1", [login]))
        .rows[0].scram,
      true,
    );
    const url = new URL(endpoint);
    url.username = login;
    url.password = password;
    // Prove authentication is SCRAM rather than the fixture's default trust.
    const wrong = new URL(url);
    wrong.password = randomBytes(32).toString('hex');
    const denied = new Pool({ connectionString: wrong.href });
    try {
      await assert.rejects(denied.query('SELECT 1'), { code: '28P01' });
    } finally {
      await denied.end();
    }
    worker = createWorkerDatabase(url.href, {
      currentKeyId: 'synthetic-k1',
      keys: { 'synthetic-k1': Buffer.alloc(32, 7) },
    });
    assert.deepEqual((await worker.pool.query('SELECT session_user,current_user')).rows[0], {
      session_user: login,
      current_user: login,
    });
    assert.equal(
      (await owner.query('SELECT rolconnlimit FROM pg_roles WHERE rolname=$1', [login])).rows[0].rolconnlimit,
      4,
    );
    const shopId = randomUUID();
    await seed.transactions.run((tx) =>
      seed.tenants.createShop(tx, {
        shopId,
        shopDomain: `m${randomUUID().replaceAll('-', '')}.myshopify.com`,
        shopifyShopId: (BigInt(`0x${shopId.replaceAll('-', '').slice(0, 12)}`) + 1n).toString(),
      }),
    );
    const shop = (await owner.query('SELECT shop_domain,shopify_shop_id FROM shops WHERE shop_id=$1', [shopId]))
      .rows[0];
    const receipt = await seed.webhooks.receive({
      shopDomain: shop.shop_domain,
      deliveryId: randomUUID(),
      topic: 'app/uninstalled',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: Number(shop.shopify_shop_id), myshopify_domain: shop.shop_domain })),
    });
    await worker.queue.start();
    // Owner holds a gate. Three independent core reads overlap queue demand;
    // bounded pools must queue excess work instead of opening a fifth session.
    await owner.query('SELECT pg_advisory_lock(7142981)');
    for (let i = 0; i < 3; i++) {
      const read = worker.pool.query('SELECT pg_advisory_xact_lock_shared(7142981)');
      read.catch(() => {});
      pending.push(read);
    }
    let blocked = 0;
    for (let i = 0; i < 100; i++) {
      blocked = Number(
        (await owner.query("SELECT count(*) FROM pg_stat_activity WHERE usename=$1 AND wait_event='advisory'", [login]))
          .rows[0].count,
      );
      if (blocked >= 2) break;
      await delay(10);
    }
    assert.ok(blocked >= 2, 'core reads reached the database gate');
    const queue = worker.queue;
    const sends = Array.from({ length: 6 }, () => queue.enqueueRefresh(randomUUID(), 1));
    const results = await Promise.allSettled(sends);
    assert.deepEqual(
      results.filter((r) => r.status === 'rejected'),
      [],
      'queue overlap must not exceed LOGIN ceiling (53300)',
    );
    await owner.query('SELECT pg_advisory_unlock_all()');
    await Promise.all(pending);
    await worker.queue.work({
      async processInbox() {
        return undefined;
      },
      async refreshCredential() {
        return undefined;
      },
    });
    // Real handoff holds its own core transaction while calling the separate queue pool.
    const overlap = await Promise.all([
      worker.queue.ensureWebhookEnqueued(receipt.id),
      worker.core.tenants.getActiveProviderScope({ shopId, installationGeneration: '1' }),
      ...Array.from({ length: 6 }, () => queue.enqueueRefresh(randomUUID(), 1)),
    ]);
    assert.deepEqual(overlap[0], { inboxId: receipt.id, status: 'enqueued' });
    assert.equal(overlap[1]?.shopId, shopId);
    assert.deepEqual(await worker.queue.ensureWebhookEnqueued(receipt.id), {
      inboxId: receipt.id,
      status: 'already_enqueued',
    });
    assert.equal(await worker.queue.checkDurableReady(), true);
    assert.ok(
      Number((await owner.query('SELECT count(*) FROM pg_stat_activity WHERE usename=$1', [login])).rows[0].count) <= 4,
    );
  } finally {
    await owner.query('SELECT pg_advisory_unlock_all()');
    await Promise.allSettled(pending);
    await worker?.queue.stop();
    await worker?.core.close();
    await seed.close();
    if (hbaChanged && hba && previous !== undefined) {
      await writeFile(hba, previous);
      await owner.query('SELECT pg_reload_conf()');
    }
    if (roleCreated) {
      await owner.query(`DROP OWNED BY ${login}`);
      await owner.query(`DROP ROLE ${login}`);
    }
    await owner.end();
    await database.close();
  }
});
