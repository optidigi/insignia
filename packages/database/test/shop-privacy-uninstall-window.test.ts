import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client/database.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createUninstallLifecycleRepository } from '../src/repositories/uninstall-lifecycle.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';
import { openTestDatabase } from './support/postgres.js';
import {
  erasedRows,
  seededRows,
  uninstallWindowFixture,
  type WindowCase,
  type WindowShop,
} from './support/uninstall-window-fixture.js';

// Owner decision, 18 December 2026 (#1032): shop/redact may precede the exact private uninstall proof by at most
// five minutes when that same installation's generic uninstall had already arrived.
describe.runIf(Boolean(process.env.DATABASE_URL))(
  'shop/redact just before the private uninstall',
  {
    timeout: 60_000,
  },
  () => {
    let db: Awaited<ReturnType<typeof openTestDatabase>>;
    let fx: ReturnType<typeof uninstallWindowFixture>;
    /** Warnings from recovery: a candidate the batch selected and the recovery function then refused. */
    const skipped: string[] = [];
    beforeAll(async () => {
      await (await openTestDatabase()).destroy(); // version check
      const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
      pool.on('connect', (client) => client.on('notice', (notice) => skipped.push(String(notice.message))));
      db = createDatabase(pool);
      fx = uninstallWindowFixture(db);
    });
    afterAll(async () => db?.destroy());

    const recoverPending = () => createUninstallPrivacyRepository(db).recoverPending(1000);
    const recoverExact = (w: WindowCase) =>
      sql`SELECT public.recover_successor_shop_privacy(${w.request}::uuid,${w.uninstall}::uuid)`.execute(db);

    async function expectErasable(w: WindowCase) {
      await recoverPending();
      expect(await fx.decisions(w.shop.shopId)).toEqual(['2']);
    }
    /** The batch must not select the case, and the recovery function must refuse it on its own. */
    async function expectHeld(w: WindowCase, reason: string | RegExp = 'privacy receipt predates the exact uninstall') {
      await recoverPending();
      expect(skipped.filter((message) => message.includes(w.request))).toEqual([]);
      await expect(recoverExact(w)).rejects.toThrow(reason);
      expect(await fx.decisions(w.shop.shopId)).toEqual([]);
      expect(await fx.finalize(w.shop.shopId, 2)).toBe('no_authority');
      expect(await fx.merchantRows(w.shop.shopId)).toEqual(seededRows);
    }

    it('erases both inactive installations once, and nothing of another shop', async () => {
      const other = await fx.window({}, { generic: null });
      const w = await fx.window();
      await expectErasable(w);
      expect(await fx.drain(w.shop.shopId)).toEqual(['drained', 'drained']);
      expect(await fx.drained(w.shop.shopId)).toEqual(['1', '2']);
      expect(await fx.merchantRows(w.shop.shopId)).toEqual(erasedRows);
      expect(
        (
          await sql`SELECT shop_domain,shopify_shop_id,
          (SELECT operation FROM customer_privacy_receipts WHERE inbox_id=${w.request}::uuid) AS receipt
          FROM shops WHERE shop_id=${w.shop.shopId}`.execute(db)
        ).rows,
      ).toEqual([
        { shop_domain: `${w.shop.shopId}.erased.invalid`, shopify_shop_id: null, receipt: 'SHOP_ERASURE_BLOCKED' },
      ]);
      const proof = async () =>
        (
          await sql`SELECT to_jsonb(d) AS decision,to_jsonb(f) AS fence,to_jsonb(p) AS progress
          FROM shop_privacy_successor_decisions d JOIN shop_privacy_fences f USING(shop_id,installation_generation)
          JOIN shop_privacy_finalization p USING(shop_id,installation_generation) WHERE shop_id=${w.shop.shopId}`.execute(
            db,
          )
        ).rows;
      const settled = await proof();
      await recoverPending();
      expect(await fx.drain(w.shop.shopId)).toEqual(['drained', 'drained']);
      expect(await proof()).toEqual(settled);
      expect(await fx.merchantRows(other.shop.shopId)).toEqual(seededRows);
      expect(await fx.decisions(other.shop.shopId)).toEqual([]);
    });

    it.each([
      { title: 'private proof exactly 5 minutes later', timeline: { uninstall: '5 minutes' } },
      { title: 'generic uninstall at the same instant as the request', timeline: { generic: '0' } },
      { title: 'generic uninstall at the activation instant', timeline: { generic: '-24 hours' } },
      { title: 'inactive for 49 hours', timeline: { inactiveHours: 49 } },
    ])('accepts $title', async ({ timeline }) => expectErasable(await fx.window(timeline)));

    it.each([
      { title: 'private proof just over 5 minutes later', timeline: { uninstall: '5 minutes 1 microsecond' } },
      { title: 'generic uninstall just after the request', timeline: { generic: '1 microsecond' } },
      {
        title: 'generic uninstall before this installation started',
        timeline: { generic: '-24 hours -1 microsecond' },
      },
    ])('holds $title', async ({ timeline }) => expectHeld(await fx.window(timeline)));

    it('waits for 48 hours of inactivity', async () => {
      await expectHeld(await fx.window({ inactiveHours: 47 }), 'grace period has not elapsed');
    });

    it.each([{ uninstall: '0' }, { uninstall: '-1 microsecond' }, { uninstall: '-1 hour' }])(
      'keeps accepting a private proof at $uninstall from the request without any generic uninstall',
      async (timeline) => expectErasable(await fx.window(timeline, { generic: null, firstGeneric: async () => {} })),
    );

    describe('holds the request when the generic uninstall does not prove this installation', () => {
      it('is missing', async () => expectHeld(await fx.window({}, { generic: null })));

      it('names another shop in its signed body', async () => {
        const other = await fx.createShop();
        await expectHeld(
          await fx.window(
            {},
            { generic: (shop) => fx.receive(shop, 'app/uninstalled', { signedShopId: other.shopifyShopId }) },
          ),
        );
      });

      it('belongs to another shop', async () => {
        const other = await fx.createShop();
        await expectHeld(await fx.window({}, { generic: () => fx.receive(other, 'app/uninstalled') }));
      });

      it('arrived while the earlier installation was current', async () => {
        const early: string[] = [];
        const w = await fx.window(
          {},
          {
            firstGeneric: async (shop) => {
              early.push(await fx.receive(shop, 'app/uninstalled'), await fx.receive(shop, 'app/uninstalled'));
            },
            generic: async () => null,
          },
        );
        // Even collected inside generation 2's window, its frozen scope still names generation 1.
        const { at } = (
          await sql<{
            at: string;
          }>`SELECT collected_at::text AS at FROM inbox_messages WHERE id=${w.request}::uuid`.execute(db)
        ).rows[0]!;
        await fx.collect(early[1]!, await fx.shift(at, '-143 milliseconds'));
        await expectHeld(w);
      });

      it('could be a late retry from the earlier installation', async () => {
        // Only one generic callback ever arrived, after the reinstall: it may be about generation 1.
        await expectHeld(await fx.window({}, { firstGeneric: async () => {} }));
      });

      it("was later bound to the earlier installation's private address", async () => {
        await expectHeld(
          await fx.window(
            {},
            {
              generic: async (shop) => {
                const deliveryId = `shared-${shop.shopId}`;
                const id = await fx.receive(shop, 'app/uninstalled', { deliveryId });
                await fx.receive(shop, 'app/uninstalled', { deliveryId, digest: await fx.destination(shop, 1) });
                return id;
              },
            },
          ),
        );
      });

      it('was stored without an authenticated shop scope', async () => {
        const w = await fx.window({}, { generic: null });
        await sql`WITH forged AS (
          INSERT INTO inbox_messages(id,source,payload,payload_sha256,received_at,retention_class,purge_after)
          VALUES(gen_random_uuid(),'shopify','{}'::bytea,encode(sha256('{}'::bytea),'hex'),clock_timestamp(),'shopify-webhook',clock_timestamp()+interval '7 days')
          RETURNING id)
        INSERT INTO shopify_webhook_deliveries(inbox_id,shop_domain,delivery_id,topic,api_version,triggered_at)
        SELECT id,${w.shop.shopDomain},id::text,'app/uninstalled','2026-10',clock_timestamp() FROM forged`.execute(db);
        await expectHeld(w);
      });
    });

    describe('with three installations', () => {
      it('erases all three when each has its own generic uninstall', async () => {
        const w = await fx.threeGenerations();
        await recoverPending();
        expect(await fx.decisions(w.shop.shopId)).toEqual(['2', '3']); // generation 1 has its own recovery record
        expect(await fx.drain(w.shop.shopId, [3, 2, 1])).toEqual(['drained', 'drained', 'drained']);
        expect(await fx.drained(w.shop.shopId)).toEqual(['1', '2', '3']);
        expect(await fx.merchantRows(w.shop.shopId)).toEqual(erasedRows);
      });

      it('holds the third when only the middle one has no generic uninstall', async () => {
        const w = await fx.threeGenerations(false);
        await recoverPending();
        expect(skipped.filter((message) => message.includes(w.request))).toEqual([]);
        await expect(recoverExact(w)).rejects.toThrow('privacy receipt predates the exact uninstall');
        // Generation 2 qualifies by itself: its private proof precedes the request.
        expect(await fx.decisions(w.shop.shopId)).toEqual(['2']);
        expect(await fx.finalize(w.shop.shopId, 3)).toBe('no_authority');
        expect(await fx.merchantRows(w.shop.shopId)).toEqual(seededRows);
      });
    });

    it('holds while the installation is active or its provider identity changed', async () => {
      const active = await fx.window();
      await sql`UPDATE installation_generations SET deactivated_at=NULL
      WHERE shop_id=${active.shop.shopId} AND generation=2`.execute(db);
      await expectHeld(active, 'independently inactive exact installation required');
      const changed = await fx.window();
      await sql`UPDATE installation_generations SET external_installation_id='gid://shopify/AppInstallation/9'
      WHERE shop_id=${changed.shop.shopId} AND generation=2`.execute(db);
      await expectHeld(changed, 'independently inactive exact installation required');
    });

    it('holds while a customer data request is open', async () => {
      const w = await fx.window();
      await fx.receive(w.shop, 'customers/data_request');
      await expectHeld(w, 'customer data request must be resolved');
    });

    it("holds behind another request's fence", async () => {
      const w = await fx.window();
      const another = await fx.window({}, { generic: null });
      await db.transaction().execute(async (tx) => {
        await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
        await sql`INSERT INTO shop_privacy_fences(shop_id,installation_generation,source_inbox_id)
        VALUES(${w.shop.shopId},2,${another.request}::uuid)`.execute(tx);
      });
      await expectHeld(w, 'successor fence belongs to another privacy receipt');
    });

    describe('a merchant who reinstalls', () => {
      async function startThird(shop: WindowShop) {
        await fx.reinstall(shop, 3);
        await fx.credential(shop, 3);
      }
      async function expectThirdUntouched(shop: WindowShop, before: Awaited<ReturnType<typeof fx.merchantRows>>) {
        expect(await fx.merchantRows(shop.shopId)).toEqual(before);
        expect(
          (
            await sql`SELECT s.shop_domain,s.current_generation::text AS current,i.deactivated_at,
            (SELECT state FROM shop_credentials c WHERE c.shop_id=s.shop_id AND c.installation_generation=3) AS credential
            FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=3
            WHERE s.shop_id=${shop.shopId}`.execute(db)
          ).rows,
        ).toEqual([{ shop_domain: shop.shopDomain, current: '3', deactivated_at: null, credential: 'active' }]);
        expect(await fx.finalize(shop.shopId, 3)).toBe('no_authority');
      }

      it('before recovery keeps the shared settings and the new installation', async () => {
        const w = await fx.window();
        await startThird(w.shop);
        await recoverPending();
        expect(await fx.drain(w.shop.shopId)).toEqual(['dependency_pending', 'dependency_pending']);
        await expectThirdUntouched(w.shop, seededRows); // generation 2's credential went, generation 3's stays
      });

      it('during recovery wins the shop lock and keeps the shared settings', async () => {
        const w = await fx.window();
        await db.transaction().execute(async (tx) => {
          await sql`SELECT 1 FROM shops WHERE shop_id=${w.shop.shopId} FOR UPDATE`.execute(tx);
          await recoverPending();
          expect(await fx.decisions(w.shop.shopId)).toEqual([]);
          await expect(recoverExact(w)).rejects.toMatchObject({ code: '55P03' });
        });
        await startThird(w.shop);
        await recoverPending();
        await fx.drain(w.shop.shopId);
        await expectThirdUntouched(w.shop, seededRows);
      });

      it('between finalizer slices stops shared deletion', async () => {
        const w = await fx.window();
        await expectErasable(w);
        for (let n = 0; n < 50 && (await fx.count('idempotency_records', w.shop.shopId)) > 0; n++) {
          await fx.confirmQueueCleanup(w.shop.shopId);
          expect(await fx.finalize(w.shop.shopId, 2)).toBe('progress');
        }
        await startThird(w.shop);
        const before = await fx.merchantRows(w.shop.shopId);
        expect(before).toMatchObject({ shop_credentials: 1, product_configs: 1, config_revisions: 1 });
        expect(await fx.drain(w.shop.shopId)).toEqual(['dependency_pending', 'dependency_pending']);
        await expectThirdUntouched(w.shop, before);
      });
    });

    it('still finds the proof weeks later, after payload expiry, fact erasure and routing compaction', async () => {
      const w = await fx.window({ inactiveHours: 21 * 24 });
      await createUninstallLifecycleRepository(db).coverGenericCleanup(1000);
      const webhooks = createShopifyWebhookRepository(db);
      await webhooks.eraseExpiredPayloads(100);
      await sql`UPDATE webhook_obligation_facts SET captured_fields='{}',facts_erased_at=clock_timestamp()
      WHERE inbox_id=${w.generic}::uuid`.execute(db);
      // Other tests share this database, so clean until nothing is left.
      while ((await webhooks.cleanupExpiredQueueJobs(100, async () => true)).length > 0);
      await createCustomerPrivacyRepository(db).finalizePendingShops();
      expect(
        (
          await sql`SELECT octet_length(e.payload) AS bytes,e.external_delivery_id,
          EXISTS(SELECT 1 FROM shopify_webhook_deliveries d WHERE d.inbox_id=e.id) AS routed,
          (SELECT captured_fields FROM webhook_obligation_facts f WHERE f.inbox_id=e.id) AS facts
          FROM inbox_messages e WHERE e.id=${w.generic}::uuid`.execute(db)
        ).rows,
      ).toEqual([{ bytes: 0, external_delivery_id: null, routed: false, facts: {} }]);
      await expectErasable(w);
      expect(await fx.drain(w.shop.shopId)).toEqual(['drained', 'drained']);
      expect(await fx.merchantRows(w.shop.shopId)).toEqual(erasedRows);
    });

    it('keeps the shared rule private to the schema owner', async () => {
      expect(
        (
          await sql`SELECT p.proname,p.proowner=o.proowner AS same_owner,p.proconfig,
          has_function_privilege('public',p.oid,'EXECUTE') AS public_execute
          FROM pg_proc p, pg_proc o WHERE p.oid='public.shop_redact_follows_uninstall(uuid,uuid,text,bigint)'::regprocedure
          AND o.oid='public.recover_successor_shop_privacy(uuid,uuid)'::regprocedure`.execute(db)
        ).rows,
      ).toEqual([
        {
          proname: 'shop_redact_follows_uninstall',
          same_owner: true,
          proconfig: ['search_path=pg_catalog'],
          public_execute: false,
        },
      ]);
    });
  },
);
