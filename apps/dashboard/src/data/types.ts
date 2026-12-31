import type { FeatureReason } from '@insignia/application';
import { type FeatureAudience, SWITCHABLE_FEATURES, type SwitchableFeature } from '@insignia/contracts';
import type { View } from '../lib/view.ts';
import type { Analytics, Period } from './analytics.ts';

/** Everything the screens show and change (`dashboard.ts`), from the database or from the sample. Times are ISO strings. */

export const FEATURES = SWITCHABLE_FEATURES;
export type FeatureId = SwitchableFeature;
export type Audience = FeatureAudience;
export type Plan = 'none' | 'free' | 'standard' | 'pro';

/**
 * Only Shopify knows a store's plan now. This is the last one it told us.
 * `paid`: whether it costs the store money, also during a trial. Null before we looked.
 */
export type KnownPlan = { plan: Plan; at: string; paid: boolean | null };

export type StoreRef = { id: string; domain: string };
/** For a page that shows stores of both views. */
export type ViewedStoreRef = StoreRef & { test: boolean };

/** An exception that ended stays readable, so that nobody wonders why a feature is gone. */
export type FeatureException = { on: boolean; until: string | null; ended: boolean };
export type StoreFeature = {
  feature: FeatureId;
  /** Null when it depends on a plan we don't know. */
  on: boolean | null;
  why: FeatureReason;
  exception: FeatureException | null;
};
/** `limit` null: no limit. Without an exception it is the plan's, `undefined` when we don't know that plan. */
export type ProductLimit = { limit: number | null | undefined; exception: LimitException | null };
export type LimitException = { limit: number | null; until: string | null; ended: boolean };

export type StoreSummary = ViewedStoreRef & {
  installedAt: string;
  uninstalledAt: string | null;
  plan: KnownPlan | null;
  liveProducts: number;
  ordersLast30Days: number;
  lastOrderAt: string | null;
  /** Kinds of problems that need us: three orders without a design count once, as on the screens. */
  problems: number;
  /** Kinds of problems that the store was told about, and not solved yet. */
  waiting: number;
};

/** What a suggestion under the search field shows. */
export type FoundStore = StoreRef &
  Pick<StoreSummary, 'uninstalledAt' | 'liveProducts' | 'lastOrderAt' | 'problems' | 'waiting'>;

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
  /** Why it is a test store. Only our own mark can be changed, and only it gives early access to features. */
  markedTest: boolean;
  developmentStore: boolean;
  /** `days`: the last 30 times 24 hours, oldest first. */
  orders: { last30Days: number; total: number; days: number[] };
  statistics: boolean;
  /** Its events in PostHog. */
  eventsUrl: string | null;
  openProblems: Problem[];
  changes: LoggedChange[];
};

/** `all`: also the ones that left. */
export const STORE_FILTERS = ['all', 'attention', 'new', 'no-product', 'paying', 'uninstalled'] as const;
export type StoreFilter = (typeof STORE_FILTERS)[number];
export const STORE_SORTS = ['status', 'name', 'plan', 'products', 'orders', 'last-order', 'installed'] as const;
export type StoreSort = (typeof STORE_SORTS)[number];
export type StoreQuery = { search: string; filter: StoreFilter; sort: StoreSort };
export type StoreList = {
  stores: StoreSummary[];
  /** How many stores of the other view the search finds. */
  elsewhere: number;
};

/** Most urgent first. */
export const PROBLEM_KINDS = [
  'connection-lost',
  'shopify-unreachable',
  'store-frozen',
  'store-locked',
  'store-blocked',
  'store-closed',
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
  /** At a test store. */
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
  /** Who told the store about this occurrence, or passed on the report (`toldTo`). Null when nobody did, when it was
   * taken back, or when it needs us again. */
  asked: { at: string; by: string } | null;
  /** The end of Shopify's 30 days, for a privacy request that is stuck. */
  dueAt: string | null;
};

/** One store's use of a feature: on how many UTC days, and the last of them. */
export type CountedUse = { analyticsId: string; days: number; lastDay: string };
/** `off`: no key for it. `failed`: no answer. */
export type FoundUse =
  { state: 'off' | 'failed' } | { state: 'read'; features: { [feature in FeatureId]?: readonly CountedUse[] } };
export type FeatureUse = {
  feature: FeatureId;
  audience: Audience;
  /** Merchants that have it. */
  has: number;
  /** Installed merchants, by the reason they have it or not. */
  by: Record<FeatureReason, number>;
  /** Merchants that used it, also ones that don't have it now. Null: that can't be known. */
  used: { state: 'off' | 'failed' } | { state: 'read'; stores: number | null; onMoreDays: number | null };
  testStores: number;
  exceptions: { store: ViewedStoreRef; exception: FeatureException }[];
};
/** `lastUsed` null: no use was counted. */
export type FeatureStore = ViewedStoreRef &
  Pick<StoreDetail, 'plan' | 'statistics' | 'uninstalledAt'> & {
    why: FeatureReason;
    lastUsed: string | null;
  };
/** `usedSince`: the first UTC day that use is counted, when that is less than 30 days ago. */
type Counted = { merchants: number; plansUnknown: number; statisticsOff: number; usedSince: string | null };
export type FeatureDetail = FeatureUse &
  Counted & {
    /** Merchants that have it now, and merchants that used it but surely don't have it now. */
    now: FeatureStore[];
    before: FeatureStore[];
    changes: LoggedChange[];
  };
/** What another choice of who gets a feature does to the installed stores of both views. */
export type FeaturePreview = {
  now: Audience;
  gain: ViewedStoreRef[];
  lose: ViewedStoreRef[];
  /** We don't know their plan. It changes for them unless their plan has the feature. */
  mayGain: ViewedStoreRef[];
  mayLose: ViewedStoreRef[];
  /** Other stores whose plan we don't know. */
  unknown: number;
  /** How many the new share chooses now, and how many more if their plan, which we don't know, doesn't have it. */
  chosen: number;
  mayBeChosen: number;
};
export type FeatureOverview = Counted & { features: FeatureUse[] };

export type DeletionRequest = {
  id: string;
  kind: 'store' | 'shopper' | 'copy';
  /** Null once the store is erased: its address is deleted with it. */
  store: StoreRef | null;
  test: boolean;
  askedAt: string;
  state: 'waiting' | 'running' | 'held' | 'done';
  finishedAt: string | null;
  /** Orders the request matched. */
  orders: number | null;
  /** Who passed on the report of a held one. */
  asked: Problem['asked'];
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
  /** At least: PostHog doesn't get every one. */
  times: number;
  /** PostHog counts what has no store as one more. */
  stores: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /** How often in each of the last 30 days, oldest first. */
  days: number[];
  url: string;
  /** Installed stores of this view where it happened, the latest first, at most ten. Empty when that can't be read. */
  storeRefs: StoreRef[];
  /** Who passed on the report. Null when nobody did, when it was taken back, or when it's still seen a week later. */
  asked: Problem['asked'];
};
/** `off`: no key for it. `failed`: no answer. */
export type Crashes = { state: 'off' | 'failed' } | { state: 'read'; groups: CrashGroup[] };

type Compared = { now: number; before: number };
export type Overview = {
  problems: Problem[];
  /** The last 30 days. `before` is null while orders aren't read further back. */
  installed: number;
  orders: { now: number; before: number | null };
  selling: { now: number; before: number | null };
  added: Compared;
  removed: Compared;
  newStores: (StoreRef & { installedAt: string; stepsDone: number; next: SetupStep | null })[];
  /** `live`: with a live product. `left`: uninstalled, and not erased yet. */
  counts: {
    installed: number;
    live: number;
    left: number;
    selling: number;
    ordersLastDay: number;
    ordersDayBefore: number;
  };
  /** The last 30 times 24 hours, oldest first. */
  orderDays: number[];
  /** The last 7 times 24 hours, and the 7 before those: orders with a design, and how many stores had one. */
  weeks: { orders: { last: number; before: number }; stores: { last: number; before: number } };
  /** Merchants whose plan costs money. */
  paying: { standard: number; pro: number };
};

export type Change =
  | { action: 'feature'; storeId: string; feature: FeatureId; to: 'on' | 'off' | 'default'; until: string | null }
  | { action: 'products'; storeId: string; to: number | 'unlimited' | 'default'; until: string | null }
  | { action: 'test-store'; storeId: string; to: 'on' | 'off' }
  | { action: 'statistics'; storeId: string; to: 'off'; erase: boolean }
  | { action: 'audience'; feature: FeatureId; to: Audience }
  | { action: 'retry'; problemId: string }
  | { action: 'handled'; problemId: string }
  /** `sent`: we wrote to the store about it, or passed on the report. `again`: that is taken back. The problem can also
   * be an error from PostHog, by its ID there. */
  | { action: 'asked'; problemId: string; to: 'sent' | 'again' };

/** Who gets a feature has a dialog of its own. */
export type OtherChange = Exclude<Change, { action: 'audience' }>;

export type LoggedChange = {
  id: string;
  at: string;
  by: string;
  store: StoreRef | null;
  change: Change;
  /** What `retry`, `handled` and `asked` were about. */
  subject: string | null;
  /** `asked` was about a report, not about a message to the store. */
  report: boolean;
  /** Null only where `needsReason` asks for none. */
  reason: string | null;
};
export type ChangeContext = {
  store: StoreDetail | null;
  problem: Problem | null;
  /** An error that PostHog has. */
  error: CrashGroup | null;
  /** Only for who gets a feature. */
  preview: FeaturePreview | null;
  /** What it is now. Saving names it, so that a change made meanwhile isn't overwritten. */
  version: string;
};

/** How many of our changes System lists. */
export const CHANGES = 200;
/** All of it is about one view: merchants, or test stores. Only Features and System are about both. */
export interface DashboardData {
  now(): Date;
  overview(): Promise<Overview>;
  stores(query: StoreQuery): Promise<StoreList>;
  store(id: string): Promise<StoreDetail | null>;
  /** The first six stores with this in their address, and how many the other view has. Also the first four open problems
   * with it in their title, subject or store. */
  find(search: string): Promise<{ stores: FoundStore[]; elsewhere: number; problems: Problem[] }>;
  /** The store with this address, or else the installed stores with this in it. `elsewhere`: how many the other view has,
   * unless `everywhere` finds those too. */
  named(name: string, everywhere: boolean): Promise<{ stores: StoreRef[]; elsewhere: number }>;
  /** The other view, when this store or problem is there. */
  elsewhere(about: { store?: string | undefined; problem?: string | undefined }): Promise<View | null>;
  features(): Promise<FeatureOverview>;
  feature(id: FeatureId): Promise<FeatureDetail>;
  audience(feature: FeatureId): Promise<Audience>;
  productLimits(): Promise<{ store: ViewedStoreRef; exception: LimitException }[]>;
  /** Everything open, oldest first; also what Privacy shows. */
  problems(): Promise<Problem[]>;
  /** What we did about problems and errors, newest first. */
  handled(): Promise<LoggedChange[]>;
  /** What we changed at the stores of both views and on Features, newest first. */
  everyChange(): Promise<LoggedChange[]>;
  data(): Promise<DataOverview>;
  crashes(): Promise<Crashes>;
  /** What was read last, without waiting for PostHog and without the stores. */
  knownCrashes(): Promise<Crashes>;
  analytics(period: Period): Promise<Analytics>;
  system(): Promise<SystemOverview>;
  /** Null when the store, feature or problem isn't there anymore, or the problem's store is erased. */
  changeContext(change: Change): Promise<ChangeContext | null>;
  /** Changes it and logs it together. `saved` is the ID in the log, null when it was so already. */
  apply(
    change: Change,
    version: string,
    by: string,
    reason: string | null,
  ): Promise<{ saved: string | null } | 'changed-meanwhile'>;
  /** What these IDs from `apply` are about. */
  saved(ids: readonly string[]): Promise<LoggedChange[]>;
}
