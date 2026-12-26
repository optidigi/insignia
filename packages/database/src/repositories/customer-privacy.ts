import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';

export type CustomerPrivacyProcessing = {
  kind: 'DATA_REQUEST_PENDING_EXPORT' | 'ERASURE_STAGED' | 'SHOP_ERASURE_STAGED' | 'SHOP_ERASURE_BLOCKED';
  shopId: string;
  requestedOrderCount: number;
  matchedPurchaseCount: number;
};
const uuid = (value: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
type MerchantScope = { shopId: string; installationGeneration: string };
export type PrivacyRequest = {
  inboxId: string;
  requestId: string;
  receivedAt: string;
  fulfillBy: string;
  requestedOrderCount: number;
  matchedPurchaseCount: number;
};
export type PrivacyOrderLink = { orderId: string; purchaseId: string | null };
/** Callers log codes, never messages. */
export type CustomerPrivacyRecovery = {
  recovered: number;
  failed: number;
  overdue: number;
  failures: { inboxId: string; error: unknown }[];
};

/** Topic only routes; the definer rederives purpose from the signed body. */
const PRIVACY_TOPICS = sql.join(['customers/data_request', 'customers/redact', 'shop/redact'].map((t) => sql.lit(t)));
/** Recovery starts after the queue's own retries (6 attempts, up to 120 s each). */
const RECOVERY_GRACE = sql.lit('15 minutes');
const RECOVERY_OVERDUE = sql.lit('1 hour');
/** A redelivery after the queue job is exhausted marks the receipt failed; the definer ignores state. */
const UNPROCESSED = sql`inbox.state IN ('pending','failed')`;

/** The definer rederives purpose, shop and orders from the signed body: callers can't assert erasure authority. */
export function createCustomerPrivacyRepository(db: Kysely<Database>) {
  async function processInbox(inboxId: string, executor: Kysely<Database> = db): Promise<CustomerPrivacyProcessing> {
    if (!uuid(inboxId)) throw new Error('Invalid privacy inbox identity');
    const row = (
      await sql<{
        result: CustomerPrivacyProcessing;
      }>`SELECT public.process_customer_privacy_inbox(${inboxId}::uuid) AS result`.execute(executor)
    ).rows[0];
    if (!row) throw new Error('Privacy processing returned no durable outcome');
    return row.result;
  }
  return {
    async finalizePendingShops() {
      // The queue role's EXECUTE grant is the rollout switch for automatic erasure.
      const permission = await sql<{ enabled: boolean }>`
        SELECT has_function_privilege('public.finalize_pending_shop_privacy(integer)', 'EXECUTE') AS enabled
      `.execute(db);
      if (!permission.rows[0]) throw new Error('Could not verify shop privacy finalization permission');
      if (!permission.rows[0].enabled) return {};
      const result = await sql<{
        summary: Partial<
          Record<'progress' | 'drained' | 'storage_pending' | 'dependency_pending' | 'busy' | 'failed', number>
        >;
      }>`SELECT public.finalize_pending_shop_privacy(3) AS summary`.execute(db);
      if (!result.rows[0]) throw new Error('Shop privacy finalization returned no durable outcome');
      return result.rows[0].summary;
    },
    async blockedShopErasureCount(): Promise<number> {
      return (
        (await sql<{ count: number }>`SELECT public.blocked_shop_privacy_count() AS count`.execute(db)).rows[0]
          ?.count ?? 0
      );
    },
    /** A selection stamp commits first, so a failing receipt retries once per grace period. One transaction per
     * receipt with a 2 s lock wait, so a held shop lock can't stall the pass. */
    async recoverPending(limit = 100): Promise<CustomerPrivacyRecovery> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid privacy recovery budget');
      const ids = await db.transaction().execute(async (tx) => {
        const rows = await sql<{ inbox_id: string }>`
          SELECT delivery.inbox_id FROM shopify_webhook_deliveries delivery
          JOIN inbox_messages inbox ON inbox.id=delivery.inbox_id
          WHERE delivery.topic IN (${PRIVACY_TOPICS}) AND inbox.source='shopify'
            AND inbox.retention_class='shopify-webhook' AND ${UNPROCESSED} AND inbox.erasure_state='retained'
            AND isfinite(inbox.purge_after) AND inbox.purge_after>clock_timestamp()
            AND inbox.received_at<=clock_timestamp()-${RECOVERY_GRACE}::interval
            AND (delivery.queue_recovery_selected_at IS NULL
              OR delivery.queue_recovery_selected_at<=clock_timestamp()-${RECOVERY_GRACE}::interval)
          ORDER BY COALESCE(delivery.queue_recovery_selected_at,inbox.received_at),delivery.inbox_id
          LIMIT ${limit} FOR UPDATE OF delivery SKIP LOCKED`.execute(tx);
        const selected = rows.rows.map((row) => row.inbox_id);
        if (selected.length)
          await sql`UPDATE shopify_webhook_deliveries SET queue_recovery_selected_at=clock_timestamp()
            WHERE inbox_id=ANY(${selected}::uuid[])`.execute(tx);
        return selected;
      });
      let recovered = 0;
      const failures: CustomerPrivacyRecovery['failures'] = [];
      for (const id of ids) {
        try {
          await db.transaction().execute(async (tx) => {
            await sql`SET LOCAL lock_timeout = '2s'`.execute(tx);
            await processInbox(id, tx);
          });
          recovered++;
        } catch (error) {
          failures.push({ inboxId: id, error });
        }
      }
      const overdue = await sql<{ count: string }>`
        SELECT count(*) AS count FROM shopify_webhook_deliveries delivery
        JOIN inbox_messages inbox ON inbox.id=delivery.inbox_id
        WHERE delivery.topic IN (${PRIVACY_TOPICS}) AND inbox.source='shopify'
          AND inbox.retention_class='shopify-webhook' AND ${UNPROCESSED} AND inbox.erasure_state='retained'
          AND isfinite(inbox.purge_after) AND inbox.purge_after>clock_timestamp()
          AND inbox.received_at<=clock_timestamp()-${RECOVERY_OVERDUE}::interval`.execute(db);
      return { recovered, failed: failures.length, overdue: Number(overdue.rows[0]?.count ?? 0), failures };
    },
    async cleanupInboxes(limit = 100): Promise<number> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid privacy inbox budget');
      return (
        (await sql<{ count: number }>`SELECT public.cleanup_customer_privacy_inboxes(${limit}) AS count`.execute(db))
          .rows[0]?.count ?? 0
      );
    },
    async listDataRequests(scope: MerchantScope, after: string | null = null): Promise<PrivacyRequest[]> {
      if (after !== null && !uuid(after)) throw new Error('Invalid privacy cursor');
      const rows = await sql<{
        value: PrivacyRequest;
      }>`SELECT value FROM public.read_customer_privacy_requests(${scope.shopId},${scope.installationGeneration}::bigint,NULL,${after}::uuid) value`.execute(
        db,
      );
      return rows.rows.map((row) => row.value);
    },
    async readDataRequest(scope: MerchantScope, inboxId: string) {
      if (!uuid(inboxId)) throw new Error('Invalid privacy inbox identity');
      const row = (
        await sql<{
          value: PrivacyRequest;
        }>`SELECT value FROM public.read_customer_privacy_requests(${scope.shopId},${scope.installationGeneration}::bigint,${inboxId}::uuid) value`.execute(
          db,
        )
      ).rows[0];
      if (!row) return null;
      const links = await sql<{
        value: PrivacyOrderLink;
      }>`SELECT value FROM public.read_customer_privacy_order_links(${scope.shopId},${scope.installationGeneration}::bigint,${inboxId}::uuid) value`.execute(
        db,
      );
      return { ...row.value, orders: links.rows.map((row) => row.value) };
    },
    async exportOrder(
      scope: MerchantScope,
      inboxId: string,
      purchaseId: string,
      setId: string | null = null,
    ): Promise<Record<string, unknown> | null> {
      if (!uuid(inboxId) || !uuid(purchaseId) || (setId !== null && !uuid(setId)))
        throw new Error('Invalid privacy export identity');
      return (
        (
          await sql<{
            value: Record<string, unknown> | null;
          }>`SELECT public.export_customer_privacy_order(${scope.shopId},${scope.installationGeneration}::bigint,${inboxId}::uuid,${purchaseId}::uuid,${setId}::uuid) AS value`.execute(
            db,
          )
        ).rows[0]?.value ?? null
      );
    },
    processInbox: (inboxId: string) => processInbox(inboxId),
  };
}
export type CustomerPrivacyRepository = ReturnType<typeof createCustomerPrivacyRepository>;
