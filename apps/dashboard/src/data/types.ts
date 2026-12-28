/** Everything the screens show and change (`dashboard.ts`), from the database or from the sample. Times are ISO strings. */

/** `SWITCHABLE_FEATURES` and `FEATURE_AUDIENCES` of @insignia/contracts; `live/source.ts` fails to compile otherwise. */
export const FEATURES = ['m5.logo-later', 'm5.copy-setup', 'm5.production-tools'] as const;
export type FeatureId = (typeof FEATURES)[number];
export const AUDIENCES = ['plan', 'test_stores', 'everyone'] as const;
export type Audience = (typeof AUDIENCES)[number];
export type Plan = 'none' | 'free' | 'standard' | 'pro';

/** Only Shopify knows a store's plan now. This is the last one it told us. */
export type KnownPlan = { plan: Plan; at: string };

export type StoreRef = { id: string; domain: string };

/** An exception that ended stays readable, so that nobody wonders why a feature is gone. */
export type FeatureException = { on: boolean; until: string | null; ended: boolean };
export type StoreFeature = {
  feature: FeatureId;
  /** Null when it depends on a plan we don't know. */
  on: boolean | null;
  why: 'exception' | 'test_stores' | 'everyone' | 'plan' | 'no-plan';
  exception: FeatureException | null;
};
/** `limit` null: no limit. Without an exception it is the plan's, `undefined` when we don't know that plan. */
export type ProductLimit = { limit: number | null | undefined; exception: LimitException | null };
export type LimitException = { limit: number | null; until: string | null; ended: boolean };

export type StoreSummary = StoreRef & {
  test: boolean;
  installedAt: string;
  uninstalledAt: string | null;
  plan: KnownPlan | null;
  liveProducts: number;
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
  /** What the store ticked, plus what the database proves: a live product and a recorded order. */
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
  'connection-lost',
  'shopify-unreachable',
  'order-unmatched',
  'order-changed',
  'order-unread',
  'publish-stopped',
  'publish-conflict',
  'email-uncertain',
  'message-failed',
  'erasure-held',
  'file-cleanup',
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];
export type Problem = {
  id: string;
  kind: ProblemKind;
  store: StoreRef | null;
  /** At one of our own stores, which Overview leaves out. */
  test: boolean;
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
  has: { plan: number; test_stores: number; everyone: number; exception: number; unknown: number };
  exceptions: { store: StoreRef; exception: FeatureException }[];
};
export type FeatureOverview = {
  features: FeatureUse[];
  productLimits: { store: StoreRef; exception: LimitException }[];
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
  /** Erased stores that PostHog still has to delete; they have no name anymore. */
  posthog: { waiting: number; oldestAt: string | null };
  problems: Problem[];
  statisticsOff: StoreRef[];
};

export type SystemOverview = {
  workerSeenAt: string | null;
  shopify: { stores: number; unreachable: number; since: string | null };
  waiting: { count: number; oldestAt: string | null };
  /** What the monitor on the server counted, null where there is none. A part is null when it couldn't be read. */
  monitor: { backupAt: string | null; overdue: number | null } | null;
  schema: { version: string; pending: number };
  /** The commit that this dashboard was built from. */
  commit: string | null;
};
export type CrashGroup = {
  id: string;
  /** Our own fixed codes: what went wrong, and where. */
  title: string;
  detail: string;
  times: number;
  /** PostHog counts what has no store as one more. */
  stores: number;
  lastSeenAt: string;
  url: string;
};
/** `off`: no key for it. `failed`: no answer. */
export type Crashes = { state: 'off' | 'failed' } | { state: 'read'; groups: CrashGroup[] };

export type Overview = {
  problems: Problem[];
  newStores: (StoreSummary & { stepsDone: number })[];
  counts: { installed: number; selling: number; ordersLastDay: number; ordersDayBefore: number };
  changes: LoggedChange[];
};

export type Change =
  | { action: 'feature'; storeId: string; feature: FeatureId; to: 'on' | 'off' | 'default'; until: string | null }
  | { action: 'products'; storeId: string; to: number | 'unlimited' | 'default'; until: string | null }
  | { action: 'test-store'; storeId: string; to: 'on' | 'off' }
  | { action: 'statistics'; storeId: string; to: 'off'; erase: boolean }
  | { action: 'audience'; feature: FeatureId; to: Audience }
  | { action: 'retry'; problemId: string }
  | { action: 'handled'; problemId: string };

export type LoggedChange = {
  id: string;
  at: string;
  by: string;
  store: StoreRef | null;
  change: Change;
  /** What `retry` and `handled` were about. */
  subject: string | null;
  /** Only a retry and a problem marked as handled may lack it. */
  reason: string | null;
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
  crashes(): Promise<Crashes>;
  system(): Promise<SystemOverview>;
  /** Null when the store, feature or problem isn't there anymore. */
  changeContext(change: Change): Promise<ChangeContext | null>;
  /** Changes it and logs it together. `saved` is the ID in the log, null when it was so already. */
  apply(
    change: Change,
    version: string,
    by: string,
    reason: string | null,
  ): Promise<{ saved: string | null } | 'changed-meanwhile'>;
  change(id: string): Promise<LoggedChange | null>;
}
