import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { expect, test } from 'vitest';
import { createDurableCore } from '../src/index.js';
import { migrationsThrough } from './fixtures/migrations-through.js';

const connectionString = process.env.DATABASE_URL;

async function fixture(url = connectionString) {
  const pool = new Pool({ connectionString: url });
  const core = createDurableCore(new Pool({ connectionString: url }));
  const close = async () => {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => core.close()),
      Promise.resolve().then(() => pool.end()),
    ]);
    const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Fixture connection cleanup failed');
  };
  const shopId = randomUUID();
  const shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n).toString();
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain,
        shopifyShopId,
        externalInstallationId: 'gid://shopify/AppInstallation/111',
      }),
    );
    const input = {
      shopDomain,
      topic: 'app/uninstalled',
      deliveryId: randomUUID(),
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: shopifyShopId, myshopify_domain: shopDomain })),
    };
    const receipt = await core.webhooks.receive(input);
    return {
      pool,
      core,
      shopId,
      input,
      receipt,
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Fixture setup and cleanup failed', { cause: error });
    }
    throw error;
  }
}

async function expire(pool: Pool, id: string) {
  // Shorten the fixture's deadline without changing immutable collection time.
  await pool.query(`UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$1`, [
    id,
  ]);
  await new Promise((resolve) => setTimeout(resolve, 40));
}

// DDL test hooks require their own relation: CREATE/DROP TRIGGER locks must not
// block other files' intentional installation/receipt transaction races.
async function isolatedHandoffFixture() {
  if (!connectionString) throw new Error('DATABASE_URL required');
  const admin = new Pool({ connectionString });
  const name = `m5handoff_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  let created = false;
  let isolated: Awaited<ReturnType<typeof fixture>> | undefined;
  const close = async () => {
    const failures: unknown[] = [];
    for (const cleanup of [
      () => isolated?.close(),
      () => (created ? admin.query(`DROP DATABASE ${name}`) : undefined),
      () => admin.end(),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Isolated fixture cleanup failed');
  };
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    created = true;
    await promisify(execFile)(
      `${root}node_modules/.bin/dbmate`,
      ['--no-dump-schema', '--migrations-dir', `${root}packages/database/migrations`, 'up'],
      { cwd: root, env: { ...process.env, DATABASE_URL: url.href }, timeout: 30_000 },
    );
    isolated = await fixture(url.href);
    return { ...isolated, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Isolated fixture setup and cleanup failed', { cause: error });
    }
    throw error;
  }
}

test('expired signed uninstall cannot resolve or deactivate the current installation', async () => {
  const f = await fixture();
  try {
    await expire(f.pool, f.receipt.id);
    expect(await f.core.webhooks.getById(f.receipt.id)).toMatchObject({ resolution: 'expired' });
    expect(await f.core.webhooks.processUninstall(f.receipt.id)).toBe('expired');
    expect(await f.core.webhooks.pendingUninstallIds(100)).not.toContain(f.receipt.id);
    expect(await f.core.tenants.getCurrentAdminInstallation(f.shopId)).toMatchObject({ active: true });
  } finally {
    await f.close();
  }
});

test('erased uninstall evidence keeps a typed fail-closed managed-installation fence', async () => {
  const f = await fixture();
  try {
    await expire(f.pool, f.receipt.id);
    // Synthetic historical erased state: the corrected executor cannot create it.
    await f.pool.query("UPDATE inbox_messages SET payload=''::bytea,erasure_state='erased' WHERE id=$1", [
      f.receipt.id,
    ]);
    const expected = await f.core.tenants.getManagedInstallationState(f.input.shopDomain);
    await expect(
      f.core.transactions.run((tx) =>
        f.core.tenants.ensureManagedInstallation(tx, {
          shopDomain: f.input.shopDomain,
          shopifyShopId: JSON.parse(f.input.rawBody.toString()).id,
          externalInstallationId: 'gid://shopify/AppInstallation/111',
          expected,
          observationStartedAt: new Date(f.input.triggeredAt.getTime() - 1),
        }),
      ),
    ).rejects.toMatchObject({ name: 'ManagedInstallationError', kind: 'state_changed' });
    expect(await f.core.tenants.getCurrentAdminInstallation(f.shopId)).toMatchObject({ active: true, generation: '1' });
  } finally {
    await f.close();
  }
});

test('bounded maintenance captures minimal uninstall facts and keeps overdue work visible', async () => {
  const f = await fixture();
  try {
    const unrelatedId = randomUUID();
    await f.pool.query(
      `INSERT INTO inbox_messages(id,source,payload,payload_sha256,received_at,retention_class,purge_after)
      VALUES($1,'other',$2,$3,clock_timestamp(),'shopify-webhook',clock_timestamp()+interval '20 milliseconds')`,
      [unrelatedId, Buffer.from('synthetic unrelated payload'), 'a'.repeat(64)],
    );
    await expire(f.pool, f.receipt.id);
    const before = await f.pool.query('SELECT purge_after,collected_at FROM inbox_messages WHERE id=$1', [
      f.receipt.id,
    ]);
    const erased = await f.core.webhooks.eraseExpiredPayloads(100);
    expect(erased.erasedIds).toContain(f.receipt.id);
    expect(erased.blockedUninstallIds).toContain(f.receipt.id);
    expect(erased.unresolvedExpiredIds).toContain(f.receipt.id);
    const rows = await f.pool.query(
      `SELECT octet_length(payload) AS bytes,erasure_state,state,last_error_class,
      purge_after,collected_at FROM inbox_messages WHERE id=$1`,
      [f.receipt.id],
    );
    expect(rows.rows[0]).toMatchObject({
      bytes: 0,
      erasure_state: 'erased',
      state: 'pending',
      last_error_class: null,
      purge_after: before.rows[0].purge_after,
      collected_at: before.rows[0].collected_at,
    });
    expect((await f.core.webhooks.eraseExpiredPayloads(100)).erasedIds).not.toContain(f.receipt.id);
    expect(
      (await f.pool.query('SELECT payload FROM inbox_messages WHERE id=$1', [unrelatedId])).rows[0].payload.toString(),
    ).toBe('synthetic unrelated payload');
    expect(await f.core.webhooks.processUninstall(f.receipt.id)).toBe('expired');
  } finally {
    await f.close();
  }
});

test('expired erased duplicate preserves its original deadline and never recreates retained bytes', async () => {
  const f = await fixture();
  try {
    await expire(f.pool, f.receipt.id);
    const before = (await f.pool.query('SELECT purge_after FROM inbox_messages WHERE id=$1', [f.receipt.id])).rows[0];
    // Synthetic historical erasure compatibility, not an authorized executor path.
    await f.pool.query("UPDATE inbox_messages SET payload=''::bytea,erasure_state='erased' WHERE id=$1", [
      f.receipt.id,
    ]);
    expect(await f.core.webhooks.receive(f.input)).toMatchObject({ kind: 'expired', id: f.receipt.id });
    const after = (
      await f.pool.query('SELECT purge_after,octet_length(payload) AS bytes FROM inbox_messages WHERE id=$1', [
        f.receipt.id,
      ])
    ).rows[0];
    expect(after).toEqual({ ...before, bytes: 0 });
    await expect(
      f.core.webhooks.receive({
        ...f.input,
        rawBody: Buffer.from(JSON.stringify({ id: '999', myshopify_domain: f.input.shopDomain })),
      }),
    ).rejects.toMatchObject({ name: 'ShopifyDeliveryConflictError' });
  } finally {
    await f.close();
  }
});

test('database wall clock is rechecked after an uninstall waits for the shop lock', async () => {
  const f = await fixture();
  const blocker = await f.pool.connect();
  let processing: Promise<string> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT shop_id FROM shops WHERE shop_id=$1 FOR NO KEY UPDATE', [f.shopId]);
    await f.pool.query(
      `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '250 milliseconds' WHERE id=$1`,
      [f.receipt.id],
    );
    processing = f.core.webhooks.processUninstall(f.receipt.id);
    // Observe a real lock wait, then let the database deadline pass while held.
    const deadline = Date.now() + 2_000;
    let waiting = false;
    while (Date.now() < deadline) {
      const { rows } = await f.pool.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%"shops"%') AS waiting`);
      if (rows[0].waiting) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await blocker.query('COMMIT');
    expect(await processing).toBe('expired');
    expect(await f.core.tenants.getCurrentAdminInstallation(f.shopId)).toMatchObject({ active: true });
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    if (processing) await processing;
    await f.close();
  }
});

test('durable handoff excludes expired callbacks and records expiration crossing queue acknowledgement', {
  timeout: 30_000,
}, async () => {
  const f = await isolatedHandoffFixture();
  const hook = `handoff_expiry_${randomUUID().replaceAll('-', '')}`;
  try {
    // Expire this fixture at the persisted ACK boundary, not before transport
    // starts on a loaded runner. Production code and its real DB clock stay intact.
    await f.pool.query(
      `CREATE FUNCTION ${hook}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.inbox_id=TG_ARGV[0]::uuid AND NEW.queue_handoff_state='confirmed' THEN
           UPDATE public.inbox_messages SET purge_after=clock_timestamp() WHERE id=NEW.inbox_id;
         END IF;
         RETURN NEW;
       END $$`,
    );
    const trigger = await f.pool.query(
      `SELECT format('CREATE TRIGGER %I AFTER UPDATE OF queue_handoff_state ON shopify_webhook_deliveries
        FOR EACH ROW EXECUTE FUNCTION %I(%L)', $1::text, $1::text, $2::text) AS command`,
      [hook, f.receipt.id],
    );
    await f.pool.query(trigger.rows[0].command);
    let calls = 0;
    const result = await f.core.webhooks.withQueueHandoff(f.receipt.id, async (state) => {
      expect(state).toBe('unconfirmed');
      calls++;
      return 'enqueued';
    });
    expect(result).toBe('expired');
    expect(
      await f.core.webhooks.withQueueHandoff(f.receipt.id, async () => {
        calls++;
        return 'enqueued';
      }),
    ).toBe('expired');
    expect(calls).toBe(1);
    const { rows } = await f.pool.query(
      'SELECT queue_handoff_state,queue_cleanup_pending FROM shopify_webhook_deliveries WHERE inbox_id=$1',
      [f.receipt.id],
    );
    expect(rows[0]).toEqual({ queue_handoff_state: 'confirmed', queue_cleanup_pending: true });
    expect(await f.core.webhooks.processUninstall(f.receipt.id)).toBe('expired');
  } finally {
    try {
      await f.pool.query(`DROP TRIGGER IF EXISTS ${hook} ON shopify_webhook_deliveries`);
      await f.pool.query(`DROP FUNCTION IF EXISTS ${hook}()`);
    } finally {
      await f.close();
    }
  }
});

test('real terminal queue failure is durable exhaustion without payload erasure or successful processing', async () => {
  const f = await fixture();
  try {
    expect(await f.core.webhooks.withQueueHandoff(f.receipt.id, async () => 'exhausted')).toBe('exhausted');
    let calls = 0;
    expect(
      await f.core.webhooks.withQueueHandoff(f.receipt.id, async () => {
        calls++;
        return 'enqueued';
      }),
    ).toBe('exhausted');
    expect(calls).toBe(0);
    expect(await f.core.webhooks.pendingUninstallIds(100)).not.toContain(f.receipt.id);
    const { rows } = await f.pool.query(
      'SELECT state,erasure_state,last_error_class,octet_length(payload) AS bytes FROM inbox_messages WHERE id=$1',
      [f.receipt.id],
    );
    expect(rows[0]).toMatchObject({
      state: 'failed',
      erasure_state: 'retained',
      last_error_class: 'webhook_queue_exhausted',
    });
    expect(rows[0].bytes).toBeGreaterThan(0);
    expect(await f.core.webhooks.processUninstall(f.receipt.id)).toBe('exhausted');
    expect(await f.core.tenants.getCurrentAdminInstallation(f.shopId)).toMatchObject({ active: true });
  } finally {
    await f.close();
  }
});

test.each(['pending', 'processed'])(
  'collection expiry captures mixed obligations without trusting unsigned uninstall topic in %s state',
  async (state) => {
    const f = await fixture();
    try {
      const rawBody = Buffer.from(
        JSON.stringify({
          ...JSON.parse(f.input.rawBody.toString()),
          customer: { id: '456' },
          orders_to_redact: ['789'],
          currency: 'EUR',
          total_price: '12.34',
        }),
      );
      const receipt = await f.core.webhooks.receive({ ...f.input, deliveryId: randomUUID(), rawBody });
      if (state === 'processed') {
        // Historical processed evidence only; quarantine cannot create this state.
        await f.pool.query("UPDATE inbox_messages SET state='processed' WHERE id=$1", [receipt.id]);
      }
      await expire(f.pool, receipt.id);
      const before = (
        await f.pool.query('SELECT payload,purge_after,state,erasure_state FROM inbox_messages WHERE id=$1', [
          receipt.id,
        ])
      ).rows[0];
      const result = await f.core.webhooks.eraseExpiredPayloads(100);
      expect(result.erasedIds).toContain(receipt.id);
      expect(result.blockedUninstallIds).toContain(receipt.id);
      expect(
        (
          await f.pool.query('SELECT payload,purge_after,state,erasure_state FROM inbox_messages WHERE id=$1', [
            receipt.id,
          ])
        ).rows[0],
      ).toEqual({ ...before, payload: Buffer.alloc(0), erasure_state: 'erased' });
      const captured = (
        await f.pool.query('select captured_fields from webhook_obligation_facts where inbox_id=$1', [receipt.id])
      ).rows[0].captured_fields;
      expect(captured).toMatchObject({
        customer: { id: '456' },
        orders_to_redact: ['789'],
        currency: 'EUR',
        total_price: '12.34',
      });
      expect(before.payload).toEqual(rawBody);
      expect(before.state).toBe(state);
    } finally {
      await f.close();
    }
  },
);

test.each(['customers/data_request', 'customers/redact', 'shop/redact'])(
  'unfulfilled expired %s receipt captures minimal identity and remains unresolved',
  async (topic) => {
    const f = await fixture();
    try {
      const receipt = await f.core.webhooks.receive({
        ...f.input,
        topic,
        deliveryId: randomUUID(),
        rawBody: Buffer.from(JSON.stringify({ customer: { id: '456' }, orders_to_redact: ['789'] })),
      });
      await expire(f.pool, receipt.id);
      const before = (await f.pool.query('SELECT payload,purge_after FROM inbox_messages WHERE id=$1', [receipt.id]))
        .rows[0];
      const result = await f.core.webhooks.eraseExpiredPayloads(100);
      expect(result.erasedIds).toContain(receipt.id);
      expect(result.blockedPrivacyIds).toContain(receipt.id);
      const { rows } = await f.pool.query(
        'SELECT state,erasure_state,octet_length(payload) AS bytes,purge_after<clock_timestamp() AS overdue FROM inbox_messages WHERE id=$1',
        [receipt.id],
      );
      expect(rows[0]).toMatchObject({ state: 'pending', erasure_state: 'erased', overdue: true });
      expect(rows[0].bytes).toBe(0);
      expect(
        (await f.pool.query('SELECT payload,purge_after FROM inbox_messages WHERE id=$1', [receipt.id])).rows[0],
      ).toEqual({ ...before, payload: Buffer.alloc(0) });
      expect(
        (await f.pool.query('select captured_fields from webhook_obligation_facts where inbox_id=$1', [receipt.id]))
          .rows[0].captured_fields,
      ).toMatchObject({ customer: { id: '456' }, orders_to_redact: ['789'] });
      expect(await f.core.webhooks.getById(receipt.id)).toMatchObject({ resolution: 'expired' });
    } finally {
      await f.close();
    }
  },
);

test.each(['orders/paid', 'orders/create', 'refunds/create'])(
  'expired unsupported %s and uninstall minimal facts both survive',
  async (topic) => {
    const f = await fixture();
    try {
      const receipt = await f.core.webhooks.receive({
        ...f.input,
        topic,
        deliveryId: randomUUID(),
        rawBody: Buffer.from(
          JSON.stringify({ id: '123', currency: 'EUR', total_price: '12.34', transaction_ids: ['456'] }),
        ),
      });
      expect(await f.core.webhooks.getById(receipt.id)).toMatchObject({ state: 'pending' });
      await expire(f.pool, receipt.id);
      const before = (await f.pool.query('SELECT payload,purge_after FROM inbox_messages WHERE id=$1', [receipt.id]))
        .rows[0];
      await expire(f.pool, f.receipt.id);
      const result = await f.core.webhooks.eraseExpiredPayloads(100);
      expect(result.erasedIds).toContain(receipt.id);
      expect(result.blockedUnsupportedIds).toContain(receipt.id);
      expect(result.blockedUninstallIds).toContain(f.receipt.id);
      expect(
        (await f.pool.query('SELECT payload,purge_after FROM inbox_messages WHERE id=$1', [receipt.id])).rows[0],
      ).toEqual({ ...before, payload: Buffer.alloc(0) });
      expect(
        (await f.pool.query('select captured_fields from webhook_obligation_facts where inbox_id=$1', [receipt.id]))
          .rows[0].captured_fields,
      ).toMatchObject({ id: '123', currency: 'EUR', total_price: '12.34', transaction_ids: ['456'] });
      expect(
        (
          await f.pool.query(
            'SELECT state,erasure_state,purge_after<clock_timestamp() AS overdue FROM inbox_messages WHERE id=$1',
            [receipt.id],
          )
        ).rows[0],
      ).toEqual({ state: 'pending', erasure_state: 'erased', overdue: true });
      expect(
        (
          await f.pool.query('SELECT octet_length(payload) AS bytes,erasure_state FROM inbox_messages WHERE id=$1', [
            f.receipt.id,
          ])
        ).rows[0],
      ).toEqual({ bytes: 0, erasure_state: 'erased' });
    } finally {
      await f.close();
    }
  },
);

// #488: an order delivery whose processing failed and exhausted its attempts
// (7 Nov: a missing grant rolled back ingestion) and whose bytes were then
// erased at the 7-day retention. Only recorded evidence of the topic's own
// effect closes it; a discovery watermark alone never does.
type Fixture = Awaited<ReturnType<typeof fixture>>;
const ORDER = '7570906415387';

async function orderDelivery(f: Fixture, topic: string, state: 'failed' | 'processed' = 'failed') {
  const receipt = await f.core.webhooks.receive({
    ...f.input,
    topic,
    deliveryId: randomUUID(),
    rawBody: Buffer.from(JSON.stringify(topic === 'refunds/create' ? { id: '99', order_id: ORDER } : { id: ORDER })),
  });
  await f.pool.query(
    state === 'failed'
      ? `UPDATE inbox_messages SET state='failed',attempts=5,last_error_class='PURCHASE_RECONCILIATION_UNAVAILABLE' WHERE id=$1`
      : `UPDATE inbox_messages SET state='processed' WHERE id=$1`,
    [receipt.id],
  );
  return receipt.id;
}

/** Discovery's completed window ends `offset` after the receipt arrived. */
async function discoveredThrough(f: Fixture, inboxId: string, offset: string) {
  await f.pool.query(
    `INSERT INTO purchase_reconciliation_cursors(shop_id,installation_generation,watermark)
     SELECT shop_id,installation_generation,received_at+$2::interval FROM inbox_messages WHERE id=$1
     ON CONFLICT(shop_id,installation_generation) DO UPDATE SET watermark=EXCLUDED.watermark`,
    [inboxId, offset],
  );
}

/** The order is recorded, created `age` before the receipt arrived; returns its purchase ID. */
async function orderRecorded(f: Fixture, inboxId: string, age: string) {
  const purchaseId = randomUUID();
  await f.pool.query(
    `INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor)
     SELECT $2,shop_id,installation_generation,$3,received_at-$4::interval,'USD',2050
     FROM inbox_messages WHERE id=$1`,
    [inboxId, purchaseId, `gid://shopify/Order/${ORDER}`, age],
  );
  return purchaseId;
}

async function paidRecorded(f: Fixture, purchaseId: string) {
  await f.pool.query(
    `INSERT INTO purchase_paid_facts(purchase_id,shop_id,installation_generation,occurred_at)
     SELECT purchase_id,shop_id,installation_generation,order_created_at FROM purchase_orders WHERE purchase_id=$1`,
    [purchaseId],
  );
}

/** Discovery observed the order `offset` after the receipt arrived. */
async function observed(f: Fixture, purchaseId: string, inboxId: string, offset: string) {
  await f.pool.query(
    `INSERT INTO purchase_observations(observation_id,shop_id,installation_generation,purchase_id,source_updated_at,observed_at,digest,financial_status)
     SELECT $3,purchase.shop_id,purchase.installation_generation,purchase.purchase_id,inbox.received_at,
       inbox.received_at+$4::interval,$5,'PAID'
     FROM purchase_orders purchase, inbox_messages inbox WHERE purchase.purchase_id=$1 AND inbox.id=$2`,
    [purchaseId, inboxId, randomUUID(), offset, randomUUID().replaceAll('-', '').repeat(2)],
  );
}

async function expireAll(f: Fixture, ids: string[]) {
  await f.pool.query(
    `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=ANY($1::uuid[])`,
    [ids],
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
}

const receiptAudit = (f: Fixture, id: string) =>
  f.pool
    .query(
      `SELECT inbox.state,inbox.attempts,inbox.last_error_class,inbox.erasure_state,inbox.purge_after,
        facts.captured_fields,facts.fulfill_by,facts.facts_erased_at
       FROM inbox_messages inbox JOIN webhook_obligation_facts facts ON facts.inbox_id=inbox.id WHERE inbox.id=$1`,
      [id],
    )
    .then((result) => result.rows[0]);

const isOpen = async (f: Fixture, id: string) =>
  (await f.core.webhooks.eraseExpiredPayloads(100)).blockedUnsupportedIds.includes(id);

test('the three 7 Nov failed order deliveries close on the recorded order, paid fact and later observation (#488)', async () => {
  const f = await fixture();
  try {
    const updated = await orderDelivery(f, 'orders/updated');
    const paid = await orderDelivery(f, 'orders/paid');
    const created = await orderDelivery(f, 'orders/create');
    const ids = [updated, paid, created];
    await expireAll(f, ids);
    const first = await f.core.webhooks.eraseExpiredPayloads(100);
    expect(first.erasedIds).toEqual(expect.arrayContaining(ids));
    expect(first.blockedUnsupportedIds).toEqual(expect.arrayContaining(ids));
    // As on rewrite-dev: discovery recorded #1005 (created 2 s before the
    // first delivery), its paid fact and one observation about 90 minutes later.
    const purchase = await orderRecorded(f, updated, '2 seconds');
    await paidRecorded(f, purchase);
    await observed(f, purchase, created, '90 minutes');
    const audits = await Promise.all(ids.map((id) => receiptAudit(f, id)));
    for (let pass = 0; pass < 2; pass++) {
      const result = await f.core.webhooks.eraseExpiredPayloads(100);
      for (const id of ids) expect(result.blockedUnsupportedIds).not.toContain(id);
    }
    // Honest closure: still failed with the original reason and attempts,
    // never relabelled processed; only the 7-day bytes are gone.
    expect(await Promise.all(ids.map((id) => receiptAudit(f, id)))).toEqual(audits);
    for (const audit of audits)
      expect(audit).toMatchObject({
        state: 'failed',
        attempts: 5,
        last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
        erasure_state: 'erased',
        captured_fields: { id: ORDER },
        facts_erased_at: null,
      });
    // No retry path remains: the purchase runner never reselects them.
    const hints = (await f.core.purchases.selectPurchaseRecoveryHints(100)).map((hint) => hint.inboxId);
    for (const id of ids) expect(hints).not.toContain(id);
  } finally {
    await f.close();
  }
});

test.each(['orders/create', 'orders/paid', 'orders/updated'])(
  'expired failed %s stays open until the evidence of its own effect is recorded (#488)',
  async (topic) => {
    const f = await fixture();
    try {
      const id = await orderDelivery(f, topic);
      await expireAll(f, [id]);
      expect(await isOpen(f, id)).toBe(true);
      // A discovery watermark past the receipt is no evidence.
      await discoveredThrough(f, id, '1 hour');
      expect(await isOpen(f, id)).toBe(true);
      const purchase = await orderRecorded(f, id, '1 day');
      expect(await isOpen(f, id)).toBe(topic !== 'orders/create');
      if (topic === 'orders/paid') {
        await paidRecorded(f, purchase);
        expect(await isOpen(f, id)).toBe(false);
      }
      if (topic === 'orders/updated') {
        // An observation from before the receipt arrived did not read this change.
        await observed(f, purchase, id, '-1 minute');
        expect(await isOpen(f, id)).toBe(true);
        await observed(f, purchase, id, '1 second');
        expect(await isOpen(f, id)).toBe(false);
      }
      expect(await receiptAudit(f, id)).toMatchObject({ state: 'failed', attempts: 5 });
    } finally {
      await f.close();
    }
  },
);

test('stalled discovery: a watermark that jumps past a payment it could no longer read keeps the receipt open (#488)', async () => {
  const f = await fixture();
  try {
    // Order created day 0 and recorded then; paid day 55 (delivery failed);
    // discovery stalled from day 50 to 70, when Shopify no longer returns
    // the order, yet its watermark now passes the receipt.
    const paid = await orderDelivery(f, 'orders/paid');
    const updated = await orderDelivery(f, 'orders/updated');
    const purchase = await orderRecorded(f, paid, '55 days');
    await observed(f, purchase, paid, '-5 days');
    await discoveredThrough(f, paid, '15 days');
    await expireAll(f, [paid, updated]);
    for (let pass = 0; pass < 2; pass++) {
      expect(await isOpen(f, paid)).toBe(true);
      expect(await isOpen(f, updated)).toBe(true);
    }
  } finally {
    await f.close();
  }
});

test('expired failed refunds/create stays open even with every order fact recorded (#488)', async () => {
  const f = await fixture();
  try {
    const id = await orderDelivery(f, 'refunds/create');
    const purchase = await orderRecorded(f, id, '1 day');
    await paidRecorded(f, purchase);
    await observed(f, purchase, id, '1 hour');
    await discoveredThrough(f, id, '1 hour');
    await expireAll(f, [id]);
    expect(await isOpen(f, id)).toBe(true);
    expect(await receiptAudit(f, id)).toMatchObject({ state: 'failed', erasure_state: 'erased' });
  } finally {
    await f.close();
  }
});

test.each(['orders/create', 'orders/paid', 'orders/updated', 'refunds/create'])(
  'expired processed %s is not an outstanding obligation (#488)',
  async (topic) => {
    const f = await fixture();
    try {
      const id = await orderDelivery(f, topic, 'processed');
      await expireAll(f, [id]);
      const result = await f.core.webhooks.eraseExpiredPayloads(100);
      expect(result.erasedIds).toContain(id);
      expect(result.blockedUnsupportedIds).not.toContain(id);
      expect(await receiptAudit(f, id)).toMatchObject({ state: 'processed', erasure_state: 'erased' });
    } finally {
      await f.close();
    }
  },
);

test('a closed failed order delivery reopens once the 180-day fact erasure removes its order ID (#488)', async () => {
  const f = await fixture();
  try {
    const id = await orderDelivery(f, 'orders/paid');
    await paidRecorded(f, await orderRecorded(f, id, '1 day'));
    await expireAll(f, [id]);
    expect(await isOpen(f, id)).toBe(false);
    await f.pool.query('UPDATE webhook_obligation_facts SET forget_after=clock_timestamp() WHERE inbox_id=$1', [id]);
    // An alert that returns is acceptable; a silent closure without evidence is not.
    expect(await isOpen(f, id)).toBe(true);
    expect(await receiptAudit(f, id)).toMatchObject({ captured_fields: {}, state: 'failed' });
  } finally {
    await f.close();
  }
});

test('unindexed overdue Shopify bytes remain an explicit unknown blocker', async () => {
  const f = await fixture();
  try {
    const id = randomUUID();
    const payload = Buffer.from('synthetic unknown payload');
    await f.pool.query(
      `INSERT INTO inbox_messages(id,source,payload,payload_sha256,received_at,retention_class,purge_after)
      VALUES($1,'shopify',$2,$3,clock_timestamp(),'shopify-webhook',clock_timestamp()+interval '20 milliseconds')`,
      [id, payload, createHash('sha256').update(payload).digest('hex')],
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const before = (await f.pool.query('SELECT payload,purge_after FROM inbox_messages WHERE id=$1', [id])).rows[0];
    await expire(f.pool, f.receipt.id);
    const result = await f.core.webhooks.eraseExpiredPayloads(100);
    expect(result.blockedUnknownIds).toContain(id);
    expect(result.blockedUnsupportedIds).not.toContain(id);
    expect(result.blockedPrivacyIds).not.toContain(id);
    expect(result.blockedUninstallIds).toContain(f.receipt.id);
    expect((await f.pool.query('SELECT payload,purge_after FROM inbox_messages WHERE id=$1', [id])).rows[0]).toEqual({
      ...before,
      payload: Buffer.alloc(0),
    });
    expect(
      (
        await f.pool.query(
          'SELECT state,erasure_state,purge_after<clock_timestamp() AS overdue FROM inbox_messages WHERE id=$1',
          [id],
        )
      ).rows[0],
    ).toEqual({ state: 'pending', erasure_state: 'erased', overdue: true });
  } finally {
    await f.close();
  }
});

test('unqualified uninstall facts remain bounded without extending collection deadlines', async () => {
  const f = await fixture();
  try {
    await expire(f.pool, f.receipt.id);
    const before = (
      await f.pool.query('SELECT payload,purge_after,state,erasure_state FROM inbox_messages WHERE id=$1', [
        f.receipt.id,
      ])
    ).rows[0];
    const result = await f.core.webhooks.eraseExpiredPayloads(1);
    expect(result.erasedIds).toHaveLength(1);
    expect(result.blockedUninstallIds.length).toBeLessThanOrEqual(1);
    // Diagnostic samples are independently bounded per category, while counts
    // include all immutable obligations rather than only the first sample.
    expect(result.blockedPrivacyIds.length).toBeLessThanOrEqual(1);
    expect(result.blockedUnknownIds.length).toBeLessThanOrEqual(1);
    expect(result.blockedUnsupportedIds.length).toBeLessThanOrEqual(1);
    expect(
      (
        await f.pool.query('SELECT payload,purge_after,state,erasure_state FROM inbox_messages WHERE id=$1', [
          f.receipt.id,
        ])
      ).rows[0],
    ).toEqual({ ...before, payload: Buffer.alloc(0), erasure_state: 'erased' });
  } finally {
    await f.close();
  }
});

test('deadline is checked after waiting for the inbox row before quarantine resolution', async () => {
  const f = await fixture();
  const blocker = await f.pool.connect();
  let processing: Promise<string> | undefined;
  try {
    await f.pool.query(
      `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '250 milliseconds' WHERE id=$1`,
      [f.receipt.id],
    );
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM inbox_messages WHERE id=$1 FOR UPDATE', [f.receipt.id]);
    processing = f.core.webhooks.processUninstall(f.receipt.id);
    const deadline = Date.now() + 2_000;
    let waiting = false;
    while (Date.now() < deadline) {
      const { rows } = await f.pool.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%"inbox_messages"%') AS waiting`);
      if (rows[0].waiting) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await blocker.query('COMMIT');
    expect(await processing).toBe('expired');
    expect(await f.core.tenants.getCurrentAdminInstallation(f.shopId)).toMatchObject({ active: true });
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    if (processing) await processing;
    await f.close();
  }
});

test('retention migration preserves legacy ambiguity, new defaults and populated rollback fences', async () => {
  if (!connectionString) throw new Error('Owned PostgreSQL DATABASE_URL is required');
  const admin = new Pool({ connectionString });
  const name = `m5retention_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(connectionString);
  url.pathname = '/' + name;
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const execute = promisify(execFile);
  const rehearsal = await migrationsThrough(`${root}packages/database/migrations`, '20261011000100', 19);
  const migrate = (direction: string) =>
    execute(root + 'node_modules/.bin/dbmate', ['--no-dump-schema', '--migrations-dir', rehearsal, direction], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: url.href },
      timeout: 30_000,
    });
  let pool: Pool | undefined;
  let fresh: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate('up');
    await migrate('rollback'); // Empty minimal-fact relation19 can roll back.
    await migrate('rollback'); // Unselected transport diagnostic44 can roll back.
    await migrate('rollback'); // Rehearse original43 legacy reservation contract.
    pool = new Pool({ connectionString: url.href });
    expect(
      (
        await pool.query(`SELECT column_name FROM information_schema.columns
      WHERE table_name='shopify_webhook_deliveries' AND column_name='queue_handoff_state'`)
      ).rowCount,
    ).toBe(0);
    const legacyId = randomUUID();
    const body = Buffer.from(JSON.stringify({ id: '123', myshopify_domain: null }));
    await pool.query(
      `INSERT INTO inbox_messages(id,source,external_delivery_id,payload,payload_sha256,received_at,retention_class,purge_after)
      VALUES($1::text::uuid,'shopify',$1::text,$2,$3,clock_timestamp(),'shopify-webhook',clock_timestamp()+interval '7 days')`,
      [legacyId, body, createHash('sha256').update(body).digest('hex')],
    );
    await pool.query(
      `INSERT INTO shopify_webhook_deliveries(inbox_id,shop_domain,delivery_id,topic,api_version,triggered_at)
      VALUES($1::text::uuid,'legacy.myshopify.com',$1::text,'app/uninstalled','2026-07',clock_timestamp())`,
      [legacyId],
    );
    await migrate('up');
    expect(
      (await pool.query('SELECT queue_handoff_state FROM shopify_webhook_deliveries WHERE inbox_id=$1', [legacyId]))
        .rows[0].queue_handoff_state,
    ).toBe('unknown');
    fresh = await fixture(url.href);
    expect(
      (
        await pool.query('SELECT queue_handoff_state FROM shopify_webhook_deliveries WHERE inbox_id=$1', [
          fresh.receipt.id,
        ])
      ).rows[0].queue_handoff_state,
    ).toBe('unconfirmed');
    expect(
      await fresh.core.webhooks.withQueueHandoff(legacyId, async (state) => {
        expect(state).toBe('unknown');
        return 'missing';
      }),
    ).toBe('missing');
    await migrate('rollback'); // No minimal facts captured.
    await migrate('rollback'); // No selection occurred:44 has no progress to erase.
    await expect(migrate('rollback')).rejects.toThrow('durable webhook queue evidence prevents rollback');
    expect((await pool.query("SELECT version FROM schema_migrations WHERE version='20261009000100'")).rowCount).toBe(1);
    expect(
      (await pool.query('SELECT queue_handoff_state FROM shopify_webhook_deliveries WHERE inbox_id=$1', [legacyId]))
        .rows[0].queue_handoff_state,
    ).toBe('exhausted');
  } finally {
    await fresh?.close();
    await pool?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name);
    await admin.end();
    await rm(rehearsal, { recursive: true, force: true });
  }
}, 60_000);

test('recovery selection migration44 preserves progress and grants only its transport column', async () => {
  if (!connectionString) throw new Error('Owned PostgreSQL DATABASE_URL is required');
  const admin = new Pool({ connectionString });
  const name = `m5recovery_migration_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const rehearsal = await migrationsThrough(`${root}packages/database/migrations`, '20261011000100', 19);
  const migrate = (direction: string) =>
    promisify(execFile)(
      `${root}node_modules/.bin/dbmate`,
      ['--no-dump-schema', '--migrations-dir', rehearsal, direction],
      { cwd: root, env: { ...process.env, DATABASE_URL: url.href }, timeout: 30_000 },
    );
  let pool: Pool | undefined;
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    // This fixed NOLOGIN transport group is local fixture provisioning; production
    // installer/role ownership remains separate from schema qualification.
    await admin.query(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='insignia_queue_consume')
      THEN CREATE ROLE insignia_queue_consume NOLOGIN; END IF; END $$`);
    await admin.query(`CREATE DATABASE ${name}`);
    await migrate('up');
    await migrate('rollback');
    await migrate('up');
    pool = new Pool({ connectionString: url.href });
    expect(
      (
        await pool.query(`SELECT has_column_privilege('insignia_queue_consume','shopify_webhook_deliveries','queue_recovery_selected_at','UPDATE') AS selected,
      has_column_privilege('insignia_queue_consume','shopify_webhook_deliveries','delivery_id','UPDATE') AS identity`)
      ).rows[0],
    ).toEqual({ selected: true, identity: false });
    f = await fixture(url.href);
    expect(await f.core.webhooks.pendingUninstallIds(100)).toContain(f.receipt.id);
    expect(
      (
        await pool.query('SELECT queue_recovery_selected_at FROM shopify_webhook_deliveries WHERE inbox_id=$1', [
          f.receipt.id,
        ])
      ).rows[0].queue_recovery_selected_at,
    ).toBeNull();
    const before = (
      await pool.query('SELECT payload,purge_after,state,attempts FROM inbox_messages WHERE id=$1', [f.receipt.id])
    ).rows[0];
    await expect(f.core.webhooks.selectUninstallRecoveryIds(0)).rejects.toThrow('Invalid uninstall recovery limit');
    await expect(f.core.webhooks.selectUninstallRecoveryIds(101)).rejects.toThrow('Invalid uninstall recovery limit');
    expect(await f.core.webhooks.selectUninstallRecoveryIds(1)).toEqual([f.receipt.id]);
    expect(
      (
        await pool.query(
          'SELECT queue_handoff_state,isfinite(queue_recovery_selected_at) AS finite FROM shopify_webhook_deliveries WHERE inbox_id=$1',
          [f.receipt.id],
        )
      ).rows[0],
    ).toEqual({ queue_handoff_state: 'unconfirmed', finite: true });
    expect(
      (await pool.query('SELECT payload,purge_after,state,attempts FROM inbox_messages WHERE id=$1', [f.receipt.id]))
        .rows[0],
    ).toEqual(before);
    await migrate('rollback'); // Empty minimal-fact relation19 leaves44 rehearsal exact.
    await expect(migrate('rollback')).rejects.toThrow('durable webhook recovery selection evidence prevents rollback');
    expect((await pool.query("SELECT version FROM schema_migrations WHERE version='20261009000200'")).rowCount).toBe(1);
    expect((await f.core.tenants.getCurrentAdminInstallation(f.shopId))?.active).toBe(true);
  } finally {
    await f?.close();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.end();
    await rm(rehearsal, { recursive: true, force: true });
  }
}, 60_000);

test.runIf(Boolean(connectionString))(
  'queue cleanup moves on to the next expired receipt once one is cleaned (#1138)',
  async () => {
    const f = await isolatedHandoffFixture();
    try {
      const ids = [f.receipt.id];
      for (let n = 0; n < 2; n++)
        ids.push((await f.core.webhooks.receive({ ...f.input, deliveryId: randomUUID() })).id);
      for (const id of ids) await expire(f.pool, id);
      await f.core.webhooks.eraseExpiredPayloads(100);

      const cleaned: string[] = [];
      for (let n = 0; n < 3; n++) cleaned.push(...(await f.core.webhooks.cleanupExpiredQueueJobs(1, async () => true)));
      expect(cleaned.sort()).toEqual(ids.sort());
      expect(await f.core.webhooks.cleanupExpiredQueueJobs(1, async () => true)).toEqual([]);
    } finally {
      await f.close();
    }
  },
  60_000,
);
