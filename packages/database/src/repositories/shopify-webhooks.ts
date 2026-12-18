import { createHash, randomUUID } from 'node:crypto';
import { type Kysely, sql, type Transaction } from 'kysely';
import type { Database } from '../client/database.js';
import { purchaseReceiptOutlastsQueueJob } from './purchase.js';
import { createTenantRepository } from './tenant.js';

const WEBHOOK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,61}\.myshopify\.com$/;
const PRIVACY_TOPICS = ['customers/data_request', 'customers/redact', 'shop/redact'];

export type WebhookQueueHandoffState = 'unknown' | 'unconfirmed' | 'confirmed' | 'exhausted';
/** `undispatched`: this first attempt certainly sent no job, so a later one may still send it. */
export type WebhookQueueHandoffOutcome = 'enqueued' | 'already_enqueued' | 'exhausted' | 'missing' | 'undispatched';
export type WebhookPayloadErasure = {
  erasedIds: string[];
  unresolvedExpiredIds: string[];
  blockedPrivacyIds: string[];
  blockedUninstallIds: string[];
  blockedUnknownIds: string[];
  blockedUnsupportedIds: string[];
  unresolvedExpiredCount: number;
  blockedPrivacyCount: number;
  blockedUnknownCount: number;
  blockedUnsupportedCount: number;
};

/** Raw body passed HMAC verification. Bounded routing headers are not covered
 * by that HMAC; their legacy use as routing metadata remains unqualified. */
export type VerifiedShopifyDelivery = {
  shopDomain: string;
  topic: string;
  apiVersion: string;
  deliveryId: string;
  triggeredAt: Date;
  eventId: string | null;
  name: string | null;
  rawBody: Uint8Array;
  /** Private dedicated-destination route only; never parsed from webhook JSON/headers. */
  uninstallCapabilityDigest?: string;
};

export type ShopifyWebhookReceipt = {
  kind: 'received' | 'duplicate' | 'processed' | 'expired';
  id: string;
  shopId: string | null;
  installationGeneration: string | null;
};

export type ShopifyWebhookState = ShopifyWebhookReceipt & {
  topic: string;
  shopDomain: string;
  state: 'pending' | 'leased' | 'processed' | 'failed';
  resolution: 'resolved' | 'unresolved' | 'stale' | 'unverified' | 'unqualified' | 'expired' | 'exhausted';
};

export class ShopifyDeliveryConflictError extends Error {
  constructor() {
    super('Shopify delivery identity conflicts with a previously received delivery');
    this.name = 'ShopifyDeliveryConflictError';
  }
}

function validate(input: VerifiedShopifyDelivery): void {
  if (
    !SHOP_DOMAIN.test(input.shopDomain) ||
    input.deliveryId.length < 1 ||
    input.deliveryId.length > 256 ||
    input.topic.length < 1 ||
    input.topic.length > 128 ||
    input.apiVersion.length < 1 ||
    input.apiVersion.length > 32 ||
    (input.eventId !== null && (input.eventId.length < 1 || input.eventId.length > 256)) ||
    (input.name !== null && (input.name.length < 1 || input.name.length > 128)) ||
    !(input.triggeredAt instanceof Date) ||
    !Number.isFinite(input.triggeredAt.getTime()) ||
    !(input.rawBody instanceof Uint8Array) ||
    input.rawBody.byteLength > 8 * 1024 * 1024
  ) {
    throw new TypeError('Verified Shopify delivery has invalid bounded metadata');
  }
}

/** Signed Shop identity is a diagnostic, not uninstall-purpose or generation
 * authority. Domain can be null in Shopify's Shop payload; when present it
 * must agree with the claimed routing domain. */
function signedUninstallShop(body: Uint8Array, headerDomain: string): { id: string; domainMatches: boolean } {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
  } catch {
    throw new TypeError('Uninstall body is not a Shopify Shop object');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError('Uninstall body is not a Shopify Shop object');
  const shop = value as Record<string, unknown>;
  const id = typeof shop.id === 'number' && Number.isSafeInteger(shop.id) ? String(shop.id) : shop.id;
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(id))
    throw new TypeError('Uninstall body has no valid signed Shop id');
  if (
    !Object.hasOwn(shop, 'myshopify_domain') ||
    (shop.myshopify_domain !== null && typeof shop.myshopify_domain !== 'string')
  )
    throw new TypeError('Uninstall body has no valid Shop domain');
  return { id, domainMatches: shop.myshopify_domain === null || shop.myshopify_domain === headerDomain };
}

async function bindUninstallAuthority(tx: Transaction<Database>, inboxId: string, input: VerifiedShopifyDelivery) {
  if (input.uninstallCapabilityDigest === undefined) return;
  if (input.topic !== 'app/uninstalled' || !/^[a-f0-9]{64}$/.test(input.uninstallCapabilityDigest))
    throw new Error('Invalid uninstall destination');
  const signed = signedUninstallShop(input.rawBody, input.shopDomain);
  const destination = (
    await sql<{ shop_id: string; installation_generation: string }>`
    SELECT d.shop_id,d.installation_generation FROM uninstall_destinations d JOIN shops s ON s.shop_id=d.shop_id
    WHERE d.capability_digest=${input.uninstallCapabilityDigest} AND d.state IN ('dispatched','registered','retired')
      AND s.shop_domain=${input.shopDomain} AND s.shopify_shop_id=${signed.id}`.execute(tx)
  ).rows[0];
  if (!signed.domainMatches || !destination) throw new Error('Unqualified uninstall destination');
  await sql`INSERT INTO uninstall_delivery_authority(inbox_id,capability_digest)
    VALUES(${inboxId}::uuid,${input.uninstallCapabilityDigest}) ON CONFLICT DO NOTHING`.execute(tx);
  const bound = (
    await sql<{ capability_digest: string }>`SELECT capability_digest FROM uninstall_delivery_authority
    WHERE inbox_id=${inboxId}::uuid`.execute(tx)
  ).rows[0];
  if (bound?.capability_digest !== input.uninstallCapabilityDigest) throw new ShopifyDeliveryConflictError();
  await tx
    .updateTable('inbox_messages')
    .set({ shop_id: destination.shop_id, installation_generation: destination.installation_generation })
    .where('id', '=', inboxId)
    .execute();
}

async function snapshotGenericScope(tx: Transaction<Database>, id: string) {
  // Historical migration rehearsals retain the generic fail-closed contract.
  // Missing lifecycle schema grants no authority or enrollment readiness.
  const available = (
    await sql<{
      available: boolean;
    }>`SELECT to_regprocedure('public.snapshot_generic_uninstall_scope(uuid)') IS NOT NULL AS available`.execute(tx)
  ).rows[0]?.available;
  if (available) await sql`SELECT public.snapshot_generic_uninstall_scope(${id}::uuid)`.execute(tx);
}

export type LockedShopifyReceipt = {
  inbox: {
    id: string;
    payload: Buffer;
    payload_sha256: string;
    erasure_state: 'retained' | 'pending' | 'erased';
    shop_id: string | null;
    installation_generation: string | null;
    state: 'pending' | 'leased' | 'processed' | 'failed';
  };
  routing: {
    shop_domain: string;
    delivery_id: string;
    topic: string;
    api_version: string;
    triggered_at: Date;
    event_id: string | null;
    webhook_name: string | null;
    queue_handoff_state: WebhookQueueHandoffState;
  };
};

/** Locks the receipt's inbox row, then reads its routing. */
export async function lockById(tx: Transaction<Database>, id: string): Promise<LockedShopifyReceipt | null> {
  const inbox = await tx
    .selectFrom('inbox_messages')
    .select(['id', 'payload', 'payload_sha256', 'erasure_state', 'shop_id', 'installation_generation', 'state'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!inbox) return null;
  // Read routing AFTER the inbox lock; a pre-wait snapshot could repeat an
  // already committed queue reservation or overlook durable exhaustion.
  const routing = await tx
    .selectFrom('shopify_webhook_deliveries')
    .selectAll()
    .where('inbox_id', '=', id)
    .executeTakeFirst();
  if (!routing) return null;
  return { routing, inbox };
}

async function lockQueueById(
  tx: Transaction<Database>,
  id: string,
): Promise<WebhookQueueHandoffState | 'expired' | null> {
  const inbox = await tx
    .selectFrom('inbox_messages')
    .select(['source', 'retention_class', 'erasure_state'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!inbox) return null;
  const routing = await tx
    .selectFrom('shopify_webhook_deliveries')
    .select('queue_handoff_state')
    .where('inbox_id', '=', id)
    .executeTakeFirst();
  if (routing) return routing.queue_handoff_state;
  if (inbox.source === 'shopify' && inbox.retention_class === 'shopify-webhook' && inbox.erasure_state === 'erased')
    return 'expired';
  return null;
}

export async function payloadUsable(tx: Transaction<Database>, id: string): Promise<boolean> {
  // Re-evaluate database wall time AFTER obtaining any row lock. Transaction
  // start time and a value projected before a lock wait are insufficient.
  const result = await tx
    .selectFrom('inbox_messages')
    .select(
      sql<boolean>`coalesce(source='shopify' AND retention_class='shopify-webhook'
      AND erasure_state='retained' AND purge_after IS NOT NULL AND isfinite(purge_after)
      AND purge_after > clock_timestamp(), false)`.as('usable'),
    )
    .where('id', '=', id)
    .executeTakeFirst();
  return result?.usable === true;
}

/** The receipt's tenant and installation, under the inbox lock; may bind a first-install receipt. */
export async function resolveLocked(
  tx: Transaction<Database>,
  locked: LockedShopifyReceipt,
): Promise<{
  shopId: string | null;
  generation: string | null;
  resolution: 'resolved' | 'unresolved' | 'stale' | 'unverified' | 'unqualified' | 'expired' | 'exhausted';
}> {
  if (!(await payloadUsable(tx, locked.inbox.id)))
    return { shopId: locked.inbox.shop_id, generation: locked.inbox.installation_generation, resolution: 'expired' };
  if (locked.routing.queue_handoff_state === 'exhausted')
    return { shopId: locked.inbox.shop_id, generation: locked.inbox.installation_generation, resolution: 'exhausted' };
  // Lock the shop alone first. A join taken before waiting on reinstall can
  // retain an old installation snapshot; the subsequent read sees the committed
  // generation while this same lock remains held through receipt resolution.
  const shopQuery = tx.selectFrom('shops').select('shop_id');
  const shop = await (locked.inbox.shop_id !== null
    ? shopQuery.where('shop_id', '=', locked.inbox.shop_id)
    : shopQuery.where('shop_domain', '=', locked.routing.shop_domain)
  )
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!(await payloadUsable(tx, locked.inbox.id)))
    return { shopId: locked.inbox.shop_id, generation: locked.inbox.installation_generation, resolution: 'expired' };
  if (!shop)
    return locked.inbox.shop_id !== null && locked.routing.topic !== 'app/uninstalled'
      ? { shopId: locked.inbox.shop_id, generation: locked.inbox.installation_generation, resolution: 'stale' }
      : { shopId: null, generation: null, resolution: 'unresolved' };
  const current = await tx
    .selectFrom('shops')
    .innerJoin('installation_generations as i', (join) =>
      join.onRef('i.shop_id', '=', 'shops.shop_id').onRef('i.generation', '=', 'shops.current_generation'),
    )
    .select([
      'shops.shop_id',
      'shops.shopify_shop_id',
      'shops.current_generation',
      'i.activated_at',
      'i.deactivated_at',
    ])
    .where('shops.shop_id', '=', shop.shop_id)
    .executeTakeFirst();
  if (!current) return { shopId: null, generation: null, resolution: 'unresolved' };
  if (locked.inbox.shop_id !== null && locked.routing.topic !== 'app/uninstalled') {
    return {
      shopId: locked.inbox.shop_id,
      generation: locked.inbox.installation_generation,
      resolution:
        current.current_generation === locked.inbox.installation_generation && current.deactivated_at === null
          ? 'resolved'
          : 'stale',
    };
  }
  if (locked.routing.topic === 'app/uninstalled') {
    const signed = signedUninstallShop(locked.inbox.payload, locked.routing.shop_domain);
    if (current.shopify_shop_id === null || !signed.domainMatches || current.shopify_shop_id !== signed.id)
      return { shopId: null, generation: null, resolution: 'unverified' };
    const lifecycleAvailable = (
      await sql<{
        available: boolean;
      }>`SELECT to_regclass('public.uninstall_delivery_authority') IS NOT NULL AS available`.execute(tx)
    ).rows[0]?.available;
    const authority = lifecycleAvailable
      ? (
          await sql<{ installation_generation: string }>`SELECT d.installation_generation
      FROM uninstall_delivery_authority a JOIN uninstall_destinations d USING(capability_digest)
      WHERE a.inbox_id=${locked.inbox.id}::uuid AND d.shop_id=${current.shop_id}
      AND d.state IN ('dispatched','registered','retired')`.execute(tx)
        ).rows[0]
      : undefined;
    if (authority)
      return {
        shopId: current.shop_id,
        generation: authority.installation_generation,
        resolution: authority.installation_generation === current.current_generation ? 'resolved' : 'stale',
      };
    // Generic HMAC authenticates this Shop body, not the claimed topic/time or
    // app installation. This also excludes old pending header-derived bindings;
    // preserve their stored evidence without treating it as current authority.
    return { shopId: current.shop_id, generation: null, resolution: 'unqualified' };
  }
  if (current.deactivated_at !== null) return { shopId: null, generation: null, resolution: 'stale' };
  // First-install deliveries may precede local installation persistence. On
  // reinstall, a trigger timestamp before activation belongs to the old era.
  if (
    (current.current_generation !== '1' || locked.routing.topic === 'app/uninstalled') &&
    locked.routing.triggered_at < current.activated_at
  ) {
    return { shopId: null, generation: null, resolution: 'stale' };
  }
  await tx
    .updateTable('inbox_messages')
    .set({ shop_id: current.shop_id, installation_generation: current.current_generation })
    .where('id', '=', locked.inbox.id)
    .executeTakeFirstOrThrow();
  locked.inbox.shop_id = current.shop_id;
  locked.inbox.installation_generation = current.current_generation;
  return { shopId: current.shop_id, generation: current.current_generation, resolution: 'resolved' };
}

function assertSame(locked: LockedShopifyReceipt, input: VerifiedShopifyDelivery, hash: string, body: Buffer): void {
  if (
    locked.routing.shop_domain !== input.shopDomain ||
    locked.routing.delivery_id !== input.deliveryId ||
    locked.routing.topic !== input.topic ||
    locked.routing.api_version !== input.apiVersion ||
    locked.routing.triggered_at.getTime() !== input.triggeredAt.getTime() ||
    locked.routing.event_id !== input.eventId ||
    locked.routing.webhook_name !== input.name ||
    locked.inbox.payload_sha256 !== hash ||
    (locked.inbox.erasure_state !== 'erased' && !locked.inbox.payload.equals(body))
  ) {
    throw new ShopifyDeliveryConflictError();
  }
}

export function createShopifyWebhookRepository(database: Kysely<Database>) {
  return {
    /** The callback receives queue identity state only, never an SQL executor.
     * Hold the inbox lock across handoff; processors must independently enforce
     * the database deadline immediately before their business effects. */
    async withQueueHandoff(
      id: string,
      confirm: (state: WebhookQueueHandoffState) => Promise<WebhookQueueHandoffOutcome>,
    ): Promise<WebhookQueueHandoffOutcome | 'expired'> {
      // Both transactions share one connection: waiting for a second one after the reservation could
      // time out, and a reserved send that never happened loses the delivery.
      return database.connection().execute(async (connection) => {
        // This reservation commits BEFORE transport. An external send followed by
        // callback failure/ACK loss cannot roll back the one-shot send permission.
        const firstAttempt = await connection.transaction().execute(async (tx) => {
          const state = await lockQueueById(tx, id);
          if (state === null) throw new Error('Shopify queue handoff identity is absent');
          if (!(await payloadUsable(tx, id)) || state !== 'unconfirmed') return false;
          await tx
            .updateTable('shopify_webhook_deliveries')
            .set({ queue_handoff_state: 'unknown' })
            .where('inbox_id', '=', id)
            .execute();
          return true;
        });
        return connection.transaction().execute(async (tx) => {
          const state = await lockQueueById(tx, id);
          if (state === null) throw new Error('Shopify queue handoff identity is absent');
          if (state === 'expired') return 'expired';
          if (!(await payloadUsable(tx, id))) {
            await tx
              .updateTable('shopify_webhook_deliveries')
              .set({ queue_cleanup_pending: true })
              .where('inbox_id', '=', id)
              .execute();
            return 'expired';
          }
          if (state === 'exhausted') return 'exhausted';
          const sendable = firstAttempt && state === 'unknown';
          const outcome = await confirm(sendable ? 'unconfirmed' : state);
          if (
            !['enqueued', 'already_enqueued', 'exhausted', 'missing'].includes(outcome) &&
            !(outcome === 'undispatched' && sendable)
          )
            throw new TypeError('Invalid webhook queue acknowledgement');
          if (outcome === 'undispatched') {
            // Only the attempt that reserved the one-shot send may give it back.
            await tx
              .updateTable('shopify_webhook_deliveries')
              .set({ queue_handoff_state: 'unconfirmed' })
              .where('inbox_id', '=', id)
              .execute();
            return outcome;
          }
          // A failed job does not exhaust an order receipt with attempts left: the purchase recovery pass
          // owns them (#903), so the handoff stays confirmed and the duplicate delivery is acknowledged.
          const handedOver = outcome === 'exhausted' && (await purchaseReceiptOutlastsQueueJob(tx, id));
          const terminal = !handedOver && (outcome === 'exhausted' || outcome === 'missing');
          await tx
            .updateTable('shopify_webhook_deliveries')
            .set({
              queue_handoff_state: terminal ? 'exhausted' : 'confirmed',
            })
            .where('inbox_id', '=', id)
            .execute();
          if (terminal) {
            await tx
              .updateTable('inbox_messages')
              .set({
                state: sql`CASE WHEN state='processed' THEN state ELSE 'failed' END`,
                last_error_class: sql`CASE WHEN state='processed' THEN last_error_class ELSE ${
                  outcome === 'missing' ? 'webhook_queue_missing' : 'webhook_queue_exhausted'
                } END`,
              })
              .where('id', '=', id)
              .execute();
          }
          if (!(await payloadUsable(tx, id))) {
            await tx
              .updateTable('shopify_webhook_deliveries')
              .set({ queue_cleanup_pending: true })
              .where('inbox_id', '=', id)
              .execute();
            return 'expired';
          }
          return handedOver ? 'already_enqueued' : outcome;
        });
      });
    },
    /** Retry only exact associated queue cleanup after durable deadline exclusion. */
    async cleanupExpiredQueueJobs(limit: number, remove: (id: string) => Promise<boolean>): Promise<string[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid webhook cleanup limit');
      return database.transaction().execute(async (tx) => {
        const rows = await tx
          .selectFrom('shopify_webhook_deliveries as delivery')
          .innerJoin('inbox_messages as inbox', 'inbox.id', 'delivery.inbox_id')
          .select('delivery.inbox_id')
          .where('delivery.queue_cleanup_pending', '=', true)
          .where('inbox.source', '=', 'shopify')
          .where('inbox.retention_class', '=', 'shopify-webhook')
          .where(sql<boolean>`inbox.erasure_state='erased' OR NOT coalesce(
            isfinite(inbox.purge_after) AND inbox.purge_after > clock_timestamp(), false)`)
          .orderBy('delivery.inbox_id')
          .limit(limit)
          .forUpdate('inbox')
          .skipLocked()
          .execute();
        const cleaned: string[] = [];
        for (const row of rows) {
          if (await remove(row.inbox_id)) {
            await tx
              .updateTable('shopify_webhook_deliveries')
              .set({ queue_cleanup_pending: false })
              .where('inbox_id', '=', row.inbox_id)
              .execute();
            cleaned.push(row.inbox_id);
          }
        }
        return cleaned;
      });
    },
    async eraseExpiredPayloads(limit: number): Promise<WebhookPayloadErasure> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid webhook erasure limit');
      return database.transaction().execute(async (tx) => {
        const expiredQuery = tx
          .selectFrom('inbox_messages as inbox')
          .leftJoin('shopify_webhook_deliveries as delivery', 'delivery.inbox_id', 'inbox.id')
          .select(['inbox.id', 'inbox.state', 'delivery.topic'])
          .where('inbox.source', '=', 'shopify')
          .where('inbox.retention_class', '=', 'shopify-webhook')
          .where('inbox.erasure_state', '!=', 'erased')
          .where(sql<boolean>`isfinite(inbox.purge_after) AND inbox.purge_after <= clock_timestamp()`)
          .orderBy('inbox.purge_after', 'asc')
          .orderBy('inbox.id', 'asc')
          .limit(limit);
        // Expiration authorizes only exact-row byte erasure. Body-bound minimal
        // facts remain purpose-unqualified; delivery metadata never widens scope.
        const rows = await expiredQuery.forUpdate('inbox').skipLocked().execute();
        const erasedIds: string[] = [];
        for (const row of rows) {
          const erased = await sql<{
            erased: boolean;
          }>`SELECT public.expire_shopify_webhook_bytes(${row.id}) AS erased`.execute(tx);
          if (erased.rows[0]?.erased === true) erasedIds.push(row.id);
        }
        await sql`SELECT public.expire_shopify_webhook_facts(${limit})`.execute(tx);
        const pending = await sql<{
          id: string;
          state: string;
          topic: string | null;
          category_count: string;
          unresolved_count: string;
        }>`SELECT * FROM public.pending_shopify_webhook_obligations(${limit})`.execute(tx);
        const uninstall = pending.rows.filter((row) => row.topic === 'app/uninstalled');
        const blocked = pending.rows.filter((row) => row.topic !== 'app/uninstalled');
        // Uninstall, privacy and unknown totals include processed history whose facts can never be
        // deleted; its payload retention already happened. Alerts count only unresolved receipts, or
        // they would repeat forever once a processed receipt's bytes expire. The unsupported category
        // already excludes settled receipts in SQL (#488).
        return {
          erasedIds,
          unresolvedExpiredCount: Number(uninstall[0]?.unresolved_count ?? 0),
          blockedPrivacyCount: Number(
            blocked.find((row) => row.topic !== null && PRIVACY_TOPICS.includes(row.topic))?.unresolved_count ?? 0,
          ),
          blockedUnknownCount: Number(blocked.find((row) => row.topic === null)?.unresolved_count ?? 0),
          blockedUnsupportedCount: Number(
            blocked.find((row) => row.topic !== null && !PRIVACY_TOPICS.includes(row.topic))?.category_count ?? 0,
          ),
          unresolvedExpiredIds: uninstall.filter((row) => row.state !== 'processed').map((row) => row.id),
          blockedUninstallIds: uninstall.map((row) => row.id),
          blockedPrivacyIds: blocked
            .filter((row) => row.topic !== null && PRIVACY_TOPICS.includes(row.topic))
            .map((row) => row.id),
          blockedUnknownIds: blocked.filter((row) => row.topic === null).map((row) => row.id),
          blockedUnsupportedIds: blocked
            .filter((row) => row.topic !== null && !PRIVACY_TOPICS.includes(row.topic))
            .map((row) => row.id),
        };
      });
    },
    async unresolvedBacklogCount(): Promise<number> {
      const result = await database
        .selectFrom('inbox_messages')
        .select(sql<string>`count(*)`.as('count'))
        .where('source', '=', 'shopify')
        // Old bindings cannot hide generic uninstall obligations. The indexed
        // topic selects conservative diagnostics, never installation authority.
        .where(sql<boolean>`(shop_id IS NULL OR EXISTS (
          SELECT 1 FROM shopify_webhook_deliveries delivery
          WHERE delivery.inbox_id=inbox_messages.id AND delivery.topic='app/uninstalled'
        ))`)
        .where('state', 'in', ['pending', 'failed'])
        .executeTakeFirstOrThrow();
      const count = Number(result.count);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Unresolved inbox count is invalid');
      return count;
    },
    async pendingUninstallIds(limit: number): Promise<string[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid uninstall recovery limit');
      const rows = await database
        .selectFrom('shopify_webhook_deliveries as delivery')
        .innerJoin('inbox_messages as inbox', 'inbox.id', 'delivery.inbox_id')
        .innerJoin('shops as shop', 'shop.shop_domain', 'delivery.shop_domain')
        .select('delivery.inbox_id')
        .where('delivery.topic', '=', 'app/uninstalled')
        .where('inbox.state', '=', 'pending')
        .where('inbox.source', '=', 'shopify')
        .where('inbox.retention_class', '=', 'shopify-webhook')
        .where('inbox.erasure_state', '=', 'retained')
        .where('delivery.queue_handoff_state', '!=', 'exhausted')
        .where(sql<boolean>`isfinite(inbox.purge_after) AND inbox.purge_after > clock_timestamp()`)
        .orderBy('inbox.received_at', 'asc')
        .limit(limit)
        .execute();
      return rows.map((row) => row.inbox_id);
    },
    /** Commit only transport selection, not success or send permission. Rows
     * rotate durably even if the caller crashes before auditing their queue. */
    async selectUninstallRecoveryIds(limit: number): Promise<string[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid uninstall recovery limit');
      return database.transaction().execute(async (tx) => {
        const rows = await tx
          .selectFrom('inbox_messages as inbox')
          .innerJoin('shopify_webhook_deliveries as delivery', 'delivery.inbox_id', 'inbox.id')
          .innerJoin('shops as shop', 'shop.shop_domain', 'delivery.shop_domain')
          .select('inbox.id as inbox_id')
          .where('delivery.topic', '=', 'app/uninstalled')
          .where('inbox.state', '=', 'pending')
          .where('inbox.source', '=', 'shopify')
          .where('inbox.retention_class', '=', 'shopify-webhook')
          .where('inbox.erasure_state', '=', 'retained')
          .where('delivery.queue_handoff_state', '!=', 'exhausted')
          .where(sql<boolean>`isfinite(inbox.purge_after) AND inbox.purge_after > clock_timestamp()`)
          .orderBy(sql<Date>`COALESCE(delivery.queue_recovery_selected_at, inbox.received_at)`, 'asc')
          .orderBy('inbox.id', 'asc')
          .limit(limit)
          .forUpdate('inbox')
          .skipLocked()
          .execute();
        const ids: string[] = [];
        for (const row of rows) {
          // Inbox was locked first. Read delivery AFTER that lock, in the same
          // order as handoff/processing, so a previous statement snapshot cannot
          // override a committed exhaustion or authorize a fresh send.
          const state = await lockQueueById(tx, row.inbox_id);
          if (state === null || state === 'exhausted' || !(await payloadUsable(tx, row.inbox_id))) continue;
          const inbox = await tx
            .selectFrom('inbox_messages')
            .select('state')
            .where('id', '=', row.inbox_id)
            .executeTakeFirstOrThrow();
          if (inbox.state !== 'pending') continue;
          await tx
            .updateTable('shopify_webhook_deliveries')
            .set({ queue_recovery_selected_at: sql<Date>`clock_timestamp()` })
            .where('inbox_id', '=', row.inbox_id)
            .execute();
          ids.push(row.inbox_id);
        }
        return ids;
      });
    },
    async receive(input: VerifiedShopifyDelivery): Promise<ShopifyWebhookReceipt> {
      validate(input);
      if (input.topic === 'app/uninstalled') signedUninstallShop(input.rawBody, input.shopDomain);
      const body = Buffer.from(input.rawBody);
      const hash = createHash('sha256').update(body).digest('hex');
      const id = randomUUID();
      const now = new Date();
      return database.transaction().execute(async (tx) => {
        // Serialize delivery lookup with the finalizer's raw-to-digest move.
        // Older schema rehearsals predate the compact replay table.
        const { rows } = await sql<{ compactReplay: boolean }>`
          SELECT pg_advisory_xact_lock(hashtextextended(
            jsonb_build_array('shopify-delivery',${input.shopDomain}::text,${input.deliveryId}::text)::text,0)),
            to_regclass('public.shop_privacy_replays') IS NOT NULL AS "compactReplay"
        `.execute(tx);
        if (rows[0]?.compactReplay) {
          const replay = (
            await sql<{ id: string; exact: boolean; shop_id: string | null; installation_generation: string | null }>`
              SELECT * FROM public.lookup_shop_privacy_replay(
                ${input.shopDomain},${input.deliveryId},${input.topic},${input.apiVersion},
                ${input.triggeredAt},${input.eventId},${input.name},${hash})
            `.execute(tx)
          ).rows[0];
          if (replay) {
            if (!replay.exact) throw new ShopifyDeliveryConflictError();
            return {
              kind: 'processed',
              id: replay.id,
              shopId: replay.shop_id,
              installationGeneration: replay.installation_generation,
            };
          }
        }
        // The generic M3-001 key remains per generation. Shopify additionally
        // has a stable key that never changes when the inbox row is resolved.
        const inserted = await tx
          .insertInto('inbox_messages')
          .values({
            id,
            source: 'shopify',
            external_delivery_id: `${input.shopDomain}:${input.deliveryId}`,
            shop_id: null,
            installation_generation: null,
            payload: body,
            payload_sha256: hash,
            received_at: now,
            state: 'pending',
            attempts: 0,
            last_error_class: null,
            lease_owner: null,
            lease_until: null,
            retention_class: 'shopify-webhook',
            purge_after: new Date(now.getTime() + WEBHOOK_RETENTION_MS),
            erasure_state: 'retained',
          })
          .onConflict((conflict) => conflict.doNothing())
          .returning('id')
          .executeTakeFirst();
        if (inserted) {
          const indexed = await tx
            .insertInto('shopify_webhook_deliveries')
            .values({
              inbox_id: id,
              shop_domain: input.shopDomain,
              delivery_id: input.deliveryId,
              topic: input.topic,
              api_version: input.apiVersion,
              triggered_at: input.triggeredAt,
              event_id: input.eventId,
              webhook_name: input.name,
            })
            .onConflict((conflict) => conflict.doNothing())
            .returning('inbox_id')
            .executeTakeFirst();
          if (indexed) {
            await bindUninstallAuthority(tx, id, input);
            const locked = await lockById(tx, id);
            if (!locked) throw new Error('Committed Shopify inbox row has no identity');
            const resolved = await resolveLocked(tx, locked);
            if (input.topic === 'app/uninstalled' && input.uninstallCapabilityDigest === undefined)
              await snapshotGenericScope(tx, id);
            return {
              kind: resolved.resolution === 'expired' ? 'expired' : 'received',
              id,
              shopId: resolved.shopId,
              installationGeneration: resolved.generation,
            };
          }
          await tx.deleteFrom('inbox_messages').where('id', '=', id).executeTakeFirstOrThrow();
        }
        const existing = await tx
          .selectFrom('shopify_webhook_deliveries')
          .select('inbox_id')
          .where('shop_domain', '=', input.shopDomain)
          .where('delivery_id', '=', input.deliveryId)
          .executeTakeFirst();
        if (!existing) throw new ShopifyDeliveryConflictError();
        const locked = await lockById(tx, existing.inbox_id);
        if (!locked) throw new Error('Shopify delivery identity lost its inbox row');
        assertSame(locked, input, hash, body);
        if (locked.inbox.erasure_state !== 'erased') await bindUninstallAuthority(tx, locked.inbox.id, input);
        const resolved = await resolveLocked(tx, locked);
        if (input.topic === 'app/uninstalled' && input.uninstallCapabilityDigest === undefined)
          await snapshotGenericScope(tx, locked.inbox.id);
        return {
          kind:
            resolved.resolution === 'expired'
              ? 'expired'
              : locked.inbox.state === 'processed'
                ? 'processed'
                : 'duplicate',
          id: locked.inbox.id,
          shopId: resolved.shopId,
          installationGeneration: resolved.generation,
        };
      });
    },

    async getById(id: string): Promise<ShopifyWebhookState | null> {
      return database.transaction().execute(async (tx) => {
        const locked = await lockById(tx, id);
        if (!locked) return null;
        const resolved = await resolveLocked(tx, locked);
        return {
          kind:
            resolved.resolution === 'expired'
              ? 'expired'
              : locked.inbox.state === 'processed'
                ? 'processed'
                : 'duplicate',
          id,
          shopId: resolved.shopId,
          installationGeneration: resolved.generation,
          topic: locked.routing.topic,
          shopDomain: locked.routing.shop_domain,
          state: locked.inbox.state,
          resolution: resolved.resolution,
        };
      });
    },

    /** Generic receipts lack independent uninstall-generation authority.
     * Queue transport settlement does not complete this pending obligation. */
    async processUninstall(
      id: string,
    ): Promise<
      | 'deactivated'
      | 'already_inactive'
      | 'stale'
      | 'unqualified'
      | 'unverified'
      | 'already_processed'
      | 'unresolved'
      | 'not_found'
      | 'expired'
      | 'exhausted'
    > {
      return database.transaction().execute(async (tx) => {
        const locked = await lockById(tx, id);
        if (!locked) return 'not_found';
        if (locked.routing.topic !== 'app/uninstalled') throw new TypeError('Inbox is not an uninstall delivery');
        if (!(await payloadUsable(tx, id))) return 'expired';
        // Historical completion is retained as recorded, never replayed or upgraded.
        if (locked.inbox.state === 'processed') return 'already_processed';
        if (locked.routing.queue_handoff_state === 'exhausted') return 'exhausted';
        const resolved = await resolveLocked(tx, locked);
        if (resolved.resolution === 'expired') return 'expired';
        if (resolved.resolution === 'unverified') {
          await tx
            .updateTable('inbox_messages')
            .set({ state: 'failed', last_error_class: 'unverified_shop_identity' })
            .where('id', '=', id)
            .executeTakeFirstOrThrow();
          return 'unverified';
        }
        if (
          (resolved.resolution === 'resolved' || resolved.resolution === 'stale') &&
          resolved.shopId &&
          resolved.generation
        ) {
          const outcome = await createTenantRepository(tx).deactivateCurrent(
            tx,
            resolved.shopId,
            resolved.generation,
            async () => {
              if (!(await payloadUsable(tx, id))) throw new Error('Uninstall authority expired before settlement');
            },
          );
          await tx
            .updateTable('inbox_messages')
            .set({ state: 'processed', last_error_class: null })
            .where('id', '=', id)
            .execute();
          return outcome;
        }
        // No generic receipt may deactivate, revoke credentials, clear effective
        // publication pointers, or become processed/stale from unsigned headers.
        return resolved.resolution === 'unqualified' ? 'unqualified' : 'unresolved';
      });
    },
  };
}
