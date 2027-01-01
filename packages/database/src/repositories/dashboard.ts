import { STORE_STOPS, type UninstallReason } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import { type Database, type DatabaseExecutor, withTransaction } from '../client/database.js';
import { holdLiveShop } from './live-shop.js';
import { cancelledAt, RETIRED_PAYMENT_EXCEPTIONS } from './purchase-list.js';
import { joinStorePlan } from './store-plans.js';
import { changeLiveStore, type OperatorChange, recordChange } from './store-switches.js';
import { isDevelopmentStore, isMarkedTest, isTestStore } from './test-store.js';

type StoreRef = { id: string; domain: string };
type DashboardPlan = 'none' | 'free' | 'standard' | 'pro';
export type DashboardStore = StoreRef & {
  /** Marked by us or a development store, as everywhere here. */
  test: boolean;
  markedTest: boolean;
  developmentStore: boolean;
  /** Of its first installation, and of this one. */
  firstInstalledAt: string;
  installedAt: string;
  uninstalledAt: string | null;
  plan: { plan: DashboardPlan; at: string; paid: boolean | null } | null;
  /** When a paid plan ends by itself. */
  stopsAt: string | null;
  /** Why it left. Null too when Shopify didn't tell. */
  uninstallReason: UninstallReason | null;
  /** Products with a setup, live or not. */
  setUpProducts: number;
  liveProducts: number;
  /** `perDay`: by UTC day, for the last 180 whole ones and today. A day without orders isn't in it. */
  orders: { total: number; firstAt: string | null; lastAt: string | null; perDay: { [day: string]: number } };
  /** The steps of Getting started that the store ticked, and `test` once an order was read. */
  ticked: string[];
  statistics: boolean;
  /** How PostHog knows the store, if it ever sent something. */
  analyticsId: string | null;
};
/** Its dates outlive the store's data. */
export type DashboardErasedStore = Pick<
  DashboardStore,
  'firstInstalledAt' | 'installedAt' | 'uninstalledAt' | 'uninstallReason' | 'test'
>;
/** One row of `plan_changes`. `storeId`: null once the store is erased. */
export type DashboardPlanChange = {
  at: string;
  storeId: string | null;
  from: DashboardPlan | null;
  fromPaid: boolean | null;
  to: DashboardPlan;
  toPaid: boolean;
  test: boolean;
};
export type DashboardProduct = {
  title: string | null;
  state: 'live' | 'draft' | 'publishing' | 'stopped' | 'off' | 'deleted';
  changedAt: string;
};
export type DashboardProblem = {
  /** Stays the same while it is the same problem, because a mark or a retry names it. A store's connection has only one,
   * so there `since` tells one time from the next: it must not move while the problem lasts. */
  id: string;
  kind:
    | 'connection-lost'
    | 'shopify-unreachable'
    | 'store-frozen'
    | 'store-locked'
    | 'store-blocked'
    | 'store-closed'
    | 'order-unmatched'
    | 'order-changed'
    | 'order-unread'
    | 'publish-stopped'
    | 'publish-conflict'
    | 'email-uncertain'
    | 'message-failed'
    | 'erasure-held'
    | 'file-cleanup';
  store: StoreRef | null;
  subject: string | null;
  since: string;
  code: string;
  needsUs: boolean;
  retriesUntil: string | null;
  /** Who told the store, or passed on the report. Null when nobody did since it began, when that was taken back, or when
   * it needs us again. */
  asked: { at: string; by: string } | null;
  /** The end of Shopify's 30 days, for a privacy request that is stuck. */
  dueAt: string | null;
  test: boolean;
};
type SeenProblem = Pick<DashboardProblem, 'id' | 'kind' | 'store' | 'since' | 'asked' | 'test'>;
/** Whom we tell about a problem: the store, or whoever fixes Insignia, who gets a report. For other kinds, nobody. The
 * dashboard has the words for exactly these. */
const TOLD = {
  'connection-lost': 'store',
  'store-blocked': 'store',
  'order-unmatched': 'store',
  'order-changed': 'store',
  'publish-stopped': 'store',
  'publish-conflict': 'store',
  'email-uncertain': 'store',
  'message-failed': 'report',
  'erasure-held': 'report',
} as const satisfies { [kind in DashboardProblem['kind']]?: 'store' | 'report' };
type ToldKind<Whom> = {
  [kind in keyof typeof TOLD]: (typeof TOLD)[kind] extends Whom ? kind : never;
}[keyof typeof TOLD];
export type AskedProblemKind = ToldKind<'store'>;
export type ReportedProblemKind = ToldKind<'report'>;
const toldTo = (kind: DashboardProblem['kind']) => (kind in TOLD ? TOLD[kind as keyof typeof TOLD] : null);
const PRIVACY_TOPICS = ['customers/data_request', 'customers/redact', 'shop/redact'];
/** Errors that only PostHog has. Their lines in the log are about no store. */
const POSTHOG_ERROR = 'posthog-error';
/** `told`: the last time that its report was passed on, also when that no longer holds. */
type SeenError = { id: string; since: string; title: string; told: { at: string } | null; test: boolean };
export type DashboardRequest = {
  id: string;
  kind: 'store' | 'shopper' | 'copy';
  store: StoreRef | null;
  askedAt: string;
  state: 'waiting' | 'running' | 'held' | 'done';
  finishedAt: string | null;
  orders: number | null;
  test: boolean;
};
export type DashboardChange = {
  id: string;
  at: string;
  by: string;
  store: StoreRef | null;
  stores: number;
  action:
    | 'feature_setting'
    | 'feature_pause'
    | 'store_exception'
    | 'test_store'
    | 'statistics_off'
    | 'failed_work_retry'
    | 'order_problem_handled'
    | 'store_asked';
  about: string | null;
  /** What it was before, and what it became. */
  from: unknown;
  to: unknown;
  /** The order's name, for a problem of an order. */
  order: string | null;
  /** The name that the group has now with which the store was given a feature. Null without one, or once it is deleted. */
  group: string | null;
  reason: string | null;
};

/** Times as the ISO text that JavaScript writes. */
const iso = (time: string) => sql.raw(`to_char(${time} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
/** An erased store keeps its row, without its address. */
const store = sql`CASE WHEN s.shop_domain NOT LIKE '%.erased.invalid'
  THEN jsonb_build_object('id', s.shop_id, 'domain', s.shop_domain) END`;
const firstInstalledAt = iso('(SELECT min(g.activated_at) FROM installation_generations g WHERE g.shop_id=s.shop_id)');
/** Its data is gone, or going. */
const isErased = sql`EXISTS (SELECT 1 FROM shop_privacy_fences f
  WHERE f.shop_id=s.shop_id AND f.installation_generation=s.current_generation)`;
const installed = sql`SELECT s.shop_id, s.current_generation AS generation FROM shops s
  JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
  WHERE i.deactivated_at IS NULL`;
/** The condition of `unrecoveredBlockedReceiptCount` in `uninstall_privacy_status()`, per receipt. */
const erasureHeld = sql`(r.operation='SHOP_ERASURE_BLOCKED' AND (scope.privacy_inbox_id IS NULL
  OR scope.observation_kind='legacy_recovery'
  OR EXISTS (SELECT 1 FROM installation_generations i WHERE i.shop_id=r.shop_id AND i.generation<=scope.generation_ceiling
    AND NOT EXISTS (SELECT 1 FROM shop_privacy_finalization_targets t
      WHERE t.shop_id=i.shop_id AND t.installation_generation=i.generation))))`;

/** What is wrong now, without what was marked as handled. */
async function findProblems(db: DatabaseExecutor): Promise<DashboardProblem[]> {
  const { rows } = await sql<DashboardProblem>`
    WITH installed AS MATERIALIZED (${installed}), found AS (
      SELECT 'connection:'||c.shop_id AS id, 'connection-lost' AS kind, c.shop_id, NULL AS subject,
        c.updated_at AS since, c.state AS code, true AS needs_us, NULL::timestamptz AS until
      FROM shop_credentials c JOIN installed n ON n.shop_id=c.shop_id AND n.generation=c.installation_generation
      WHERE c.state='reauth-required'
      -- A failed reading of new orders keeps its window, so that says when it began.
      UNION ALL SELECT 'shopify:'||p.shop_id,
        CASE WHEN p.stopped THEN lower(replace(p.last_error_class, '_', '-')) ELSE 'shopify-unreachable' END,
        p.shop_id, NULL, p.since, p.last_error_class,
        (NOT p.stopped OR p.last_error_class='STORE_BLOCKED') AND p.since<now()-interval '1 hour', NULL
      FROM (SELECT shop_id, installation_generation, last_error_class, coalesce(window_until, next_attempt_at) AS since,
          last_error_class=ANY(${Object.values(STORE_STOPS)}::text[]) AS stopped
        FROM purchase_reconciliation_cursors) p
      JOIN shop_credentials c ON c.shop_id=p.shop_id AND c.installation_generation=p.installation_generation
      JOIN installed n ON n.shop_id=p.shop_id AND n.generation=p.installation_generation
      WHERE p.last_error_class IS NOT NULL AND c.state IN ('active', 'refresh-in-progress')
      -- Few orders have an exception, so those come first. A later change of the order in Shopify is a new problem.
      UNION ALL SELECT concat_ws(':', 'order', o.purchase_id, x.exception,
          (extract(epoch FROM x.source_updated_at)*1000)::bigint),
        CASE x.exception WHEN 'UNSUPPORTED_ORDER_EDIT' THEN 'order-changed' ELSE 'order-unmatched' END,
        o.shop_id, l.order_name,
        -- Reading the same version of the order again adds an observation, but the problem began at the first.
        (SELECT min(y.observed_at) FROM purchase_observations y WHERE y.purchase_id=x.purchase_id
          AND y.source_updated_at=x.source_updated_at AND y.exception=x.exception),
        x.exception, true, NULL
      FROM purchase_observations x JOIN purchase_orders o ON o.purchase_id=x.purchase_id
      JOIN installed n ON n.shop_id=o.shop_id
      LEFT JOIN purchase_order_labels l ON l.shop_id=o.shop_id AND l.purchase_id=o.purchase_id
      WHERE o.order_created_at>now()-interval '90 days' AND x.cancelled_at IS NULL
        AND x.exception<>ALL(${['ORDER_EDITED', ...RETIRED_PAYMENT_EXCEPTIONS]}::text[])
        AND NOT EXISTS (SELECT 1 FROM purchase_observations y WHERE y.purchase_id=x.purchase_id
          AND (y.source_updated_at, y.observed_at, y.observation_id)>(x.source_updated_at, x.observed_at, x.observation_id))
      UNION ALL (SELECT DISTINCT ON (k.shop_id, k.order_id) 'skip:'||k.shop_id||':'||k.order_id, 'order-unread',
        k.shop_id, 'Shopify ID '||split_part(k.order_id, '/', 5), k.skipped_at, k.failure_kind,
        k.skipped_at<=now()-interval '7 days', k.skipped_at+interval '7 days'
      FROM purchase_discovery_skips k JOIN installed n ON n.shop_id=k.shop_id AND n.generation=k.installation_generation
      WHERE k.resolved_at IS NULL ORDER BY k.shop_id, k.order_id, k.order_updated_at DESC)
      UNION ALL SELECT 'publish:'||u.operation_id,
        CASE g.phase WHEN 'conflict' THEN 'publish-conflict' ELSE 'publish-stopped' END, u.shop_id, d.title,
        u.updated_at, coalesce(o.failure_class, g.phase), true, NULL
      FROM unfinished_publications u
      JOIN m4_publication_progress g USING (shop_id, config_id, operation_id)
      JOIN publication_operations o USING (shop_id, config_id, operation_id)
      LEFT JOIN dashboard_products d USING (shop_id, config_id)
      WHERE g.phase='conflict' OR u.updated_at<now()-interval '10 minutes'
      UNION ALL SELECT 'email:'||e.purchase_id, 'email-uncertain', e.shop_id, l.order_name, e.claimed_at, e.state, true, NULL
      FROM customer_artwork_notifications e
      JOIN installed n ON n.shop_id=e.shop_id AND n.generation=e.installation_generation
      LEFT JOIN purchase_order_labels l ON l.shop_id=e.shop_id AND l.purchase_id=e.purchase_id
      WHERE e.state='UNCERTAIN' AND e.claimed_at>now()-interval '90 days'
      -- A failed message about an order needs nobody: the regular reading of orders finds the order.
      UNION ALL SELECT 'message:'||m.id, 'message-failed', m.shop_id, NULL, m.received_at,
        concat_ws(' ', d.topic, m.last_error_class), true, NULL
      FROM inbox_messages m JOIN shopify_webhook_deliveries d ON d.inbox_id=m.id
      WHERE m.state='failed' AND m.next_attempt_at IS NULL AND m.received_at>now()-interval '90 days'
        AND d.topic NOT LIKE 'orders/%' AND d.topic<>'refunds/create'
      UNION ALL SELECT 'erasure:'||r.inbox_id, 'erasure-held', r.shop_id, NULL, r.staged_at, r.operation, true, NULL
      FROM customer_privacy_receipts r LEFT JOIN uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id
      WHERE ${erasureHeld}
      UNION ALL SELECT 'files:'||a.shop_id, 'file-cleanup', a.shop_id,
        count(*)||CASE count(*) WHEN 1 THEN ' file' ELSE ' files' END,
        min(least(a.cleanup_review_at, a.quarantine_cleanup_review_at)),
        coalesce(max(a.cleanup_failure), max(a.quarantine_cleanup_failure), 'UNKNOWN'), true, NULL
      FROM artwork_assets a
      WHERE a.cleanup_review_at IS NOT NULL OR a.quarantine_cleanup_review_at IS NOT NULL GROUP BY a.shop_id
    )
    SELECT f.id, f.kind, ${store} AS store, f.subject, ${iso('f.since')} AS since, f.code, f.needs_us AS "needsUs",
      CASE WHEN NOT f.needs_us THEN ${iso('f.until')} END AS "retriesUntil", ${isTestStore} AS test,
      ${iso('d.due')} AS "dueAt",
      CASE WHEN a.new_value-'test'=jsonb_build_object('to', 'sent', 'kind', f.kind, 'since', ${iso('f.since')})
          -- A report about a deadline holds until 7 days before it, and one from then on for 7 days.
          AND (d.due IS NULL OR now()<greatest(d.due-interval '7 days',
            CASE WHEN a.changed_at>=d.due-interval '7 days' THEN a.changed_at+interval '7 days' END))
        THEN jsonb_build_object('at', ${iso('a.changed_at')}, 'by', a.operator) END AS asked
    FROM found f LEFT JOIN shops s ON s.shop_id=f.shop_id
    CROSS JOIN LATERAL (SELECT CASE WHEN f.kind='erasure-held'
      OR (f.kind='message-failed' AND split_part(f.code, ' ', 1)=ANY(${PRIVACY_TOPICS}::text[]))
      THEN f.since+interval '30 days' END AS due) d
    LEFT JOIN LATERAL (SELECT c.new_value, c.changed_at, c.operator FROM operator_changes c
      WHERE (c.shop_id=f.shop_id OR c.shop_id IS NULL) AND c.action='store_asked' AND c.subject=f.id
      ORDER BY c.change_id DESC LIMIT 1) a ON true
    WHERE NOT EXISTS (SELECT 1 FROM operator_changes c
      WHERE c.shop_id=f.shop_id AND c.action='order_problem_handled' AND c.subject=f.id)`.execute(db);
  return rows;
}

const lockReport = (tx: DatabaseExecutor, id: string) =>
  sql`SELECT pg_advisory_xact_lock(hashtextextended(${`report:${id}`}, 0))`.execute(tx);

/** What the owners' dashboard shows and does, as its own role (scripts/database/dashboard-role.sql). */
export function createDashboardRepository(db: Kysely<Database>) {
  const rows = async <Row>(query: ReturnType<typeof sql<Row>>) => (await query.execute(db)).rows;
  /** Only while the problem is as the operator saw it. An erased store has nothing left to change. */
  const changeProblem = async (
    problem: SeenProblem,
    write: (tx: DatabaseExecutor, shopId: string) => Promise<OperatorChange>,
  ): Promise<OperatorChange> => {
    const { store } = problem;
    if (!store) return 'gone';
    return changeLiveStore(db, store.id, async (tx) =>
      (await isStill(tx, problem)) ? write(tx, store.id) : 'changed-meanwhile',
    );
  };
  const isStill = async (tx: DatabaseExecutor, { id, kind, since, asked }: SeenProblem) =>
    (await findProblems(tx)).some(
      (now) => now.id === id && now.kind === kind && now.since === since && now.asked?.at === asked?.at,
    );
  const latestReports = async (db: DatabaseExecutor, { test }: { test: boolean }) =>
    (
      await sql<{ id: string; at: string; by: string }>`
        SELECT id, at, by FROM (
          SELECT DISTINCT ON (subject) subject AS id, ${iso('changed_at')} AS at, operator AS by, new_value->>'to' AS to
          FROM operator_changes WHERE action='store_asked' AND new_value->>'kind'=${POSTHOG_ERROR}
            AND new_value->'test'=to_jsonb(${test}::boolean)
          ORDER BY subject, change_id DESC
        ) latest WHERE latest.to='sent'`.execute(db)
    ).rows;
  return {
    /** Every store whose data isn't erased. Cancelled orders don't count, and test orders only for a test store. Both do tick `test`. */
    stores: () =>
      rows(sql<DashboardStore>`
        -- Few orders were ever cancelled. Only for those the newest reading is looked up, which is slow for all.
        WITH ever_cancelled AS MATERIALIZED (
          SELECT DISTINCT purchase_id FROM purchase_observations WHERE cancelled_at IS NOT NULL
        ), ours AS MATERIALIZED (
          SELECT s.shop_id FROM shops s WHERE ${isTestStore}
        ), seen AS MATERIALIZED (
          SELECT o.shop_id, o.order_created_at AS at, (o.is_test IS NOT TRUE OR o.shop_id IN (SELECT shop_id FROM ours))
            AND (o.purchase_id NOT IN (SELECT purchase_id FROM ever_cancelled) OR ${cancelledAt} IS NULL) AS sold
          FROM purchase_orders o
        ), orders AS (
          SELECT shop_id, count(*) FILTER (WHERE sold) AS total,
            min(at) FILTER (WHERE sold) AS first_at, max(at) FILTER (WHERE sold) AS last_at
          FROM seen GROUP BY shop_id
        ), days AS (
          SELECT shop_id, jsonb_object_agg(day, orders) AS orders FROM (
            SELECT shop_id, (at AT TIME ZONE 'UTC')::date AS day, count(*) AS orders
            FROM seen WHERE sold AND at>=(date_trunc('day', now() AT TIME ZONE 'UTC')-interval '180 days') AT TIME ZONE 'UTC'
            GROUP BY 1, 2
          ) one GROUP BY shop_id
        ), products AS (SELECT shop_id, count(*) AS set_up, count(*) FILTER (WHERE state='live') AS live
          FROM dashboard_products GROUP BY shop_id)
        SELECT s.shop_id AS id, s.shop_domain AS domain, ${isTestStore} AS test, ${isMarkedTest} AS "markedTest",
          ${isDevelopmentStore} AS "developmentStore", ${firstInstalledAt} AS "firstInstalledAt",
          ${iso('i.activated_at')} AS "installedAt",
          ${iso('i.deactivated_at')} AS "uninstalledAt",
          CASE WHEN p.shop_id IS NOT NULL THEN jsonb_build_object('plan', p.plan, 'at', ${iso('p.seen_at')}, 'paid', p.paid) END AS plan,
          ${iso('p.stops_at')} AS "stopsAt", i.uninstall_reason AS "uninstallReason",
          coalesce(r.set_up, 0)::int AS "setUpProducts", coalesce(r.live, 0)::int AS "liveProducts",
          jsonb_build_object('total', coalesce(o.total, 0), 'firstAt', ${iso('o.first_at')},
            'lastAt', ${iso('o.last_at')}, 'perDay', coalesce(days.orders, '{}')) AS orders,
          coalesce(m.guidance->'completedSteps', '[]') || CASE WHEN o.shop_id IS NULL THEN '[]' ELSE '["test"]' END::jsonb
            AS ticked,
          coalesce(m.usage_statistics, true) AS statistics, a.analytics_id::text AS "analyticsId"
        FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
          ${joinStorePlan} LEFT JOIN merchant_preferences m ON m.shop_id=s.shop_id
          LEFT JOIN orders o ON o.shop_id=s.shop_id LEFT JOIN days ON days.shop_id=s.shop_id
          LEFT JOIN products r ON r.shop_id=s.shop_id LEFT JOIN store_analytics a ON a.shop_id=s.shop_id
        WHERE NOT ${isErased}`),
    erased: () =>
      rows(sql<DashboardErasedStore>`
        SELECT ${firstInstalledAt} AS "firstInstalledAt", ${iso('i.activated_at')} AS "installedAt",
          ${iso('i.deactivated_at')} AS "uninstalledAt", i.uninstall_reason AS "uninstallReason", ${isTestStore} AS test
        FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        WHERE ${isErased}`),
    /** Every one, oldest first. */
    planChanges: () =>
      rows(sql<DashboardPlanChange>`
        SELECT ${iso('c.changed_at')} AS at, c.shop_id AS "storeId", c.from_plan AS "from", c.from_paid AS "fromPaid",
          c.to_plan AS "to", c.to_paid AS "toPaid", coalesce(c.test_store, ${isTestStore}) AS test
        FROM plan_changes c LEFT JOIN shops s ON s.shop_id=c.shop_id ORDER BY c.changed_at`),
    async products(shopId: string, atMost: number): Promise<{ total: number; newest: DashboardProduct[] }> {
      const found = await rows(sql<DashboardProduct & { total: number }>`
        SELECT title, state, ${iso('changed_at')} AS "changedAt", (count(*) OVER ())::int AS total
        FROM dashboard_products WHERE shop_id=${shopId} ORDER BY changed_at DESC, config_id LIMIT ${atMost}`);
      return { total: found[0]?.total ?? 0, newest: found.map(({ total: _, ...product }) => product) };
    },
    problems: () => findProblems(db),
    /** What Shopify asked in the last 90 days. */
    requests: () =>
      rows(sql<DashboardRequest>`
        SELECT r.inbox_id AS id, CASE r.operation WHEN 'DATA_REQUEST_PENDING_EXPORT' THEN 'copy'
            WHEN 'ERASURE_STAGED' THEN 'shopper' ELSE 'store' END AS kind,
          ${store} AS store, ${iso('r.staged_at')} AS "askedAt",
          CASE WHEN ${erasureHeld} THEN 'held' WHEN work.busy THEN 'running' ELSE 'done' END AS state,
          CASE WHEN NOT ${erasureHeld} AND NOT work.busy THEN ${iso('coalesce(work.ended, r.staged_at)')} END AS "finishedAt",
          CASE WHEN r.operation IN ('DATA_REQUEST_PENDING_EXPORT', 'ERASURE_STAGED') THEN r.matched_purchase_count END AS orders,
          ${isTestStore} AS test
        FROM customer_privacy_receipts r JOIN shops s ON s.shop_id=r.shop_id
        LEFT JOIN uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id
        CROSS JOIN LATERAL (
          SELECT coalesce(bool_or(one.ended IS NULL), false) AS busy, max(one.ended) AS ended FROM (
            SELECT z.drained_at AS ended FROM shop_privacy_fences f
            LEFT JOIN shop_privacy_finalization z USING (shop_id, installation_generation)
            WHERE f.shop_id=r.shop_id AND f.source_inbox_id=r.inbox_id
            UNION ALL SELECT CASE a.state WHEN 'DELETED' THEN a.updated_at END
            FROM customer_asset_erasure_fences f JOIN artwork_assets a USING (shop_id, asset_id)
            WHERE f.shop_id=r.shop_id AND f.source_inbox_id=r.inbox_id AND r.operation='ERASURE_STAGED'
          ) one
        ) work
        WHERE r.staged_at>now()-interval '90 days'
        UNION ALL SELECT m.id, CASE d.topic WHEN 'customers/data_request' THEN 'copy' WHEN 'customers/redact' THEN 'shopper'
            ELSE 'store' END, ${store}, ${iso('m.received_at')},
          CASE WHEN m.state='failed' AND m.next_attempt_at IS NULL THEN 'held' ELSE 'waiting' END, NULL, NULL, ${isTestStore}
        FROM inbox_messages m JOIN shopify_webhook_deliveries d ON d.inbox_id=m.id LEFT JOIN shops s ON s.shop_id=m.shop_id
        WHERE d.topic=ANY(${PRIVACY_TOPICS}::text[]) AND m.state<>'processed'
          AND m.received_at>now()-interval '90 days'
          AND NOT EXISTS (SELECT 1 FROM customer_privacy_receipts r WHERE r.inbox_id=m.id)
        ORDER BY 4 DESC`),
    async background(): Promise<{
      installed: number;
      /** Each reading of a store's orders plans the next one five minutes later. Null when it has no store to read. */
      workerSeenAt: string | null;
      waiting: { count: number; oldestAt: string | null };
      posthog: { waiting: number; oldestAt: string | null };
      schema: string[];
    }> {
      const [found] = await rows(sql<Awaited<ReturnType<typeof this.background>>>`
        WITH installed AS MATERIALIZED (${installed})
        SELECT (SELECT count(*)::int FROM installed) AS installed,
          (SELECT ${iso("max(least(p.next_attempt_at-interval '5 minutes', now()))")}
            FROM purchase_reconciliation_cursors p
            JOIN installed n ON n.shop_id=p.shop_id AND n.generation=p.installation_generation
            JOIN shop_credentials c ON c.shop_id=p.shop_id AND c.installation_generation=p.installation_generation
            WHERE c.state IN ('active', 'refresh-in-progress')) AS "workerSeenAt",
          (SELECT jsonb_build_object('count', count(*), 'oldestAt', ${iso('min(m.received_at)')}) FROM inbox_messages m
            WHERE m.source='shopify' AND (m.state IN ('pending', 'leased') OR (m.state='failed' AND m.next_attempt_at IS NOT NULL))
              AND NOT EXISTS (SELECT 1 FROM customer_privacy_receipts r WHERE r.inbox_id=m.id)) AS waiting,
          (SELECT jsonb_build_object('waiting', count(*), 'oldestAt', ${iso('min(requested_at)')})
            FROM analytics_deletions) AS posthog,
          (SELECT jsonb_agg(version ORDER BY version) FROM schema_migrations) AS schema`);
      if (!found) throw new Error('Dashboard facts unavailable');
      return found;
    },
    /** Newest first. `test`: only about test stores, or only the others with what is about no store. `problems`: only what
     * was done about them. `together`: one line for all stores that were changed at once. */
    changes: ({
      shopId,
      ids,
      test,
      problems = false,
      together = false,
      atMost,
    }: {
      shopId?: string;
      ids?: readonly string[];
      test?: boolean;
      problems?: boolean;
      together?: boolean;
      atMost: number;
    }) =>
      rows(sql<DashboardChange>`
        SELECT c.change_id::text AS id, ${iso('c.changed_at')} AS at, c.operator AS by, ${store} AS store, c.action,
          c.subject AS about, c.old_value AS from, c.new_value AS to, l.order_name AS order, g.name AS group, c.reason,
          CASE WHEN ${together}::boolean AND c.action='store_exception' THEN (SELECT count(*)::int FROM operator_changes o
            WHERE o.changed_at=c.changed_at AND o.action=c.action AND o.subject=c.subject) ELSE 1 END AS stores
        FROM operator_changes c LEFT JOIN shops s ON s.shop_id=c.shop_id
        LEFT JOIN store_groups g ON g.group_id=c.group_id
        LEFT JOIN purchase_order_labels l ON l.shop_id=c.shop_id
          AND l.purchase_id=CASE WHEN c.subject ~ '^(order|email):' AND c.action IN ('order_problem_handled', 'store_asked')
            THEN split_part(c.subject, ':', 2)::uuid END
        WHERE (${shopId ?? null}::text IS NULL OR c.shop_id=${shopId ?? null})
          AND (${ids ?? null}::bigint[] IS NULL OR c.change_id=ANY(${ids ?? null}::bigint[]))
          AND (${test ?? null}::boolean IS NULL OR CASE WHEN c.shop_id IS NULL
            THEN coalesce((c.new_value->>'test')::boolean, false) ELSE ${isTestStore} END=${test ?? null}::boolean)
          AND (NOT ${problems}::boolean OR c.action IN ('failed_work_retry', 'order_problem_handled', 'store_asked'))
          AND NOT (${together}::boolean AND c.action='store_exception' AND EXISTS (SELECT 1 FROM operator_changes o
            WHERE o.changed_at=c.changed_at AND o.action=c.action AND o.subject=c.subject AND o.change_id>c.change_id))
        ORDER BY c.change_id DESC LIMIT ${atMost}`),

    async turnStatisticsOff(
      by: { operator: string; reason: string },
      shopId: string,
      { from, erase }: { from: boolean; erase: boolean },
    ): Promise<OperatorChange> {
      return changeLiveStore(db, shopId, async (tx) => {
        const { rows: now } = await sql<{ statistics: boolean }>`
          SELECT usage_statistics AS statistics FROM merchant_preferences WHERE shop_id=${shopId}`.execute(tx);
        if ((now[0]?.statistics ?? true) !== from) return 'changed-meanwhile';
        const { rows: done } = await sql<{ changed: boolean }>`
          SELECT turn_statistics_off(${shopId}, ${erase}) AS changed`.execute(tx);
        if (!done[0]?.changed) return 'unchanged';
        return recordChange(tx, by, { shopId, action: 'statistics_off', to: { erase } });
      });
    },
    /** Starts the tries again of an order that couldn't be read, or of files that couldn't be deleted. */
    async retry(by: { operator: string; reason: string | null }, problem: SeenProblem): Promise<OperatorChange> {
      return changeProblem(problem, async (tx, shopId) => {
        const { numAffectedRows = 0n } =
          problem.kind === 'order-unread'
            ? // It is read again at once, and for another week.
              await sql`UPDATE purchase_discovery_skips k SET skipped_at=now()-interval '1 hour',
                  last_attempt_at=now()-interval '1 hour'
                FROM shops s WHERE s.shop_id=k.shop_id AND s.current_generation=k.installation_generation
                  AND k.shop_id=${shopId} AND 'skip:'||k.shop_id||':'||k.order_id=${problem.id}
                  AND k.resolved_at IS NULL`.execute(tx)
            : problem.kind === 'file-cleanup'
              ? await sql`UPDATE artwork_assets SET cleanup_attempts=0, cleanup_failure=NULL, cleanup_review_at=NULL,
                    quarantine_cleanup_attempts=0, quarantine_cleanup_failure=NULL, quarantine_cleanup_review_at=NULL
                  WHERE shop_id=${shopId}
                    AND (cleanup_review_at IS NOT NULL OR quarantine_cleanup_review_at IS NOT NULL)`.execute(tx)
              : {};
        if (!numAffectedRows) return 'unchanged';
        return recordChange(tx, by, { shopId, action: 'failed_work_retry', subject: problem.id });
      });
    },
    async markHandled(by: { operator: string; reason: string | null }, problem: SeenProblem): Promise<OperatorChange> {
      if (!['order-unmatched', 'order-changed', 'email-uncertain'].includes(problem.kind)) return 'unchanged';
      return changeProblem(problem, async (tx, shopId) => {
        return recordChange(tx, by, { shopId, action: 'order_problem_handled', subject: problem.id });
      });
    },
    /** `sent`: someone wrote to the store, or passed on the report. It counts for this occurrence only, until `again`
     * takes it back. */
    async markAsked(
      by: { operator: string; reason: string | null },
      problem: SeenProblem,
      to: 'sent' | 'again',
    ): Promise<OperatorChange> {
      const { id, kind, since, asked, store, test } = problem;
      const whom = toldTo(kind);
      if (!whom || (to === 'sent') === (asked !== null)) return 'unchanged';
      const write = async (tx: DatabaseExecutor, shopId: string | null) => {
        const entry = { action: 'store_asked', subject: id };
        return shopId === null
          ? recordChange(tx, by, { ...entry, to: { to, kind, since, test } })
          : recordChange(tx, by, { ...entry, shopId, to: { to, kind, since } });
      };
      if (whom === 'store') return changeProblem(problem, write);
      // Our own work can be stuck without a store, or after its erasure. Then the log says only in which view it was.
      return withTransaction(db, async (tx) => {
        await lockReport(tx, id);
        const live = store !== null && (await holdLiveShop(tx, store.id));
        return (await isStill(tx, problem)) ? write(tx, live ? store.id : null) : 'changed-meanwhile';
      });
    },
    /** The errors of PostHog whose report was passed on in this view, by PostHog's ID. */
    passedOn: (view: { test: boolean }) => latestReports(db, view),
    /** The caller checked that PostHog has this error. */
    async passOnError(
      by: { operator: string; reason: string | null },
      { id, since, title, told, test }: SeenError,
      to: 'sent' | 'again',
    ): Promise<OperatorChange> {
      return withTransaction(db, async (tx) => {
        await lockReport(tx, id);
        const latest = (await latestReports(tx, { test })).find((one) => one.id === id);
        if (latest?.at !== told?.at) return 'changed-meanwhile';
        if (to === 'again' && !latest) return 'unchanged';
        return recordChange(tx, by, {
          action: 'store_asked',
          subject: id,
          to: { to, kind: POSTHOG_ERROR, since, title, test },
        });
      });
    },
  };
}
