/**
 * Everything the screens show and change. The sample implements it now; the database reads implement it later.
 * Each field names the table it is read from when that isn't obvious. Times are ISO strings.
 */

export const FEATURES = ['logo-later', 'copy-setup', 'batch-tools'] as const;
export type FeatureId = (typeof FEATURES)[number];
export const AUDIENCES = ['plan', 'test-stores', 'everyone'] as const;
export type Audience = (typeof AUDIENCES)[number];
export type Plan = 'none' | 'free' | 'standard' | 'pro';

/**
 * Only Shopify knows a store's plan now. `app`: store_analytics.plan, stored without a time when a merchant's page read
 * it, and only while usage statistics are on. `quote`: accepted_quotes.recognized_policy_id of the last quote.
 */
export type KnownPlan = { plan: Plan; from: 'app'; at: null } | { plan: Plan; from: 'quote'; at: string };

export type StoreRef = { id: string; domain: string };

/** An exception that ended stays readable, so that nobody wonders why a feature is gone. */
export type FeatureException = { on: boolean; until: string | null; ended: boolean };
export type StoreFeature = {
  feature: FeatureId;
  /** Null when it depends on a plan we don't know. */
  on: boolean | null;
  why: 'exception' | 'test-store' | 'everyone' | 'plan' | 'no-plan';
  exception: FeatureException | null;
};
/** `limit` null: no limit. Without an exception it is the plan's, `undefined` when we don't know that plan. */
export type ProductLimit = { limit: number | null | undefined; exception: { limit: number | null } | null };

export type StoreSummary = StoreRef & {
  test: boolean;
  installedAt: string;
  uninstalledAt: string | null;
  plan: KnownPlan | null;
  liveProducts: number;
  /** purchase_orders.order_created_at */
  lastOrderAt: string | null;
  /** Kinds of problems that need us: three orders without a design count once, as on the screens. */
  problems: number;
};

export type SetupStep = 'product' | 'theme' | 'test' | 'order-card';
export type StoreProduct = {
  title: string;
  state: 'live' | 'draft' | 'publishing' | 'stopped' | 'off' | 'deleted';
  changedAt: string;
};
export type StoreDetail = StoreSummary & {
  /** merchant_preferences.guidance, plus what the database proves: a live product and a recorded order. */
  setup: { step: SetupStep; done: boolean }[];
  features: StoreFeature[];
  productLimit: ProductLimit;
  products: { total: number; newest: StoreProduct[] };
  orders: { last30Days: number; total: number };
  statistics: boolean;
  openProblems: Problem[];
  changes: LoggedChange[];
};

export const STORE_FILTERS = ['installed', 'attention', 'new', 'no-product', 'test', 'uninstalled'] as const;
export type StoreFilter = (typeof STORE_FILTERS)[number];
export type StoreQuery = { search: string; filter: StoreFilter; page: number };
export type StorePage = {
  stores: StoreSummary[];
  total: number;
  pages: number;
  page: number;
  counts: Record<StoreFilter, number>;
};

/** Most urgent first. */
export const PROBLEM_KINDS = [
  /** shop_credentials.state = reauth-required */
  'connection-lost',
  /** purchase_reconciliation_cursors.last_error_class; it needs us after an hour. */
  'shopify-unreachable',
  /** purchase_observations.exception of the last reading, not ORDER_EDITED */
  'order-unmatched',
  'order-changed',
  /** purchase_discovery_skips */
  'order-unread',
  /** unfinished_publications, 10 minutes after the last step */
  'publish-stopped',
  'publish-conflict',
  /** customer_artwork_notifications.state = UNCERTAIN */
  'email-uncertain',
  /** inbox_messages.state = failed, without a next attempt */
  'message-failed',
  /** The monitor's overdue count */
  'deletion-overdue',
  /** customer_privacy_receipts: a store erasure that is held */
  'erasure-held',
  /** artwork_assets.cleanup_review_at */
  'file-cleanup',
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];
export type Problem = {
  id: string;
  kind: ProblemKind;
  store: StoreRef | null;
  /** An order's name, a product's title, a number of files. */
  subject: string | null;
  since: string;
  /** Our own code, for whoever looks into it. */
  code: string;
  /** False while it is still tried again by itself. */
  needsUs: boolean;
  /** When we stop trying again by itself. */
  retriesUntil: string | null;
};

export type FeatureUse = {
  feature: FeatureId;
  audience: Audience;
  /** Installed stores that have it, by the reason they have it. `unknown`: it depends on a plan we don't know. */
  has: { plan: number; testStores: number; everyone: number; exception: number; unknown: number };
  exceptions: { store: StoreRef; exception: FeatureException }[];
};
export type FeatureOverview = {
  features: FeatureUse[];
  productLimits: { store: StoreRef; limit: number | null }[];
  testStores: StoreRef[];
};

export type DeletionRequest = {
  id: string;
  kind: 'store' | 'shopper' | 'copy';
  /** Null once the store is erased: its address is deleted with it. */
  store: StoreRef | null;
  askedAt: string;
  state: 'waiting' | 'running' | 'held' | 'done';
  finishedAt: string | null;
  /** Orders the request matched. */
  orders: number | null;
};
export type DataOverview = {
  requests: DeletionRequest[];
  /** analytics_deletions; it names no store. */
  posthog: { waiting: number; oldestAt: string | null };
  problems: Problem[];
  /** merchant_preferences.usage_statistics = false */
  statisticsOff: StoreRef[];
};

export type SystemOverview = {
  /** The worker plans each store's next reading; the last plan shows when it last worked. */
  workerSeenAt: string | null;
  shopify: { stores: number; unreachable: number; since: string | null };
  waiting: { count: number; oldestAt: string | null };
  overdue: number;
  schema: { version: string; pending: number };
  /** The commit that this dashboard was built from, from its environment. */
  commit: string | null;
};

export type Overview = {
  problems: Problem[];
  newStores: (StoreSummary & { stepsDone: number })[];
  counts: { installed: number; selling: number; ordersLastDay: number; ordersDayBefore: number };
  changes: LoggedChange[];
};

export type Change =
  | { action: 'feature'; storeId: string; feature: FeatureId; to: 'on' | 'off' | 'default'; until: string | null }
  | { action: 'products'; storeId: string; to: number | 'unlimited' | 'default' }
  | { action: 'test-store'; storeId: string; to: 'on' | 'off' }
  | { action: 'statistics'; storeId: string; to: 'off'; erase: boolean }
  | { action: 'audience'; feature: FeatureId; to: Audience }
  | { action: 'retry'; problemId: string }
  | { action: 'handled'; problemId: string };

/** operator_changes */
export type LoggedChange = {
  id: string;
  at: string;
  by: string;
  store: StoreRef | null;
  /** Said in the past, such as `turned on "Artwork after the order"`. */
  change: Change;
  /** What `retry` and `handled` were about. */
  subject: string | null;
  reason: string;
};
export type ChangeContext = {
  store: StoreDetail | null;
  problem: Problem | null;
  feature: FeatureUse | null;
  /** Stores that gain or lose the feature with this audience; `unknown` depend on a plan we don't know. */
  effect: { gain: number; lose: number; unknown: number } | null;
  /** What it is now. Saving names it, so that a change made meanwhile isn't overwritten. */
  version: string;
};

export interface DashboardData {
  now(): Date;
  overview(): Promise<Overview>;
  stores(query: StoreQuery): Promise<StorePage>;
  store(id: string): Promise<StoreDetail | null>;
  findStore(domain: string): Promise<StoreRef | null>;
  features(): Promise<FeatureOverview>;
  /** Everything open, oldest first; also what Data shows. */
  problems(): Promise<Problem[]>;
  data(): Promise<DataOverview>;
  system(): Promise<SystemOverview>;
  /** Null when the store, feature or problem isn't there anymore. */
  changeContext(change: Change): Promise<ChangeContext | null>;
  /** Changes it and logs it together. */
  apply(change: Change, version: string, by: string, reason: string): Promise<LoggedChange | 'changed-meanwhile'>;
  change(id: string): Promise<LoggedChange | null>;
}
