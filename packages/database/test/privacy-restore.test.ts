import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import {
  exportErasureExclusions,
  importErasureExclusions,
  readExclusions,
  writeExclusions,
} from '../../../scripts/privacy/restore-exclusions.mts';
import { createDatabase } from '../src/client/database.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { openTestDatabase } from './support/postgres.js';
import { purchaseFixture } from './support/purchase-fixture.js';

function required<T>(value: T | undefined): T {
  assert(value !== undefined, 'Expected retained fixture record');
  return value;
}

// Explicit disposable-cluster grant: never inherit a native/default database target.
it.runIf(Boolean(process.env.PRIVACY_RESTORE_TEST_URL))(
  'pre-erasure pg_dump restored into an isolated database stays excluded before readiness and across late purchase discovery',
  async () => {
    const address = process.env.PRIVACY_RESTORE_TEST_URL!;
    if (
      address !== process.env.DATABASE_URL ||
      !new URL(address).searchParams.get('host')?.startsWith('/tmp/insignia-restore-pg-')
    )
      throw new Error('Fresh private restore cluster required');
    const tools = process.env.PRIVACY_PG_TOOLS!;
    if (!tools) throw new Error('Existing PostgreSQL18 tools required');
    const db = await openTestDatabase();
    const source = new Pool({ connectionString: address });
    const restoredName = `privacy_restore_${randomUUID().replaceAll('-', '')}`;
    const targetAddress = new URL(address);
    targetAddress.pathname = `/${restoredName}`;
    const temporary = await mkdtemp(join(tmpdir(), 'insignia-erasure-restore-test-'));
    let target: Pool | undefined;
    const f = await purchaseFixture(db),
      late = await purchaseFixture(db),
      blocked = await purchaseFixture(db),
      staged = await purchaseFixture(db);
    async function assetOffer(f: Awaited<ReturnType<typeof purchaseFixture>>) {
      const assetId = randomUUID(),
        sessionId = randomUUID(),
        draftId = randomUUID();
      const design = { design: { placements: [{ artwork: { kind: 'revision', revisionId: assetId } }] } };
      const request = { groups: [{ group: design }] };
      await sql`INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,owner_kind,declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at) VALUES(${assetId}::uuid,${f.shopId},1,${'a'.repeat(64)},'guest','image/svg+xml',10,'UPLOADING',${assetId + '/q'},${assetId + '/o'},${assetId + '/p'},statement_timestamp(),statement_timestamp()+interval '5 minutes',statement_timestamp()+interval '7 days')`.execute(
        db,
      );
      await sql`INSERT INTO buyer_sessions(session_id,shop_id,installation_generation,owner_hash,created_at,expires_at,write_window) VALUES(${sessionId}::uuid,${f.shopId},1,${'b'.repeat(64)},statement_timestamp(),statement_timestamp()+interval '7 days',statement_timestamp())`.execute(
        db,
      );
      await sql`INSERT INTO design_drafts VALUES(${draftId}::uuid,${f.shopId},1,${sessionId}::uuid,1,${JSON.stringify(design)}::jsonb,statement_timestamp()+interval '6 days')`.execute(
        db,
      );
      await sql`INSERT INTO purchase_offer_payloads VALUES(${f.shopId},1,${f.quote.quoteId}::uuid,statement_timestamp(),statement_timestamp()+interval '7 days',${JSON.stringify(request)}::jsonb,NULL)`.execute(
        db,
      );
      return { assetId, draftId, request };
    }
    const existing = await assetOffer(f),
      later = await assetOffer(late),
      purchaseId = randomUUID(),
      stagedPurchaseId = randomUUID(),
      blockedAsset = await assetOffer(blocked),
      stagedAsset = await assetOffer(staged);
    await source.query(
      'UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1 AND generation=1',
      [staged.shopId],
    );
    await source.query(
      "INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor) VALUES($1,$2,1,'gid://shopify/Order/101',clock_timestamp(),'USD',2001)",
      [purchaseId, f.shopId],
    );
    await source.query(
      "INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor) VALUES($1,$2,1,'gid://shopify/Order/303',clock_timestamp(),'USD',2001)",
      [stagedPurchaseId, staged.shopId],
    );
    await source.query('INSERT INTO purchase_bindings VALUES($1,1,$2,$3,$4,$5)', [
      f.shopId,
      purchaseId,
      f.quote.quoteId,
      f.authorization.setId,
      { immutable: 'economics' },
    ]);
    await source.query(
      "INSERT INTO purchase_design_payloads VALUES($1,1,$2,$3,statement_timestamp(),statement_timestamp()+interval '7 days',$4,NULL)",
      [f.shopId, purchaseId, f.authorization.setId, { request: existing.request }],
    );
    for (const fixture of [blocked, staged]) {
      await source.query('INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,$2,$3)', [
        fixture.shopId,
        randomUUID(),
        'Private method template',
      ]);
      await source.query(
        "INSERT INTO idempotency_records(shop_id,namespace,idempotency_key,request_digest,status,result_ref,completed_at) VALUES($1,'merchant-method-create:1:old','restore-method-key',$2,'completed',$3,clock_timestamp())",
        [
          fixture.shopId,
          'e'.repeat(64),
          JSON.stringify({ kind: 'created', method: { name: 'Private method template' } }),
        ],
      );
    }
    const erasedShop = randomUUID();
    const erasedDomain = `${erasedShop}.myshopify.com`;
    const erasedProvider = BigInt('0x' + erasedShop.replaceAll('-', '').slice(0, 14)).toString();
    await db.transaction().execute((tx) =>
      createTenantRepository(db).createShop(tx, {
        shopId: erasedShop,
        shopDomain: erasedDomain,
        shopifyShopId: erasedProvider,
        externalInstallationId: 'gid://shopify/AppInstallation/1234567890',
      }),
    );
    // Staged while the shop was installed, so the backup still holds its order link.
    const erasedRequest = await createShopifyWebhookRepository(db).receive({
      shopDomain: erasedDomain,
      topic: 'customers/data_request',
      apiVersion: '2026-07',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        `{"shop_id":${erasedProvider},"customer":{"id":1},"data_request":{"id":98},"orders_requested":[407,408]}`,
      ),
    });
    await createCustomerPrivacyRepository(db).processInbox(erasedRequest.id);
    await source.query(
      "INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor) VALUES($1,$2,1,'gid://shopify/Order/409',clock_timestamp(),'USD',2001)",
      [randomUUID(), erasedShop],
    );
    await source.query('UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1', [
      erasedShop,
    ]);
    const erasedDelivery = {
      shopDomain: erasedDomain,
      topic: 'shop/redact',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      deliveryId: randomUUID(),
      eventId: randomUUID(),
      name: null,
      rawBody: Buffer.from(JSON.stringify({ shop_id: erasedProvider, shop_domain: erasedDomain })),
    };
    const erasedHooks = createShopifyWebhookRepository(db);
    const erasedInbox = await erasedHooks.receive(erasedDelivery);
    const economics = async (pool: Pool) =>
      (
        await pool.query(
          "SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(b) ORDER BY b.purchase_id)::text,'UTF8')),'hex') AS digest FROM purchase_bindings b",
        )
      ).rows[0].digest;
    const deadlines = async (pool: Pool) =>
      (
        await pool.query(
          'SELECT asset_id::text,expires_at::text,upload_until::text,collected_at::text FROM artwork_assets ORDER BY asset_id',
        )
      ).rows;
    try {
      const economicBefore = await economics(source),
        deadlinesBefore = await deadlines(source);
      // Related order transport can be erased without its own privacy receipt.
      const orderReceipt = await createShopifyWebhookRepository(db).receive({
        shopDomain: 'untrusted-routing.myshopify.com',
        topic: 'orders/create',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(
          '{"id":101,"admin_graphql_api_id":"gid://shopify/Order/101","updated_at":"2026-10-17T00:00:00Z"}',
        ),
      });
      // Only independently settled economic transport is eligible for early
      // privacy cleanup. Pending notifications keep their reconciliation job.
      await source.query("UPDATE inbox_messages SET state='processed' WHERE id=$1", [orderReceipt.id]);
      const stagedTransport = await createShopifyWebhookRepository(db).receive({
        shopDomain: 'synthetic-routing.myshopify.com',
        topic: 'orders/create',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from('{"id":303,"email":"shop-private@example.invalid"}'),
      });
      await source.query('UPDATE inbox_messages SET shop_id=$1,installation_generation=1 WHERE id=$2', [
        staged.shopId,
        stagedTransport.id,
      ]);
      // Ordinary 7-day byte expiry keeps minimal obligation facts for 180 days.
      // It is retention, not a privacy erasure, so it must not hold the export.
      const expiredOrder = async (shopId: string, body: object, state: 'processed' | 'pending') => {
        const receipt = await createShopifyWebhookRepository(db).receive({
          shopDomain: 'synthetic-routing.myshopify.com',
          topic: 'orders/create',
          apiVersion: '2026-07',
          deliveryId: randomUUID(),
          triggeredAt: new Date(),
          eventId: null,
          name: null,
          rawBody: Buffer.from(JSON.stringify(body)),
        });
        await source.query(
          "UPDATE inbox_messages SET shop_id=$1,installation_generation=1,state=$2,purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$3",
          [shopId, state, receipt.id],
        );
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(
          (await source.query('SELECT public.expire_shopify_webhook_bytes($1) AS erased', [receipt.id])).rows,
        ).toEqual([{ erased: true }]);
        return receipt.id;
      };
      const factsOf = async (pool: Pool, id: string) =>
        (
          await pool.query(
            'SELECT captured_fields,facts_erased_at IS NOT NULL AS erased FROM webhook_obligation_facts WHERE inbox_id=$1',
            [id],
          )
        ).rows[0];
      const ordinaryExpired = await expiredOrder(f.shopId, { id: 404, customer: { id: 44 } }, 'processed');
      // Production shape (rehearsal aaf547ed): an unresolved receipt outlived its byte deadline.
      const pendingExpired = await expiredOrder(f.shopId, { id: 405, customer: { id: 45 } }, 'pending');
      // Bytes of the erased shop's receipt expired before shop erasure; its
      // retained facts hold the order ID until the finalizer erases them.
      // The buyer's email is never captured from an order body (#813).
      const compactedExpired = await expiredOrder(
        erasedShop,
        { id: 406, customer: { email: 'compacted-facts@example.invalid' } },
        'processed',
      );
      await source.query(
        `INSERT INTO pgboss.job(name,id,data) SELECT 'insignia.shopify-webhook.v1',id,jsonb_build_object('inboxId',id)
         FROM unnest($1::uuid[]) ids(id)`,
        [[erasedInbox.id, stagedTransport.id]],
      );
      await source.query("INSERT INTO pgboss.job(name,id,data) VALUES('insignia.token-refresh.v1',$1,'{}')", [
        erasedInbox.id,
      ]);
      const backup = join(temporary, 'before-erasure.dump');
      execFileSync(join(tools, 'pg_dump'), ['--format=custom', '--file', backup, '--dbname', address], {
        env: process.env,
        stdio: 'pipe',
      });
      for (const [fixture, order] of [
        [f, '101'],
        [late, '202'],
      ] as const) {
        const receipt = await createShopifyWebhookRepository(db).receive({
          shopDomain: 'untrusted-routing.myshopify.com',
          topic: 'customers/redact',
          apiVersion: '2026-07',
          deliveryId: randomUUID(),
          triggeredAt: new Date(),
          eventId: null,
          name: null,
          rawBody: Buffer.from(
            `{"shop_id":${fixture.shopifyShopId},"customer":{"id":1,"email":"do-not-export@example.invalid"},"orders_to_redact":[${order}]}`,
          ),
        });
        await createCustomerPrivacyRepository(db).processInbox(receipt.id);
      }
      // Only after the backup, which therefore still holds order 409 and no fence.
      const erasedOrders = await createShopifyWebhookRepository(db).receive({
        shopDomain: erasedDomain,
        topic: 'customers/redact',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(`{"shop_id":${erasedProvider},"customer":{"id":1},"orders_to_redact":[409,410]}`),
      });
      await createCustomerPrivacyRepository(db).processInbox(erasedOrders.id);
      const request = await createShopifyWebhookRepository(db).receive({
        shopDomain: 'untrusted-routing.myshopify.com',
        topic: 'customers/data_request',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(
          `{"shop_id":${f.shopifyShopId},"customer":{"id":1,"email":"pending-private@example.invalid"},"data_request":{"id":99},"orders_requested":[101]}`,
        ),
      });
      await createCustomerPrivacyRepository(db).processInbox(request.id);
      for (const fixture of [blocked, staged]) {
        const receipt = await createShopifyWebhookRepository(db).receive({
          shopDomain: 'untrusted-routing.myshopify.com',
          topic: 'shop/redact',
          apiVersion: '2026-07',
          deliveryId: randomUUID(),
          triggeredAt: new Date(),
          eventId: null,
          name: null,
          rawBody: Buffer.from(`{"shop_id":${fixture.shopifyShopId},"shop_domain":"${fixture.shopId}.test.example"}`),
        });
        await createCustomerPrivacyRepository(db).processInbox(receipt.id);
      }
      await source.query('SELECT public.cleanup_customer_privacy_inboxes(100)');
      await createCustomerPrivacyRepository(db).processInbox(erasedInbox.id);
      let drained = '';
      // Erasing retained facts hands the receipt back to queue cleanup once more.
      for (let round = 0; round < 3 && drained !== 'drained'; round++) {
        await erasedHooks.cleanupExpiredQueueJobs(100, async (id) => {
          await source.query("DELETE FROM pgboss.job WHERE name='insignia.shopify-webhook.v1' AND id=$1", [id]);
          return true;
        });
        do {
          drained = (
            await source.query('SELECT public.finalize_shop_privacy_generation($1,1,100) AS result', [erasedShop])
          ).rows[0].result;
        } while (drained === 'progress');
      }
      expect(drained).toBe('drained');
      expect(await factsOf(source, compactedExpired)).toEqual({ captured_fields: {}, erased: true });
      const ordinaryFacts = await factsOf(source, ordinaryExpired);
      // Order facts keep the order ID only, never the buyer (#813).
      expect(ordinaryFacts).toEqual({ captured_fields: { id: '404' }, erased: false });
      const exclusions = await exportErasureExclusions(source);
      const exportedInboxes = exclusions.data.inboxes.map((row) => row.id);
      expect(exportedInboxes).not.toContain(ordinaryExpired);
      expect(exportedInboxes).not.toContain(pendingExpired);
      expect(exportedInboxes).toContain(compactedExpired);
      expect(exclusions.data.shopReplays?.some((row) => row.inbox_id === erasedInbox.id)).toBe(true);
      expect(JSON.stringify(exclusions)).not.toContain(erasedDomain);
      expect(JSON.stringify(exclusions)).not.toContain(erasedProvider);
      expect(JSON.stringify(exclusions)).not.toContain(erasedDelivery.deliveryId);
      expect(JSON.stringify(exclusions)).not.toContain('gid://shopify/AppInstallation/1234567890');
      expect(JSON.stringify(exclusions)).not.toContain('gid://shopify/Order/407');
      expect(JSON.stringify(exclusions)).not.toContain('gid://shopify/Order/409');
      expect(exclusions.data.receipts.map((r: { operation: string }) => r.operation).sort()).toEqual([
        'DATA_REQUEST_PENDING_EXPORT',
        'DATA_REQUEST_PENDING_EXPORT',
        'ERASURE_STAGED',
        'ERASURE_STAGED',
        'ERASURE_STAGED',
        'SHOP_ERASURE_BLOCKED',
        'SHOP_ERASURE_STAGED',
        'SHOP_ERASURE_STAGED',
      ]);
      expect(exclusions.data.inboxes.some((r: { id: string }) => r.id === orderReceipt.id)).toBe(true);
      expect(JSON.stringify(exclusions)).not.toContain('pending-private@example.invalid');
      expect(JSON.stringify(exclusions)).not.toContain('do-not-export@example.invalid');
      expect(JSON.stringify(exclusions)).not.toContain('gid://shopify/Order/303');
      expect(JSON.stringify(exclusions)).not.toContain(existing.assetId + '/o');
      const exclusionPath = join(temporary, 'exclusions.json');
      await writeExclusions(exclusionPath, exclusions);
      expect((await stat(exclusionPath)).mode & 0o777).toBe(0o600);
      expect(await readExclusions(exclusionPath)).toEqual(exclusions);
      await expect(writeExclusions(exclusionPath, exclusions)).rejects.toMatchObject({ code: 'EEXIST' });
      await chmod(exclusionPath, 0o644);
      await expect(readExclusions(exclusionPath)).rejects.toThrow('private owner exclusion file required');
      await chmod(exclusionPath, 0o600);
      const reseal = (copy: typeof exclusions) => {
        copy.sha256 = createHash('sha256')
          .update(
            JSON.stringify(copy.data, (_key, value) =>
              value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
                : value,
            ),
          )
          .digest('hex');
        return copy;
      };

      await source.query(`CREATE DATABASE ${restoredName}`);
      execFileSync(
        join(tools, 'pg_restore'),
        ['--no-owner', '--exit-on-error', '--dbname', targetAddress.href, backup],
        { env: process.env, stdio: 'pipe' },
      );
      target = new Pool({ connectionString: targetAddress.href });
      expect(
        (
          await target.query(
            'SELECT payload IS NOT NULL AS retained FROM purchase_design_payloads WHERE purchase_id=$1',
            [purchaseId],
          )
        ).rows[0].retained,
      ).toBe(true);
      const guardState = async () =>
        (
          await target!.query(
            "SELECT tgenabled FROM pg_trigger WHERE tgrelid='public.inbox_messages'::regclass AND tgname='inbox_collection_guard'",
          )
        ).rows[0].tgenabled;
      const invalidSchema = structuredClone(exclusions);
      invalidSchema.data.schemaIdentity = '0'.repeat(64);
      await expect(importErasureExclusions(target, reseal(invalidSchema))).rejects.toThrow('schema mismatch');
      const wrongKey = structuredClone(exclusions);
      wrongKey.data.proofKeyId = 'b'.repeat(64);
      await expect(importErasureExclusions(target, reseal(wrongKey))).rejects.toThrow(
        'compact erasure proof key drift',
      );
      const missing = JSON.parse(JSON.stringify(exclusions).replaceAll(f.shopId, randomUUID()));
      await expect(importErasureExclusions(target, reseal(missing))).rejects.toThrow('missing tenant');
      const drift = structuredClone(exclusions);
      drift.data.generations = drift.data.generations.map((row) =>
        row.shop_id === f.shopId ? { ...row, authorization_generation: randomUUID() } : row,
      );
      await expect(importErasureExclusions(target, reseal(drift))).rejects.toThrow('installation identity drift');
      const corrupt = structuredClone(exclusions);
      const receiptId = required(corrupt.data.receipts.find((row) => row.shop_id === f.shopId)).inbox_id;
      corrupt.data.inboxes = corrupt.data.inboxes.map((row) => (row.id === receiptId ? { ...row, attempts: -1 } : row));
      await expect(importErasureExclusions(target, reseal(corrupt))).rejects.toMatchObject({ code: '23514' });
      expect(await guardState()).toBe('O');
      expect(
        (await target.query('SELECT 1 FROM customer_privacy_receipts WHERE shop_id=$1', [f.shopId])).rowCount,
      ).toBe(0);
      const otherSession = new Pool({ connectionString: targetAddress.href });
      try {
        await otherSession.query('SELECT 1');
        await expect(importErasureExclusions(target, exclusions)).rejects.toThrow('target is not offline');
      } finally {
        await otherSession.end();
      }
      const login = `privacy_restore_login_${randomUUID().replaceAll('-', '')}`;
      const workerAddress = new URL(address);
      workerAddress.username = login;
      await source.query(`CREATE ROLE ${login} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      const worker = new Pool({ connectionString: workerAddress.href });
      try {
        expect((await worker.query('SELECT current_user,session_user')).rows[0]).toEqual({
          current_user: login,
          session_user: login,
        });
        await expect(exportErasureExclusions(worker)).rejects.toThrow('schema owner required');
        await expect(importErasureExclusions(worker, exclusions)).rejects.toThrow('schema owner required');
      } finally {
        await worker.end();
        await source.query(`DROP ROLE ${login}`);
      }
      const promoted = structuredClone(exclusions);
      const blockedReceipt = required(promoted.data.receipts.find((r) => r.operation === 'SHOP_ERASURE_BLOCKED'));
      promoted.data.shopFences.push({
        shop_id: blocked.shopId,
        installation_generation: '1',
        source_inbox_id: blockedReceipt.inbox_id,
        created_at: blockedReceipt.staged_at,
      });
      await expect(importErasureExclusions(target, reseal(promoted))).rejects.toThrow('foreign erasure fence');
      const legacySuccessor = structuredClone(exclusions);
      legacySuccessor.data.shopFences.push({
        ...required(legacySuccessor.data.shopFences[0]),
        installation_generation: '2',
      });
      await expect(importErasureExclusions(target, reseal(legacySuccessor))).rejects.toThrow(
        'shop erasure successor authority unverified',
      );
      expect(
        (await target.query('SELECT 1 FROM customer_privacy_receipts WHERE shop_id=$1', [f.shopId])).rowCount,
      ).toBe(0);
      await target.query("UPDATE pgboss.job SET data='{}' WHERE name='insignia.shopify-webhook.v1' AND id=$1", [
        erasedInbox.id,
      ]);
      await expect(importErasureExclusions(target, exclusions)).rejects.toThrow(
        'Conflicting restored webhook job identity',
      );
      expect(
        (await target.query('SELECT erasure_state FROM inbox_messages WHERE id=$1', [erasedInbox.id])).rows,
      ).toEqual([{ erasure_state: 'retained' }]);
      await target.query(
        "UPDATE pgboss.job SET data=jsonb_build_object('inboxId',id) WHERE name='insignia.shopify-webhook.v1' AND id=$1",
        [erasedInbox.id],
      );
      // The backup still holds the erased shop receipt's live facts and its
      // raw routing.
      expect(await factsOf(target, compactedExpired)).toMatchObject({ erased: false });
      // Exported while the finalizer was still deleting those links and fences in batches.
      const partlyErased = structuredClone(exclusions);
      partlyErased.data.links.push({ inbox_id: erasedRequest.id, order_id: 'gid://shopify/Order/407' });
      partlyErased.data.links.push({ inbox_id: erasedOrders.id, order_id: 'gid://shopify/Order/410' });
      for (const order of ['409', '410'])
        partlyErased.data.orderFences.push({
          shop_id: erasedShop,
          order_id: `gid://shopify/Order/${order}`,
          source_inbox_id: erasedOrders.id,
          created_at: required(partlyErased.data.receipts.find((row) => row.inbox_id === erasedOrders.id)).staged_at,
        });
      const orderIdsOf = async (shopId: string) =>
        (
          await target!.query(
            `SELECT order_id FROM purchase_orders WHERE shop_id=$1
             UNION ALL SELECT order_id FROM customer_order_erasure_fences WHERE shop_id=$1
             UNION ALL SELECT order_id FROM customer_privacy_order_links JOIN customer_privacy_receipts USING(inbox_id) WHERE shop_id=$1`,
            [shopId],
          )
        ).rows;
      expect(await orderIdsOf(erasedShop)).toContainEqual({ order_id: 'gid://shopify/Order/409' });
      const result = await importErasureExclusions(target, reseal(partlyErased));
      expect(result.finalization.drained).toBe(1);
      expect(await orderIdsOf(erasedShop)).toEqual([]);
      // Retention-expired receipts keep the backup's own minimal facts and state.
      expect(await factsOf(target, ordinaryExpired)).toEqual(ordinaryFacts);
      expect(await factsOf(target, pendingExpired)).toEqual({
        captured_fields: { id: '405' },
        erased: false,
      });
      expect((await target.query('SELECT state FROM inbox_messages WHERE id=$1', [pendingExpired])).rows[0].state).toBe(
        'pending',
      );
      // The privacy erasure is reapplied: no bytes, no facts, no routing.
      expect(await factsOf(target, compactedExpired)).toEqual({ captured_fields: {}, erased: true });
      expect(
        (
          await target.query(
            'SELECT octet_length(payload) AS bytes,external_delivery_id FROM inbox_messages WHERE id=$1',
            [compactedExpired],
          )
        ).rows[0],
      ).toEqual({ bytes: 0, external_delivery_id: null });
      expect(
        (
          await target.query(
            "SELECT 1 FROM webhook_obligation_facts WHERE captured_fields::text LIKE '%compacted-facts@example.invalid%'",
          )
        ).rowCount,
      ).toBe(0);
      // Like the finalizer (#810), import keeps the compacted receipt's topic, so
      // the restored copy does not report it as an unknown retained obligation.
      expect(
        (
          await target.query('SELECT topic,domain_digest FROM shopify_expired_transport WHERE inbox_id=$1', [
            compactedExpired,
          ])
        ).rows,
      ).toEqual([{ topic: 'orders/create', domain_digest: null }]);
      expect(
        (
          await target.query(
            'SELECT 1 FROM public.pending_shopify_webhook_obligations(100) WHERE id=$1 AND topic IS NULL',
            [compactedExpired],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await target.query('SELECT 1 FROM shopify_webhook_deliveries WHERE inbox_id=ANY($1::uuid[])', [
            [erasedInbox.id, stagedTransport.id],
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await target.query(
            "SELECT 1 FROM pgboss.job WHERE name='insignia.shopify-webhook.v1' AND id=ANY($1::uuid[])",
            [[erasedInbox.id, stagedTransport.id]],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await target.query("SELECT 1 FROM pgboss.job WHERE name='insignia.token-refresh.v1' AND id=$1", [
            erasedInbox.id,
          ])
        ).rowCount,
      ).toBe(1);
      const restoredDb = createDatabase(new Pool({ connectionString: targetAddress.href }));
      try {
        const hooks = createShopifyWebhookRepository(restoredDb);
        expect(await hooks.receive(erasedDelivery)).toMatchObject({ kind: 'processed', id: erasedInbox.id });
        await expect(hooks.receive({ ...erasedDelivery, eventId: randomUUID() })).rejects.toThrow('conflicts');
        expect(await createTenantRepository(restoredDb).getManagedInstallationState(erasedDomain)).toMatchObject({
          shopId: erasedShop,
          active: false,
          externalInstallationId: null,
        });
      } finally {
        await restoredDb.destroy();
      }
      expect(
        (await target.query('SELECT 1 FROM purchase_orders WHERE purchase_id=$1', [stagedPurchaseId])).rowCount,
      ).toBe(0);
      expect(
        (
          await target.query('SELECT octet_length(payload) AS bytes FROM inbox_messages WHERE id=$1', [
            stagedTransport.id,
          ])
        ).rows[0].bytes,
      ).toBe(0);
      expect((await target.query('SELECT name FROM method_catalog WHERE shop_id=$1', [staged.shopId])).rows).toEqual(
        [],
      );
      expect(
        JSON.stringify(
          (await target.query('SELECT result_ref FROM idempotency_records WHERE shop_id=$1', [staged.shopId])).rows,
        ),
      ).not.toContain('Private method template');
      expect((await target.query('SELECT name FROM method_catalog WHERE shop_id=$1', [blocked.shopId])).rows).toEqual([
        { name: 'Private method template' },
      ]);

      expect(await guardState()).toBe('O');
      expect(
        (
          await target.query(
            `SELECT 1 FROM inbox_messages actual JOIN jsonb_populate_recordset(NULL::public.inbox_messages,$1::jsonb) expected USING(id) WHERE actual.collected_at IS DISTINCT FROM expected.collected_at OR actual.purge_after IS DISTINCT FROM expected.purge_after`,
            [JSON.stringify(exclusions.data.inboxes)],
          )
        ).rowCount,
      ).toBe(0);
      const ordinary = (
        await target.query(
          `INSERT INTO inbox_messages(id,source,payload,payload_sha256,received_at,collected_at,retention_class,purge_after) VALUES($1,'synthetic','synthetic'::bytea,encode(sha256('synthetic'::bytea),'hex'),clock_timestamp(),'2000-01-01T00:00:00Z','synthetic',clock_timestamp()+interval '1 day') RETURNING collected_at`,
          [randomUUID()],
        )
      ).rows[0];
      expect(+ordinary.collected_at).toBeGreaterThan(Date.UTC(2026, 0, 1));

      expect(
        (await target.query('SELECT payload FROM purchase_design_payloads WHERE purchase_id=$1', [purchaseId])).rows[0]
          .payload,
      ).toBeNull();
      expect((await target.query('SELECT 1 FROM design_drafts WHERE design_id=$1', [existing.draftId])).rowCount).toBe(
        0,
      );
      expect(
        (await target.query('SELECT state FROM artwork_assets WHERE asset_id=$1', [existing.assetId])).rows[0].state,
      ).toBe('DELETING');
      expect(await economics(target)).toBe(economicBefore);
      expect(await deadlines(target)).toEqual(deadlinesBefore);
      expect(result.readiness).toBe('HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION');
      expect(
        (await target.query('SELECT operation FROM customer_privacy_receipts WHERE inbox_id=$1', [request.id])).rows[0]
          .operation,
      ).toBe('DATA_REQUEST_PENDING_EXPORT');
      expect(
        (await target.query('SELECT octet_length(payload) AS bytes FROM inbox_messages WHERE id=$1', [orderReceipt.id]))
          .rows[0].bytes,
      ).toBe(0);
      expect(
        (await target.query('SELECT 1 FROM customer_privacy_order_links WHERE inbox_id=$1', [request.id])).rowCount,
      ).toBe(1);
      expect(
        (await target.query('SELECT 1 FROM customer_privacy_order_links WHERE inbox_id=$1', [erasedRequest.id]))
          .rowCount,
      ).toBe(0);
      expect(
        (await target.query('SELECT state FROM artwork_assets WHERE asset_id=$1', [stagedAsset.assetId])).rows[0].state,
      ).toBe('DELETING');
      expect(
        (await target.query('SELECT 1 FROM purchase_offer_payloads WHERE quote_id=$1', [staged.quote.quoteId]))
          .rowCount,
      ).toBe(0);
      expect(
        (await target.query('SELECT 1 FROM design_drafts WHERE design_id=$1', [stagedAsset.draftId])).rowCount,
      ).toBe(0);
      expect(
        (await target.query('SELECT state FROM artwork_assets WHERE asset_id=$1', [blockedAsset.assetId])).rows[0]
          .state,
      ).toBe('UPLOADING');
      expect(
        (
          await target.query('SELECT payload IS NOT NULL AS retained FROM purchase_offer_payloads WHERE quote_id=$1', [
            blocked.quote.quoteId,
          ])
        ).rows[0].retained,
      ).toBe(true);
      expect(
        (await target.query('SELECT 1 FROM shop_privacy_fences WHERE shop_id=$1', [blocked.shopId])).rowCount,
      ).toBe(0);
      expect(
        (
          await target.query(
            'SELECT count(*)::integer AS n FROM customer_privacy_receipts WHERE shop_id=ANY($1::text[])',
            [[f.shopId, late.shopId]],
          )
        ).rows[0].n,
      ).toBe(3);
      const latePurchase = randomUUID();
      await target.query(
        "INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor) VALUES($1,$2,1,'gid://shopify/Order/202',clock_timestamp(),'USD',2001)",
        [latePurchase, late.shopId],
      );
      await target.query('INSERT INTO purchase_bindings VALUES($1,1,$2,$3,$4,$5)', [
        late.shopId,
        latePurchase,
        late.quote.quoteId,
        late.authorization.setId,
        { immutable: 'economics' },
      ]);
      expect(
        (await target.query('SELECT payload FROM purchase_offer_payloads WHERE quote_id=$1', [late.quote.quoteId]))
          .rows[0].payload,
      ).toBeNull();
      expect((await target.query('SELECT 1 FROM design_drafts WHERE design_id=$1', [later.draftId])).rowCount).toBe(0);
      expect(
        (await target.query('SELECT state FROM artwork_assets WHERE asset_id=$1', [later.assetId])).rows[0].state,
      ).toBe('DELETING');
      await expect(
        target.query("UPDATE artwork_assets SET state='QUEUED' WHERE asset_id=$1", [later.assetId]),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await importErasureExclusions(target, exclusions)).toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
      });
      // Repeating the bundle from the middle of that deletion brings no order ID back either.
      expect((await importErasureExclusions(target, partlyErased)).finalization.drained).toBe(1);
      expect(await orderIdsOf(erasedShop)).toEqual([]);
      const activeErasure = required(
        exclusions.data.receipts.find((row) => row.shop_id === f.shopId && row.operation === 'ERASURE_STAGED'),
      );
      for (const inboxId of [request.id, activeErasure.inbox_id]) {
        const missingLinks = structuredClone(exclusions);
        missingLinks.data.links = missingLinks.data.links.filter((row) => row.inbox_id !== inboxId);
        await expect(importErasureExclusions(target, reseal(missingLinks))).rejects.toThrow(
          'incomplete order exclusions',
        );
      }
      // A shop fence excuses only the customer erasures that no unfenced installation received.
      const otherInstallation = structuredClone(exclusions);
      otherInstallation.data.inboxes = otherInstallation.data.inboxes.map((row) =>
        row.id === erasedOrders.id ? { ...row, installation_generation: '2' } : row,
      );
      await expect(importErasureExclusions(target, reseal(otherInstallation))).rejects.toThrow(
        'incomplete order exclusions',
      );
      // One that no installation received needs a fence for every installation that had ended by then.
      const unfencedInstallation = structuredClone(exclusions);
      unfencedInstallation.data.inboxes = unfencedInstallation.data.inboxes.map((row) =>
        row.id === erasedOrders.id ? { ...row, installation_generation: null } : row,
      );
      unfencedInstallation.data.generations.push({
        ...required(unfencedInstallation.data.generations.find((row) => row.shop_id === erasedShop)),
        generation: '2',
        authorization_generation: randomUUID(),
      });
      await expect(importErasureExclusions(target, reseal(unfencedInstallation))).rejects.toThrow(
        'incomplete order exclusions',
      );
      const conflict = structuredClone(exclusions);
      conflict.data.receipts = conflict.data.receipts.map((row) =>
        row.shop_id === f.shopId ? { ...row, staged_at: '2026-01-01T00:00:00Z' } : row,
      );
      await expect(importErasureExclusions(target, reseal(conflict))).rejects.toThrow(
        'conflicting copied erasure identity',
      );
      expect(await guardState()).toBe('O');
      await target.query(
        'UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1 AND generation=1',
        [blocked.shopId],
      );
      const retried = (
        await target.query('SELECT public.process_customer_privacy_inbox($1) AS result', [blockedReceipt.inbox_id])
      ).rows[0].result;
      expect(retried.kind).toBe('SHOP_ERASURE_BLOCKED');
      await source.query(
        `INSERT INTO webhook_obligation_facts(inbox_id,raw_body_sha256,collected_at,fulfill_by,forget_after,captured_fields)
        SELECT id,payload_sha256,collected_at,collected_at+interval '30 days',collected_at+interval '180 days','{"unresolved":true}'::jsonb FROM inbox_messages WHERE id=$1`,
        [orderReceipt.id],
      );
      // Live facts mean the source still keeps that obligation: leave the
      // receipt to the restored copy's own retention instead of erasing facts.
      expect((await exportErasureExclusions(source)).data.inboxes.map((row) => row.id)).not.toContain(orderReceipt.id);
      // A privacy receipt always erases its own facts; live facts contradict it.
      await source.query(
        `INSERT INTO webhook_obligation_facts(inbox_id,raw_body_sha256,collected_at,fulfill_by,forget_after,captured_fields)
        SELECT id,payload_sha256,collected_at,collected_at+interval '30 days',collected_at+interval '180 days','{"unresolved":true}'::jsonb FROM inbox_messages WHERE id=$1`,
        [request.id],
      );
      await expect(exportErasureExclusions(source)).rejects.toThrow('privacy receipt retains obligation facts');
      expect(
        (await target.query('SELECT state FROM artwork_assets WHERE asset_id=$1', [blockedAsset.assetId])).rows[0]
          .state,
      ).toBe('UPLOADING');
    } finally {
      await target?.end();
      await source.query(`DROP DATABASE IF EXISTS ${restoredName}`);
      await source.end();
      await db.destroy();
      await rm(temporary, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(Boolean(process.env.PRIVACY_RESTORE_TEST_URL))(
  'exact-generation uninstall recovery survives actual restore without promoting the original blocked receipt',
  async () => {
    const address = process.env.PRIVACY_RESTORE_TEST_URL!;
    if (
      address !== process.env.DATABASE_URL ||
      !new URL(address).searchParams.get('host')?.startsWith('/tmp/insignia-restore-pg-')
    )
      throw Error('Fresh private restore cluster required');
    const tools = process.env.PRIVACY_PG_TOOLS!;
    const { createDatabase } = await import('../src/client/database.js');
    const { createTenantRepository } = await import('../src/repositories/tenant.js');
    const { createUninstallPrivacyRepository } = await import('../src/repositories/uninstall-privacy.js');
    const admin = new Pool({ connectionString: address });
    const suffix = randomUUID().replaceAll('-', '');
    const sourceName = 'uninstall_source_' + suffix,
      targetName = 'uninstall_target_' + suffix;
    const sourceUrl = new URL(address);
    sourceUrl.pathname = '/' + sourceName;
    const targetUrl = new URL(address);
    targetUrl.pathname = '/' + targetName;
    const temporary = await mkdtemp(join(tmpdir(), 'insignia-uninstall-restore-'));
    let source: Pool | undefined, target: Pool | undefined, db: ReturnType<typeof createDatabase> | undefined;
    try {
      const schema = join(temporary, 'schema.dump');
      execFileSync(
        join(tools, 'pg_dump'),
        ['--schema-only', '--exclude-schema=pgboss', '--format=custom', '--file', schema, '--dbname', address],
        { stdio: 'pipe' },
      );
      await admin.query('CREATE DATABASE ' + sourceName);
      await admin.query('CREATE DATABASE ' + targetName);
      execFileSync(join(tools, 'pg_restore'), ['--no-owner', '--exit-on-error', '--dbname', sourceUrl.href, schema], {
        stdio: 'pipe',
      });
      source = new Pool({ connectionString: sourceUrl.href });
      await source.query('INSERT INTO shop_privacy_proof_key VALUES(true,$1)', [
        (await admin.query('SELECT secret FROM shop_privacy_proof_key')).rows[0].secret,
      ]);
      await source.query(
        'INSERT INTO schema_migrations(version) SELECT version FROM jsonb_to_recordset($1::jsonb) AS rows(version text)',
        [JSON.stringify((await admin.query('SELECT version FROM schema_migrations')).rows)],
      );
      db = createDatabase(new Pool({ connectionString: sourceUrl.href }));
      const shopId = randomUUID(),
        domain = 'r' + suffix + '.myshopify.com',
        provider = '987654321' + Math.floor(Math.random() * 10000);
      await db.transaction().execute((tx) =>
        createTenantRepository(tx).createShop(tx, {
          shopId,
          shopDomain: domain,
          shopifyShopId: provider,
          externalInstallationId: 'gid://shopify/AppInstallation/777',
        }),
      );
      const assetId = randomUUID();
      await source.query(
        "INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,owner_kind,declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at) VALUES($1,$2,1,$3,'guest','image/svg+xml',10,'UPLOADING',$4,$5,$6,statement_timestamp(),statement_timestamp()+interval '5 minutes',statement_timestamp()+interval '7 days')",
        [assetId, shopId, 'a'.repeat(64), assetId + '/q', assetId + '/o', assetId + '/p'],
      );
      const hooks = createShopifyWebhookRepository(db);
      const privacy = await hooks.receive({
        shopDomain: domain,
        topic: 'shop/redact',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(JSON.stringify({ shop_id: provider, shop_domain: domain })),
      });
      await createCustomerPrivacyRepository(db).processInbox(privacy.id);
      const uninstall = await hooks.receive({
        shopDomain: domain,
        topic: 'app/uninstalled',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(JSON.stringify({ id: provider, myshopify_domain: domain })),
      });
      const digest = createHash('sha256').update(suffix).digest('hex');
      await source.query(
        "INSERT INTO uninstall_destinations(capability_digest,shop_id,installation_generation,external_installation_id,state) VALUES($1,$2,1,'gid://shopify/AppInstallation/777','prepared')",
        [digest, shopId],
      );
      await source.query(
        "UPDATE uninstall_destinations SET state='dispatched',dispatched_at=clock_timestamp() WHERE capability_digest=$1",
        [digest],
      );
      await source.query('INSERT INTO uninstall_delivery_authority VALUES($1,$2,clock_timestamp())', [
        uninstall.id,
        digest,
      ]);
      await db.transaction().execute((tx) => createTenantRepository(tx).deactivateCurrent(tx, shopId, '1'));
      await db.transaction().execute((tx) => createTenantRepository(tx).startInstallation(tx, shopId));
      const backup = join(temporary, 'before-recovery.dump');
      execFileSync(join(tools, 'pg_dump'), ['--format=custom', '--file', backup, '--dbname', sourceUrl.href], {
        stdio: 'pipe',
      });
      await createUninstallPrivacyRepository(db).recover(privacy.id, uninstall.id);
      await source.query('SELECT public.cleanup_customer_privacy_inboxes(100)');
      const exclusions = await exportErasureExclusions(source);
      expect(exclusions.format).toBe('insignia-privacy-erasure-exclusions-v2');
      expect(exclusions.data.uninstallRecoveries).toHaveLength(1);
      expect(exclusions.data.uninstallScopes).toMatchObject([
        { generation_ceiling: '1', observation_kind: 'original_processing' },
      ]);
      expect(required(exclusions.data.receipts[0]).operation).toBe('SHOP_ERASURE_BLOCKED');
      execFileSync(join(tools, 'pg_restore'), ['--no-owner', '--exit-on-error', '--dbname', targetUrl.href, backup], {
        stdio: 'pipe',
      });
      target = new Pool({ connectionString: targetUrl.href });
      const reseal = (copy: typeof exclusions) => {
        copy.sha256 = createHash('sha256')
          .update(
            JSON.stringify(copy.data, (_key, value) =>
              value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
                : value,
            ),
          )
          .digest('hex');
        return copy;
      };
      const widenedScope = structuredClone(exclusions);
      widenedScope.data.uninstallScopes = required(widenedScope.data.uninstallScopes).map((row, index) =>
        index === 0 ? { ...row, generation_ceiling: '2' } : row,
      );
      await expect(importErasureExclusions(target, reseal(widenedScope))).rejects.toThrow(
        'conflicting copied erasure identity',
      );
      const widened = structuredClone(exclusions);
      widened.data.assetFences.push({
        shop_id: shopId,
        asset_id: randomUUID(),
        source_inbox_id: privacy.id,
        created_at: new Date().toISOString(),
      });
      widened.sha256 = createHash('sha256')
        .update(
          JSON.stringify(widened.data, (_key, value) =>
            value && typeof value === 'object' && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
              : value,
          ),
        )
        .digest('hex');
      await expect(importErasureExclusions(target, widened)).rejects.toThrow('foreign erasure fence');
      expect(await importErasureExclusions(target, exclusions)).toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
      });
      expect((await target.query('SELECT state FROM artwork_assets WHERE asset_id=$1', [assetId])).rows[0].state).toBe(
        'DELETING',
      );
      expect(
        (await target.query('SELECT installation_generation::text FROM shop_privacy_fences WHERE shop_id=$1', [shopId]))
          .rows,
      ).toEqual([{ installation_generation: '1' }]);
      expect(
        (
          await target.query('SELECT deactivated_at FROM installation_generations WHERE shop_id=$1 AND generation=2', [
            shopId,
          ])
        ).rows[0].deactivated_at,
      ).toBe(null);
      expect(
        (await target.query('SELECT operation FROM customer_privacy_receipts WHERE inbox_id=$1', [privacy.id])).rows[0]
          .operation,
      ).toBe('SHOP_ERASURE_BLOCKED');
      expect(
        (await target.query('SELECT count(*)::integer AS count FROM uninstall_privacy_recoveries')).rows[0].count,
      ).toBe(1);
      expect(await importErasureExclusions(target, exclusions)).toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
      });
    } finally {
      await db?.destroy();
      await source?.end();
      await target?.end();
      await admin.query('DROP DATABASE IF EXISTS ' + targetName);
      await admin.query('DROP DATABASE IF EXISTS ' + sourceName);
      await admin.end();
      await rm(temporary, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(Boolean(process.env.PRIVACY_RESTORE_TEST_URL))(
  'a successor erasure decision survives actual restore and backs its fence before import finalizes',
  async () => {
    const address = process.env.PRIVACY_RESTORE_TEST_URL!;
    if (
      address !== process.env.DATABASE_URL ||
      !new URL(address).searchParams.get('host')?.startsWith('/tmp/insignia-restore-pg-')
    )
      throw Error('Fresh private restore cluster required');
    const tools = process.env.PRIVACY_PG_TOOLS!;
    const { createUninstallPrivacyRepository } = await import('../src/repositories/uninstall-privacy.js');
    const admin = new Pool({ connectionString: address });
    const suffix = randomUUID().replaceAll('-', '');
    const sourceName = 'successor_source_' + suffix,
      targetName = 'successor_target_' + suffix;
    const sourceUrl = new URL(address);
    sourceUrl.pathname = '/' + sourceName;
    const targetUrl = new URL(address);
    targetUrl.pathname = '/' + targetName;
    const temporary = await mkdtemp(join(tmpdir(), 'insignia-successor-restore-'));
    let source: Pool | undefined, target: Pool | undefined, db: ReturnType<typeof createDatabase> | undefined;
    try {
      const schema = join(temporary, 'schema.dump');
      execFileSync(
        join(tools, 'pg_dump'),
        ['--schema-only', '--exclude-schema=pgboss', '--format=custom', '--file', schema, '--dbname', address],
        { stdio: 'pipe' },
      );
      await admin.query('CREATE DATABASE ' + sourceName);
      await admin.query('CREATE DATABASE ' + targetName);
      execFileSync(join(tools, 'pg_restore'), ['--no-owner', '--exit-on-error', '--dbname', sourceUrl.href, schema], {
        stdio: 'pipe',
      });
      source = new Pool({ connectionString: sourceUrl.href });
      await source.query('INSERT INTO shop_privacy_proof_key VALUES(true,$1)', [
        (await admin.query('SELECT secret FROM shop_privacy_proof_key')).rows[0].secret,
      ]);
      await source.query(
        'INSERT INTO schema_migrations(version) SELECT version FROM jsonb_to_recordset($1::jsonb) AS rows(version text)',
        [JSON.stringify((await admin.query('SELECT version FROM schema_migrations')).rows)],
      );
      db = createDatabase(new Pool({ connectionString: sourceUrl.href }));
      const shopId = randomUUID(),
        domain = 's' + suffix + '.myshopify.com',
        provider = '987654322' + Math.floor(Math.random() * 10000);
      const tenant = createTenantRepository(db);
      await db.transaction().execute((tx) =>
        tenant.createShop(tx, {
          shopId,
          shopDomain: domain,
          shopifyShopId: provider,
          externalInstallationId: 'gid://shopify/AppInstallation/881',
        }),
      );
      await source.query("INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,gen_random_uuid(),'Print')", [
        shopId,
      ]);
      const hooks = createShopifyWebhookRepository(db);
      const deliver = (topic: string, body: unknown) =>
        hooks.receive({
          shopDomain: domain,
          topic,
          apiVersion: '2026-07',
          deliveryId: randomUUID(),
          triggeredAt: new Date(),
          eventId: null,
          name: null,
          rawBody: Buffer.from(JSON.stringify(body)),
        });
      const privateUninstall = async (generation: number) => {
        const uninstall = await deliver('app/uninstalled', { id: provider, myshopify_domain: domain });
        const digest = createHash('sha256').update(`${suffix}:${generation}`).digest('hex');
        await source!.query(
          "INSERT INTO uninstall_destinations(capability_digest,shop_id,installation_generation,external_installation_id,state) VALUES($1,$2,$3,$4,'prepared')",
          [digest, shopId, generation, `gid://shopify/AppInstallation/88${generation}`],
        );
        await source!.query(
          "UPDATE uninstall_destinations SET state='dispatched',dispatched_at=clock_timestamp() WHERE capability_digest=$1",
          [digest],
        );
        await source!.query('INSERT INTO uninstall_delivery_authority VALUES($1,$2,clock_timestamp())', [
          uninstall.id,
          digest,
        ]);
      };
      await privateUninstall(1);
      await db.transaction().execute((tx) => tenant.deactivateCurrent(tx, shopId, '1'));
      await db.transaction().execute((tx) => tenant.startInstallation(tx, shopId, 'gid://shopify/AppInstallation/882'));
      await privateUninstall(2);
      const privacy = await deliver('shop/redact', { shop_id: provider, shop_domain: domain });
      expect(await createCustomerPrivacyRepository(db).processInbox(privacy.id)).toMatchObject({
        kind: 'SHOP_ERASURE_BLOCKED',
      });
      await db.transaction().execute((tx) => tenant.deactivateCurrent(tx, shopId, '2'));
      await source.query(
        "UPDATE installation_generations SET activated_at=activated_at-interval '3 days',deactivated_at=deactivated_at-interval '3 days' WHERE shop_id=$1 AND generation=2",
        [shopId],
      );
      const backup = join(temporary, 'before-recovery.dump');
      execFileSync(join(tools, 'pg_dump'), ['--format=custom', '--file', backup, '--dbname', sourceUrl.href], {
        stdio: 'pipe',
      });
      expect(await createUninstallPrivacyRepository(db).recoverPending(100)).toBe(2);
      await source.query('SELECT public.cleanup_customer_privacy_inboxes(100)');
      const exclusions = await exportErasureExclusions(source);
      expect(exclusions.data.uninstallRecoveries).toMatchObject([{ installation_generation: '1' }]);
      expect(exclusions.data.successorDecisions).toMatchObject([
        { installation_generation: '2', external_installation_id: 'gid://shopify/AppInstallation/882' },
      ]);
      execFileSync(join(tools, 'pg_restore'), ['--no-owner', '--exit-on-error', '--dbname', targetUrl.href, backup], {
        stdio: 'pipe',
      });
      target = new Pool({ connectionString: targetUrl.href });
      const unbacked = structuredClone(exclusions);
      unbacked.data.successorDecisions = [];
      unbacked.sha256 = createHash('sha256')
        .update(
          JSON.stringify(unbacked.data, (_key, value) =>
            value && typeof value === 'object' && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
              : value,
          ),
        )
        .digest('hex');
      await expect(importErasureExclusions(target, unbacked)).rejects.toThrow('foreign erasure fence');
      expect(await importErasureExclusions(target, exclusions)).toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
        // Each generation waits for the other once; the worker finishes the drain.
        finalization: { dependency_pending: 2 },
      });
      expect(
        (
          await target.query(
            'SELECT installation_generation::text FROM shop_privacy_finalization_targets WHERE shop_id=$1 ORDER BY 1',
            [shopId],
          )
        ).rows,
      ).toEqual([{ installation_generation: '1' }, { installation_generation: '2' }]);
      expect(
        (await target.query('SELECT count(*)::integer AS count FROM method_catalog WHERE shop_id=$1', [shopId])).rows[0]
          .count,
      ).toBe(0);
      expect(
        (await target.query('SELECT operation FROM customer_privacy_receipts WHERE inbox_id=$1', [privacy.id])).rows[0]
          .operation,
      ).toBe('SHOP_ERASURE_BLOCKED');
      // A repeated import after the successor's installation ID was tokenised is exact.
      expect(await importErasureExclusions(target, exclusions)).toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
      });
      const finalize = async (generation: number) =>
        (
          await target!.query('SELECT public.finalize_shop_privacy_generation($1,$2,100) AS result', [
            shopId,
            generation,
          ])
        ).rows[0].result;
      let results: string[] = [];
      for (let round = 0; round < 50 && results.join() !== 'drained,drained'; round++) {
        await target.query(
          `UPDATE shopify_webhook_deliveries d SET queue_cleanup_pending=false FROM shop_privacy_transport_scope t
           WHERE d.inbox_id=t.inbox_id AND t.shop_id=$1`,
          [shopId],
        );
        results = [await finalize(2), await finalize(1)];
      }
      expect(results).toEqual(['drained', 'drained']);
      expect((await target.query('SELECT shopify_shop_id FROM shops WHERE shop_id=$1', [shopId])).rows).toEqual([
        { shopify_shop_id: null },
      ]);
      // Export refuses a source whose successor fence no decision backs.
      await source.query(
        'ALTER TABLE shop_privacy_successor_decisions DISABLE TRIGGER USER; DELETE FROM shop_privacy_successor_decisions',
      );
      await expect(exportErasureExclusions(source)).rejects.toThrow('foreign erasure fence');
    } finally {
      await db?.destroy();
      await source?.end();
      await target?.end();
      await admin.query('DROP DATABASE IF EXISTS ' + targetName);
      await admin.query('DROP DATABASE IF EXISTS ' + sourceName);
      await admin.end();
      await rm(temporary, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(Boolean(process.env.PRIVACY_RESTORE_TEST_URL))(
  'a customer erasure of an order that a shop erasure already covers is exported after a reinstall, an uncovered one never',
  async () => {
    const address = process.env.PRIVACY_RESTORE_TEST_URL!;
    if (
      address !== process.env.DATABASE_URL ||
      !new URL(address).searchParams.get('host')?.startsWith('/tmp/insignia-restore-pg-')
    )
      throw Error('Fresh private restore cluster required');
    const tools = process.env.PRIVACY_PG_TOOLS!;
    const admin = new Pool({ connectionString: address });
    const suffix = randomUUID().replaceAll('-', '');
    const names = { source: `covered_source_${suffix}`, target: `covered_target_${suffix}` };
    const url = (name: string) => Object.assign(new URL(address), { pathname: `/${name}` }).href;
    const temporary = await mkdtemp(join(tmpdir(), 'insignia-covered-restore-'));
    const copy = (from: string, to: string, ...options: string[]) => {
      const file = join(temporary, to);
      execFileSync(join(tools, 'pg_dump'), [...options, '--format=custom', '--file', file, '--dbname', url(from)]);
      execFileSync(join(tools, 'pg_restore'), ['--no-owner', '--exit-on-error', '--dbname', url(to), file]);
    };
    let source: Pool | undefined, target: Pool | undefined, db: ReturnType<typeof createDatabase> | undefined;
    try {
      for (const name of Object.values(names)) await admin.query(`CREATE DATABASE ${name}`);
      copy(new URL(address).pathname.slice(1), names.source, '--schema-only', '--exclude-schema=pgboss');
      source = new Pool({ connectionString: url(names.source) });
      db = createDatabase(new Pool({ connectionString: url(names.source) }));
      await source.query('INSERT INTO shop_privacy_proof_key VALUES(true,$1)', [
        (await admin.query('SELECT secret FROM shop_privacy_proof_key')).rows[0].secret,
      ]);
      await source.query(
        'INSERT INTO schema_migrations(version) SELECT version FROM jsonb_to_recordset($1::jsonb) AS rows(version text)',
        [JSON.stringify((await admin.query('SELECT version FROM schema_migrations')).rows)],
      );
      const shopId = randomUUID(),
        shopDomain = `c${suffix}.myshopify.com`,
        shopifyShopId = `987654323${Math.floor(Math.random() * 10000)}`;
      const tenant = createTenantRepository(db);
      await db.transaction().execute((tx) =>
        tenant.createShop(tx, {
          shopId,
          shopDomain,
          shopifyShopId,
          externalInstallationId: 'gid://shopify/AppInstallation/991',
        }),
      );
      const order = (number: number) => `gid://shopify/Order/${number}`;
      const store = (number: number, generation: number) =>
        source!.query(
          "INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor) VALUES($1,$2,$3,$4,clock_timestamp(),'USD',2001)",
          [randomUUID(), shopId, generation, order(number)],
        );
      const redact = async (topic: string, body: object) => {
        const receipt = await createShopifyWebhookRepository(db!).receive({
          shopDomain,
          topic,
          apiVersion: '2026-07',
          deliveryId: randomUUID(),
          triggeredAt: new Date(),
          eventId: null,
          name: null,
          rawBody: Buffer.from(JSON.stringify({ shop_id: shopifyShopId, ...body })),
        });
        return { id: receipt.id, ...(await createCustomerPrivacyRepository(db!).processInbox(receipt.id)) };
      };
      const redactCustomer = (...orders: number[]) =>
        redact('customers/redact', { customer: { id: 1 }, orders_to_redact: orders });
      await store(501, 1);
      await store(502, 1);
      await db.transaction().execute((tx) => tenant.deactivateCurrent(tx, shopId, '1'));
      expect(await redact('shop/redact', { shop_domain: shopDomain })).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
      const whileUninstalled = await redactCustomer(501);
      await db.transaction().execute((tx) => tenant.startInstallation(tx, shopId, 'gid://shopify/AppInstallation/992'));
      copy(names.source, names.target);
      target = new Pool({ connectionString: url(names.target) });
      const afterReinstall = await redactCustomer(502, 503);
      const unfencedLinks = [
        { inbox_id: whileUninstalled.id, order_id: order(501) },
        { inbox_id: afterReinstall.id, order_id: order(502) },
      ];
      const exported = async () => {
        const { data } = await exportErasureExclusions(source!);
        expect(data.links).toHaveLength(3);
        expect(data.links).toEqual(expect.arrayContaining(unfencedLinks));
        expect(data.orderFences).toMatchObject([{ order_id: order(503), source_inbox_id: afterReinstall.id }]);
      };
      await exported();
      // The finalizer deletes the stored orders and the shop's order fences, and then stays pending.
      let outcome = 'progress';
      while (outcome === 'progress')
        outcome = (await source.query('SELECT public.finalize_shop_privacy_generation($1,1,100) AS result', [shopId]))
          .rows[0].result;
      expect(outcome).toBe('dependency_pending');
      expect((await source.query('SELECT 1 FROM purchase_orders')).rowCount).toBe(0);
      await exported();

      const exclusions = await exportErasureExclusions(source);
      const storedIn = async (generation: number) =>
        (
          await target!.query('SELECT order_id FROM purchase_orders WHERE installation_generation=$1 ORDER BY 1', [
            generation,
          ])
        ).rows.map((row) => row.order_id);
      expect(await storedIn(1)).toEqual([order(501), order(502)]);

      const refused = 'unbound order exclusion';
      const reseal = (change: (data: typeof exclusions.data) => void) => {
        const changed = structuredClone(exclusions);
        change(changed.data);
        changed.sha256 = createHash('sha256')
          .update(
            JSON.stringify(changed.data, (_key, value) =>
              value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
                : value,
            ),
          )
          .digest('hex');
        return changed;
      };
      // Without the shop's fence, or with one made after the customer erasure, nothing covers the order.
      await expect(
        importErasureExclusions(
          target,
          reseal((data) => {
            data.shopFences = [];
          }),
        ),
      ).rejects.toThrow(refused);
      await expect(
        importErasureExclusions(
          target,
          reseal((data) => {
            data.shopFences = data.shopFences.map((row) => ({ ...row, created_at: new Date().toISOString() }));
          }),
        ),
      ).rejects.toThrow(refused);
      // The backup stores one of the orders for the new installation, which the shop erasure doesn't cover.
      const move = async (generation: number) => {
        await target!.query('ALTER TABLE purchase_orders DISABLE TRIGGER USER');
        await target!.query('UPDATE purchase_orders SET installation_generation=$1 WHERE order_id=$2', [
          generation,
          order(502),
        ]);
        await target!.query('ALTER TABLE purchase_orders ENABLE TRIGGER USER');
      };
      await move(2);
      await expect(importErasureExclusions(target, exclusions)).rejects.toThrow(refused);
      expect((await target.query('SELECT 1 FROM customer_privacy_receipts')).rowCount).toBe(2);
      await move(1);

      expect(await importErasureExclusions(target, exclusions)).toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
      });
      expect(await storedIn(1)).toEqual([]);
      expect((await target.query('SELECT 1 FROM customer_privacy_order_links')).rowCount).toBe(3);
      expect(await importErasureExclusions(target, exclusions)).toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
      });

      // The same order stored for the active installation in the source itself: no export.
      await store(501, 2);
      await expect(exportErasureExclusions(source)).rejects.toThrow(refused);
    } finally {
      await db?.destroy();
      await source?.end();
      await target?.end();
      for (const name of Object.values(names)) await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
      await rm(temporary, { recursive: true, force: true });
    }
  },
  30000,
);
