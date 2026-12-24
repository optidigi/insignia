import type { PurchaseListQuery } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';
import { orderDataReadable } from './order-data.js';

/**
 * What Insignia once stored when it added up an order's payments itself. Shopify's status now decides, so these older
 * observations read as having no exception. `INVALID_PROVIDER_TIME` stays: the order's own dates raise it too.
 */
export const RETIRED_PAYMENT_EXCEPTIONS = [
  'PAYMENT_TIME_UNAVAILABLE',
  'PAYMENT_SEQUENCE_AMBIGUOUS',
  'INVALID_PAYMENT_FACT',
  'INVALID_PAYMENT_TIME',
  'PAYMENT_HISTORY_INCOMPLETE',
  'PAYMENT_FACT_UNVERIFIED',
  'INVALID_PROVIDER_MONEY',
];

/** Query projection only. This never changes immutable order/economic records. */
export function createPurchaseListRepository(db: Kysely<Database>) {
  return {
    async rememberNames(shopId: string, values: Record<string, string | null>) {
      for (const [orderId, name] of Object.entries(values)) {
        if (
          !/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(orderId) ||
          (name !== null && (!name.trim() || name.length > 512 || /[\p{Cc}]/u.test(name)))
        )
          throw new Error('INVALID_ORDER_LABEL');
        await sql`INSERT INTO purchase_order_labels(shop_id,purchase_id,order_name) SELECT o.shop_id,o.purchase_id,${name} FROM purchase_orders o WHERE o.shop_id=${shopId} AND o.order_id=${orderId} AND NOT EXISTS(SELECT 1 FROM customer_order_erasure_fences f WHERE f.shop_id=o.shop_id AND f.order_id=o.order_id) AND NOT EXISTS(SELECT 1 FROM shop_privacy_fences f WHERE f.shop_id=o.shop_id AND f.installation_generation>=o.installation_generation) ON CONFLICT(shop_id,purchase_id) DO UPDATE SET order_name=EXCLUDED.order_name,observed_at=clock_timestamp()`.execute(
          db,
        );
      }
    },
    async missingNames(shopId: string, limit = 100): Promise<string[]> {
      const result = await sql<{
        order_id: string;
      }>`SELECT o.order_id FROM purchase_orders o LEFT JOIN purchase_order_labels l ON l.shop_id=o.shop_id AND l.purchase_id=o.purchase_id WHERE o.shop_id=${shopId} AND l.purchase_id IS NULL AND NOT EXISTS(SELECT 1 FROM customer_order_erasure_fences f WHERE f.shop_id=o.shop_id AND f.order_id=o.order_id) AND NOT EXISTS(SELECT 1 FROM shop_privacy_fences f WHERE f.shop_id=o.shop_id AND f.installation_generation>=o.installation_generation) ORDER BY o.created_at,o.purchase_id LIMIT ${limit}`.execute(
        db,
      );
      return result.rows.map((row) => row.order_id);
    },
    async listIds(shopId: string, input: Omit<PurchaseListQuery, 'limit'> & { limit: number }): Promise<string[]> {
      const dateColumn = input.sort ? sql.ref('o.order_created_at') : sql.ref('o.created_at');
      const ascending = input.sort === 'date-asc';
      const cursorColumn = input.sort ? sql.ref('c.order_created_at') : sql.ref('c.created_at');
      const term = input.q?.trim().toLowerCase();
      const artwork =
        input.artwork === 'complete'
          ? sql`AND (${availableArtwork(shopId)})`
          : input.artwork === 'needed'
            ? sql`AND (${availableArtwork(shopId)}) = false AND (${unavailableArtwork(shopId)}) = false AND NOT ${beingMatched(shopId)}`
            : input.artwork === 'unavailable'
              ? sql`AND (${unavailableArtwork(shopId)}) AND NOT ${beingMatched(shopId)}`
              : sql``;
      const result = await sql<{ purchase_id: string }>`SELECT o.purchase_id::text FROM purchase_orders o
        LEFT JOIN purchase_order_labels l ON l.shop_id=o.shop_id AND l.purchase_id=o.purchase_id
        WHERE o.shop_id=${shopId}
        ${input.createdFrom ? sql`AND o.order_created_at>=${new Date(input.createdFrom)}` : sql``}
        ${input.createdBefore ? sql`AND o.order_created_at<${new Date(input.createdBefore)}` : sql``}
        ${term ? sql`AND (strpos(lower(o.order_id), ${term})>0 OR strpos(lower(COALESCE(l.order_name,'')), ${term})>0)` : sql``}
        ${input.before ? sql`AND (${dateColumn},o.purchase_id) ${ascending ? sql`>` : sql`<`} (SELECT ${cursorColumn},c.purchase_id FROM purchase_orders c WHERE c.shop_id=${shopId} AND c.purchase_id=${input.before}::uuid)` : sql``}
        ${artwork}
        ORDER BY ${dateColumn} ${ascending ? sql`ASC` : sql`DESC`},o.purchase_id ${ascending ? sql`ASC` : sql`DESC`} LIMIT ${input.limit}`.execute(
        db,
      );
      return result.rows.map((row) => row.purchase_id);
    },
    async statistics(shopId: string, timeZone: string, observedAt: Date) {
      const result = await sql<{
        day: string;
        orders: string;
        items: string;
        product_ids: string[];
      }>`
        WITH relevant AS (
          SELECT o.purchase_id,(o.order_created_at AT TIME ZONE ${timeZone})::date AS day,
            (SELECT x.cancelled_at FROM purchase_observations x WHERE x.purchase_id=o.purchase_id ORDER BY x.source_updated_at DESC,x.observed_at DESC,x.observation_id DESC LIMIT 1) AS cancelled_at
          FROM purchase_orders o WHERE o.shop_id=${shopId} AND o.order_created_at<=${observedAt}
            AND o.order_created_at >= (((CAST(${observedAt} AS timestamptz) AT TIME ZONE ${timeZone})::date - 59)::timestamp AT TIME ZONE ${timeZone})
        ), counts AS (
          -- Owner decision, 18 November 2026: test orders count; cancelled orders do not.
          SELECT r.day,count(*) FILTER(WHERE r.cancelled_at IS NULL)::text AS orders,
            COALESCE(sum((SELECT COALESCE(sum(l.quantity),0) FROM purchase_lines l WHERE l.purchase_id=r.purchase_id)) FILTER(WHERE r.cancelled_at IS NULL),0)::text AS items
          FROM relevant r GROUP BY r.day
        ), products AS (
          SELECT r.day,array_agg(DISTINCT l.product_id ORDER BY l.product_id) AS product_ids FROM relevant r JOIN purchase_lines l ON l.purchase_id=r.purchase_id WHERE r.cancelled_at IS NULL GROUP BY r.day
        ) SELECT c.day::text,c.orders,c.items,COALESCE(p.product_ids,ARRAY[]::text[]) AS product_ids FROM counts c LEFT JOIN products p USING(day) ORDER BY c.day`.execute(
        db,
      );
      return result.rows;
    },
  };
}

/**
 * Whether the order `o` has no design yet but may still get one, so nothing final can be said of its artwork. The live
 * check of the store's Functions can fail at the first read; discovery reads the order again within 5 minutes, and once
 * more in the window after that. 30 minutes leaves room for a failed pass or two. Every other refusal is final, and an
 * order from before the current installation is never matched later (spec §5.5).
 */
export const beingMatched = (shopId: string) => sql<boolean>`(o.created_at>clock_timestamp()-interval '30 minutes'
  AND EXISTS(SELECT 1 FROM purchase_observations x WHERE x.purchase_id=o.purchase_id AND x.exception='CHECKOUT_ENFORCEMENT_UNVERIFIED')
  AND NOT EXISTS(SELECT 1 FROM purchase_bindings b WHERE b.purchase_id=o.purchase_id)
  AND NOT EXISTS(SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation WHERE s.shop_id=${shopId} AND i.activated_at>o.order_created_at))`;

// The same readable design detail as the purchase read model: retained, unexpired, and readable by the current
// installation. An order without any cannot collect artwork: its detail is gone (erasure or retention expiry, spec
// §10.4) or it was never matched to a design (§5.5). So it is "unavailable" rather than "needed".
const unavailableArtwork = (shopId: string) => sql<boolean>`
  NOT EXISTS(SELECT 1 FROM purchase_design_payloads p WHERE p.purchase_id=o.purchase_id AND p.payload IS NOT NULL AND p.erased_at IS NULL AND p.expires_at>clock_timestamp() AND ${orderDataReadable('p', shopId)})`;

// Units refunds took off, by order and line. It reads nothing of the order being filtered, so PostgreSQL computes it once
// per query: refunds have no index on their order. Counted as on the order page: not while the order's newest observation
// is under review.
const refundedUnits = (shopId: string) => sql`(
  SELECT jsonb_object_agg(t.purchase_id||' '||t.line_id,t.quantity) FROM (
    SELECT r.purchase_id,l.value->>'lineId' AS line_id,sum((l.value->>'quantity')::bigint) AS quantity
    FROM purchase_refund_facts r CROSS JOIN LATERAL jsonb_array_elements(r.lines) l(value)
    WHERE r.shop_id=${shopId} GROUP BY 1,2
  ) t WHERE COALESCE((SELECT x.exception FROM purchase_observations x WHERE x.purchase_id=t.purchase_id ORDER BY x.source_updated_at DESC,x.observed_at DESC,x.observation_id DESC LIMIT 1)=ANY(${RETIRED_PAYMENT_EXCEPTIONS}::text[]),true))`;

// Same currently-usable artwork requirement as the selected list presentation.
// A lock remains audit state, not a promise that expired originals are available.
const availableArtwork = (shopId: string) => sql<boolean>`
  EXISTS(SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id=o.purchase_id)
  AND EXISTS(SELECT 1 FROM purchase_design_payloads p WHERE p.purchase_id=o.purchase_id)
  AND NOT EXISTS(SELECT 1 FROM purchase_design_payloads p WHERE p.purchase_id=o.purchase_id AND (p.payload IS NULL OR p.erased_at IS NOT NULL OR p.expires_at<=clock_timestamp() OR NOT ${orderDataReadable('p', shopId)}))
  AND (WITH designs AS (
    SELECT row_number() OVER(ORDER BY p.set_id,g.ordinality)-1 AS group_index,p.set_id,g.ordinality,g.value#>'{group,design,placements}' AS placements,
      (SELECT COALESCE(sum((v->>'quantity')::bigint),0) FROM jsonb_array_elements(g.value#>'{group,variants}') v) AS quantity
    FROM purchase_design_payloads p CROSS JOIN LATERAL jsonb_array_elements(p.payload#>'{request,groups}') WITH ORDINALITY g(value,ordinality)
    WHERE p.purchase_id=o.purchase_id
  ), spans AS (
    SELECT d.*,sum(d.quantity) OVER(PARTITION BY d.set_id ORDER BY d.ordinality)-d.quantity AS first_unit FROM designs d
  ), economic AS (
    -- Accepted economics lines are priced contiguously per design in request order (ordered-groups.ts).
    SELECT b.set_id,l.ordinality-1 AS line_index,
      sum((l.value->>'quantity')::bigint) OVER(PARTITION BY b.set_id ORDER BY l.ordinality)-(l.value->>'quantity')::bigint AS first_unit
    FROM purchase_bindings b CROSS JOIN LATERAL jsonb_array_elements(b.economics#>'{economics,lines}') WITH ORDINALITY l(value,ordinality)
    WHERE b.purchase_id=o.purchase_id
  ), groups AS (
    -- Only designs with a line left to make need artwork. If the spans do not reconcile, every design counts.
    SELECT s.group_index,s.placements,
      EXISTS(SELECT 1 FROM economic e JOIN purchase_lines pl ON pl.purchase_id=o.purchase_id AND pl.set_id=e.set_id AND pl.line_index=e.line_index
        WHERE pl.quantity>COALESCE((${refundedUnits(shopId)}->>(pl.purchase_id||' '||pl.line_id))::bigint,0)
          -- An edited order has Shopify's own counts, without the refunded units.
          AND COALESCE((SELECT x.current_quantities->>pl.line_id FROM purchase_observations x WHERE x.purchase_id=o.purchase_id ORDER BY x.source_updated_at DESC,x.observed_at DESC,x.observation_id DESC LIMIT 1)::bigint,1)>0
          AND e.set_id=s.set_id AND e.first_unit>=s.first_unit AND e.first_unit<s.first_unit+s.quantity)
      OR (SELECT COALESCE(sum(quantity),0) FROM designs x WHERE x.set_id=s.set_id) IS DISTINCT FROM
        (SELECT COALESCE(sum((l.value->>'quantity')::bigint),0) FROM purchase_bindings b CROSS JOIN LATERAL jsonb_array_elements(b.economics#>'{economics,lines}') l(value) WHERE b.purchase_id=o.purchase_id AND b.set_id=s.set_id) AS ordered
    FROM spans s
  ), erased AS (
    SELECT COALESCE(max(version),0) AS version FROM purchase_artwork_events WHERE purchase_id=o.purchase_id AND kind='ATTACH' AND (erased_at IS NOT NULL OR asset_id IS NULL OR expires_at<=clock_timestamp())
  ) SELECT EXISTS(SELECT 1 FROM groups) AND NOT EXISTS(
    SELECT 1 FROM groups WHERE jsonb_array_length(placements)=0
  ) AND NOT EXISTS(
    SELECT 1 FROM groups g CROSS JOIN LATERAL jsonb_array_elements(g.placements) p(value) CROSS JOIN erased e
    LEFT JOIN LATERAL (SELECT a.asset_id,a.version FROM purchase_artwork_events a WHERE a.purchase_id=o.purchase_id AND a.kind='ATTACH' AND a.group_index=g.group_index AND a.placement_id=p.value->>'placementId' AND a.version>e.version AND a.erased_at IS NULL AND a.expires_at>clock_timestamp() ORDER BY a.version DESC LIMIT 1) latest ON true
    -- Compared as uuid so the lookup uses the key. The design's revision ID is untrusted JSON text: only the
    -- canonical lowercase form, the one a text comparison with asset_id::text matched, is cast.
    WHERE g.ordered AND NOT EXISTS(SELECT 1 FROM artwork_assets asset WHERE asset.shop_id=o.shop_id AND asset.state='USABLE' AND asset.expires_at>clock_timestamp() AND asset.asset_id=COALESCE(latest.asset_id,CASE WHEN e.version=0 AND p.value#>>'{artwork,kind}'='revision' AND p.value#>>'{artwork,revisionId}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (p.value#>>'{artwork,revisionId}')::uuid END))
  ))`;
