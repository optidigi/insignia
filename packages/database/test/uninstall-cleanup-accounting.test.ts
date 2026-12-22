import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, test } from 'vitest';
import { createDurableCore } from '../src/index.js';

test.each([false, true])(
  'generic scope cannot become fresh after expiry during a shop lock wait (erased=%s)',
  async (erased) => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    const shopId = randomUUID(),
      shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
    const provider = (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n).toString();
    const receipt = await core.webhooks.receive({
      shopDomain,
      topic: 'app/uninstalled',
      apiVersion: '2026-07',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: provider, myshopify_domain: shopDomain })),
    });
    const blocker = await pool.connect();
    let snapshot: Promise<unknown> | undefined;
    try {
      await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId: provider }));
      await blocker.query('BEGIN');
      await blocker.query('SELECT shop_id FROM shops WHERE shop_id=$1 FOR UPDATE', [shopId]);
      snapshot = pool.query('SELECT public.snapshot_generic_uninstall_scope($1)', [receipt.id]);
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await pool.query(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%SELECT public.snapshot_generic_uninstall_scope%') AS waiting",
        );
        if (result.rows[0].waiting) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await pool.query('UPDATE inbox_messages SET purge_after=clock_timestamp() WHERE id=$1', [receipt.id]);
      if (erased)
        await pool.query("UPDATE inbox_messages SET payload=''::bytea,erasure_state='erased' WHERE id=$1", [
          receipt.id,
        ]);
      await blocker.query('COMMIT');
      await snapshot;
      expect(
        (await pool.query('SELECT 1 FROM generic_uninstall_scopes WHERE inbox_id=$1', [receipt.id])).rowCount,
      ).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      if (snapshot) await snapshot;
      await core.close();
      await pool.end();
    }
  },
);

test('generic cleanup accounting freezes its local ceiling and cannot use an old callback to cover an active reinstall', async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
  const shopId = randomUUID(),
    shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const provider = (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n).toString();
  const delivery = (body: unknown, topic = 'app/uninstalled') => ({
    shopDomain,
    topic,
    apiVersion: '2026-07',
    deliveryId: randomUUID(),
    triggeredAt: new Date(),
    eventId: null,
    name: null,
    rawBody: Buffer.from(JSON.stringify(body)),
  });
  const shopBody = { id: provider, myshopify_domain: shopDomain };
  async function destination(generation: string, externalInstallationId: string) {
    const digest = createHash('sha256').update(randomBytes(32)).digest('hex');
    const scope = { shopId, installationGeneration: generation, externalInstallationId, capabilityDigest: digest };
    await core.uninstallLifecycle.reserve(scope);
    await core.uninstallLifecycle.dispatch(scope);
    return digest;
  }
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId,
        shopDomain,
        shopifyShopId: provider,
        externalInstallationId: 'gid://shopify/AppInstallation/111',
      }),
    );
    const oldDigest = await destination('1', 'gid://shopify/AppInstallation/111');
    const first = await core.webhooks.receive(delivery(shopBody));
    await core.transactions.run((tx) =>
      core.tenants.startInstallation(tx, shopId, 'gid://shopify/AppInstallation/222'),
    );
    const currentDigest = await destination('2', 'gid://shopify/AppInstallation/222');
    const second = await core.webhooks.receive(delivery(shopBody));
    const privacy = await core.webhooks.receive(
      delivery({ shop_id: provider, shop_domain: shopDomain }, 'shop/redact'),
    );
    expect((await core.customerPrivacy.processInbox(privacy.id)).kind).toBe('SHOP_ERASURE_BLOCKED');
    const old = await core.webhooks.receive({ ...delivery(shopBody), uninstallCapabilityDigest: oldDigest });
    expect(await core.webhooks.processUninstall(old.id)).toBe('stale');
    await core.uninstallPrivacy.recoverPending();
    await core.uninstallLifecycle.coverGenericCleanup();
    expect((await core.webhooks.getById(first.id))?.state).toBe('processed');
    expect((await core.webhooks.getById(second.id))?.state).toBe('pending');
    expect(await core.tenants.getCurrentAdminInstallation(shopId)).toMatchObject({ generation: '2', active: true });
    const current = await core.webhooks.receive({ ...delivery(shopBody), uninstallCapabilityDigest: currentDigest });
    expect(await core.webhooks.processUninstall(current.id)).toBe('deactivated');
    await core.uninstallPrivacy.recoverPending();
    await core.uninstallLifecycle.coverGenericCleanup();
    // Generation 1 is fenced and generation 2 has its own authenticated
    // callback: the generic receipt resolves, but claims no privacy cleanup.
    expect((await core.webhooks.getById(second.id))?.state).toBe('processed');
    expect(
      (await pool.query('SELECT classification FROM generic_uninstall_dispositions WHERE inbox_id=$1', [second.id]))
        .rows,
    ).toEqual([]);
    expect(
      (await pool.query('SELECT erasure_state FROM inbox_messages WHERE id=$1', [second.id])).rows[0].erasure_state,
    ).toBe('retained');
    expect(
      (await pool.query('SELECT operation FROM customer_privacy_receipts WHERE inbox_id=$1', [privacy.id])).rows,
    ).toEqual([{ operation: 'SHOP_ERASURE_BLOCKED' }]);
    await core.transactions.run((tx) =>
      core.tenants.startInstallation(tx, shopId, 'gid://shopify/AppInstallation/333'),
    );
    await core.uninstallLifecycle.coverGenericCleanup();
    expect(await core.tenants.getCurrentAdminInstallation(shopId)).toMatchObject({ generation: '3', active: true });
  } finally {
    await core.close();
    await pool.end();
  }
});

type Harness = Awaited<ReturnType<typeof harness>>;
async function harness() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
  const shopId = randomUUID(),
    shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const provider = (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n).toString();
  const shopBody = { id: provider, myshopify_domain: shopDomain };
  const delivery = (body: unknown, topic = 'app/uninstalled', uninstallCapabilityDigest?: string) => ({
    shopDomain,
    topic,
    apiVersion: '2026-07',
    deliveryId: randomUUID(),
    triggeredAt: new Date(),
    eventId: null,
    name: null,
    rawBody: Buffer.from(JSON.stringify(body)),
    ...(uninstallCapabilityDigest ? { uninstallCapabilityDigest } : {}),
  });
  let installation = 100;
  const install = async () => {
    const externalInstallationId = `gid://shopify/AppInstallation/${++installation}`;
    const generation = await core.transactions.run(async (tx) => {
      if (installation === 101) {
        await core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId: provider, externalInstallationId });
        return '1';
      }
      return core.tenants.startInstallation(tx, shopId, externalInstallationId);
    });
    const digest = createHash('sha256').update(randomBytes(32)).digest('hex');
    const scope = { shopId, installationGeneration: generation, externalInstallationId, capabilityDigest: digest };
    await core.uninstallLifecycle.reserve(scope);
    await core.uninstallLifecycle.dispatch(scope);
    return digest;
  };
  return {
    pool,
    core,
    shopId,
    install,
    /** Shopify's two deliveries per uninstall: the generic app-wide one first, then the private one. */
    async uninstall(digest: string, processPrivate = true) {
      const generic = await core.webhooks.receive(delivery(shopBody));
      const authenticated = await core.webhooks.receive(delivery(shopBody, 'app/uninstalled', digest));
      if (processPrivate) expect(await core.webhooks.processUninstall(authenticated.id)).toBe('deactivated');
      return generic.id;
    },
    shopRedact: () => core.webhooks.receive(delivery({ shop_id: provider, shop_domain: shopDomain }, 'shop/redact')),
    /** The three cleanup steps, repeated: other test files share the database, and their expired rows can fill a batch. */
    async expireRoute(id: string) {
      for (let round = 0; round < 50; round++) {
        await core.webhooks.eraseExpiredPayloads(100);
        await core.webhooks.cleanupExpiredQueueJobs(100, async () => true);
        await pool.query('SELECT public.expire_shopify_webhook_routes(100)');
        const { rowCount } = await pool.query('SELECT 1 FROM shopify_expired_transport WHERE inbox_id=$1', [id]);
        if (rowCount) return;
      }
      throw new Error('The webhook route did not expire');
    },
    state: async (id: string) =>
      (
        await pool.query(
          `SELECT e.state,e.erasure_state,
             EXISTS(SELECT 1 FROM generic_uninstall_dispositions d WHERE d.inbox_id=e.id) AS disposition
           FROM inbox_messages e WHERE e.id=$1`,
          [id],
        )
      ).rows[0],
    async close() {
      await core.close();
      await pool.end();
    },
  };
}
async function withHarness(run: (h: Harness) => Promise<void>) {
  const h = await harness();
  try {
    await run(h);
  } finally {
    await h.close();
  }
}

test('a generic uninstall resolves without erasure once its generation is deactivated by its own authenticated callback', () =>
  withHarness(async (h) => {
    const digest = await h.install();
    const generic = await h.uninstall(digest);
    expect(await h.core.uninstallLifecycle.coverGenericCleanup()).toBeGreaterThanOrEqual(1);
    // Processed, but no privacy disposition and the payload keeps its ordinary 7-day expiry.
    expect(await h.state(generic)).toEqual({ state: 'processed', erasure_state: 'retained', disposition: false });
    await h.core.uninstallLifecycle.coverGenericCleanup();
    expect(await h.state(generic)).toEqual({ state: 'processed', erasure_state: 'retained', disposition: false });
  }));

test('a generic uninstall stays pending without an authenticated callback or fence for every generation', () =>
  withHarness(async (h) => {
    const first = await h.install();
    // Delivered to the private destination but not yet processed: no proof yet.
    const unprocessed = await h.uninstall(first, false);
    await h.core.uninstallLifecycle.coverGenericCleanup();
    expect((await h.state(unprocessed)).state).toBe('pending');
    // A reinstall deactivates generation 1 without proving its uninstall.
    const second = await h.install();
    const generic = await h.uninstall(second);
    await h.core.uninstallLifecycle.coverGenericCleanup();
    expect((await h.state(unprocessed)).state).toBe('pending');
    expect((await h.state(generic)).state).toBe('pending');
  }));

test('a generic uninstall snapshotted on a live reinstall waits for that installation', () =>
  withHarness(async (h) => {
    const first = await h.install();
    await h.uninstall(first);
    const second = await h.install();
    // Generic delivery for generation 1 arrives after the reinstall: ceiling 2, still active.
    const late = await h.uninstall(first, false);
    await h.core.uninstallLifecycle.coverGenericCleanup();
    expect((await h.state(late)).state).toBe('pending');
    await h.uninstall(second);
    await h.core.uninstallLifecycle.coverGenericCleanup();
    expect((await h.state(late)).state).toBe('processed');
  }));

test('an expired generic uninstall is still resolved, and never holds shop erasure (production shape of 6252cc38)', () =>
  withHarness(async (h) => {
    const held = async () =>
      (await h.pool.query('SELECT public.shop_privacy_has_open_data_request($1) AS held', [h.shopId])).rows[0].held;
    await h.uninstall(await h.install());
    const redact = await h.shopRedact();
    expect((await h.core.customerPrivacy.processInbox(redact.id)).kind).toBe('SHOP_ERASURE_STAGED');
    const second = await h.install();
    // Generation 2 is uninstalled, but the generic receipt is never processed
    // before its route expires (the behaviour before this change).
    const generic = await h.uninstall(second);
    await h.pool.query('UPDATE inbox_messages SET purge_after=clock_timestamp() WHERE id=$1', [generic]);
    await h.expireRoute(generic);
    expect(
      (await h.pool.query('SELECT topic FROM shopify_expired_transport WHERE inbox_id=$1', [generic])).rows,
    ).toEqual([{ topic: 'app/uninstalled' }]);
    expect((await h.state(generic)).state).toBe('pending');
    // Before migration 93 it counted as an open data request here.
    expect(await held()).toBe(false);
    await h.core.uninstallLifecycle.coverGenericCleanup();
    expect(await h.state(generic)).toEqual({ state: 'processed', erasure_state: 'erased', disposition: false });
    expect(await held()).toBe(false);
  }));

test('a fenced generation whose callback rows were finalized still counts as proven uninstalled', () =>
  withHarness(async (h) => {
    // Production shape of generation 1 for 6252cc38, 1a5e8f58 and 0cb4bd8b:
    // shop/redact fenced and finalized it, which deleted its callback rows.
    await h.uninstall(await h.install());
    const redact = await h.shopRedact();
    expect((await h.core.customerPrivacy.processInbox(redact.id)).kind).toBe('SHOP_ERASURE_STAGED');
    await h.pool.query(
      `UPDATE installation_generations SET activated_at=activated_at-interval '72 hours',
         deactivated_at=deactivated_at-interval '72 hours' WHERE shop_id=$1 AND generation=1`,
      [h.shopId],
    );
    const authorityRows = async (generation: number) =>
      (
        await h.pool.query(
          `SELECT 1 FROM uninstall_delivery_authority a JOIN uninstall_destinations d USING(capability_digest)
           WHERE d.shop_id=$1 AND d.installation_generation=$2`,
          [h.shopId, generation],
        )
      ).rows.length;
    let result = 'pending';
    for (let round = 0; round < 100 && (await authorityRows(1)) > 0; round++) {
      await h.core.uninstallPrivacy.recoverPending(100);
      await h.core.uninstallLifecycle.coverGenericCleanup(100);
      // Only this shop's receipts: other test files share the database and may hold row locks.
      await h.pool.query(
        'UPDATE inbox_messages SET purge_after=clock_timestamp() WHERE shop_id=$1 AND purge_after>clock_timestamp()',
        [h.shopId],
      );
      await h.core.webhooks.eraseExpiredPayloads(100);
      await h.core.webhooks.cleanupExpiredQueueJobs(100, async () => true);
      await h.pool.query('SELECT public.expire_shopify_webhook_routes(100)');
      result = (await h.pool.query('SELECT public.finalize_shop_privacy_generation($1,1,1) AS result', [h.shopId]))
        .rows[0].result;
    }
    expect(await authorityRows(1)).toBe(0);
    expect(result).not.toBe('drained');
    // Reinstall; generation 2 is uninstalled by its own processed callback.
    const generic = await h.uninstall(await h.install());
    await h.core.uninstallLifecycle.coverGenericCleanup();
    expect(await h.state(generic)).toEqual({ state: 'processed', erasure_state: 'retained', disposition: false });
  }));

// Interplay with successor erasure (#785). Skips until its migration exists.
test('a resolved expired generic receipt lets a reinstalled shop erase (6252cc38 with successor erasure)', (context) =>
  withHarness(async (h) => {
    const successor = await h.pool.query(
      "SELECT to_regprocedure('public.recover_successor_shop_privacy(uuid,uuid)') IS NOT NULL AS present",
    );
    if (!successor.rows[0].present) context.skip();
    const pass = async () => {
      // One worker reconciliation pass, restricted to this shop's finalization.
      await h.core.uninstallPrivacy.recoverPending(100);
      await h.core.uninstallLifecycle.coverGenericCleanup(100);
      await h.core.webhooks.cleanupExpiredQueueJobs(100, async () => true);
      await h.pool.query('SELECT public.expire_shopify_webhook_routes(100)');
      const results = [];
      for (const generation of [2, 1])
        results.push(
          (
            await h.pool.query('SELECT public.finalize_shop_privacy_generation($1,$2,20) AS result', [
              h.shopId,
              generation,
            ])
          ).rows[0].result,
        );
      return results;
    };
    await h.uninstall(await h.install());
    const second = await h.install();
    // Production race: the generation-2 private callback is collected, the
    // request arrives a moment later (BLOCKED, generation 2 still active), then
    // the callback deactivates generation 2.
    const generic = await h.uninstall(second, false);
    const authenticated = (
      await h.pool.query(
        `SELECT a.inbox_id FROM uninstall_delivery_authority a JOIN uninstall_destinations d USING(capability_digest)
         WHERE d.shop_id=$1 AND d.installation_generation=2`,
        [h.shopId],
      )
    ).rows[0].inbox_id;
    const redact = await h.shopRedact();
    expect((await h.core.customerPrivacy.processInbox(redact.id)).kind).toBe('SHOP_ERASURE_BLOCKED');
    expect(await h.core.webhooks.processUninstall(authenticated)).toBe('deactivated');
    await h.core.uninstallPrivacy.recoverPending(100);
    // The generic route expires while the receipt is still pending.
    await h.pool.query('UPDATE inbox_messages SET purge_after=clock_timestamp() WHERE id=$1', [generic]);
    await h.expireRoute(generic);
    // Successor erasure needs generation 2 inactive for 48 hours.
    await h.pool.query(
      `UPDATE installation_generations SET activated_at=activated_at-interval '72 hours',
         deactivated_at=deactivated_at-interval '72 hours' WHERE shop_id=$1 AND generation=2`,
      [h.shopId],
    );
    let results: string[] = ['pending'];
    for (let round = 0; round < 100 && !results.every((r) => r === 'drained'); round++) results = await pass();
    expect(results).toEqual(['drained', 'drained']);
    expect((await h.state(generic)).state).toBe('processed');
  }));
