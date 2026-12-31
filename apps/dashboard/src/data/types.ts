import type { FeatureReason, FeatureStart, StoreOutcome, StoresAction } from '@insignia/application';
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
  /** `start`: since when, and by which group. Null when the plan decides, when it has nothing, or when nobody knows. */
  features: (StoreFeature & { start: FeatureStart | null })[];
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
  /** Then only a plan gives it, whatever the audience and the exceptions say. */
  paused: boolean;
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
    /** As at `StoreDetail`. A paused feature keeps the start of what Resume gives back. */
    start: FeatureStart | null;
    /** Until when, for a store that was given it or from which it was taken. Null: no end. */
    until: string | null;
  };
/** `usedSince`: the first UTC day that use is counted, when that is less than 30 days ago. */
type Counted = { merchants: number; plansUnknown: number; statisticsOff: number; usedSince: string | null };
export type FeatureDetail = FeatureUse &
  Counted & {
    /** Merchants that have it now, and merchants that used it but surely don't have it now. */
    now: FeatureStore[];
    before: FeatureStore[];
    /** Installed merchants from which we took it. */
    taken: FeatureStore[];
    /** Null when it isn't paused. `stores`: installed merchants that have it again when it is resumed. */
    pause: { since: string | null; stores: FeatureStore[] } | null;
    changes: LoggedChange[];
  };
/** What another choice of who gets a feature, a pause or its end does to the installed stores of both views. */
export type FeaturePreview = {
  now: Audience;
  /** Whether it is paused now. */
  paused: boolean;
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
export type FeatureOverview = Counted & {
  features: FeatureUse[];
  /** The test stores that we marked. */
  marked: ViewedStoreRef[];
};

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

export type Overview = {
  problems: Problem[];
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
  /** `on` pauses the feature, `off` resumes it. */
  | { action: 'pause'; feature: FeatureId; to: 'on' | 'off' }
  | { action: 'retry'; problemId: string }
  | { action: 'handled'; problemId: string }
  /** `sent`: we wrote to the store about it, or passed on the report. `again`: that is taken back. The problem can also
   * be an error from PostHog, by its ID there. */
  | { action: 'asked'; problemId: string; to: 'sent' | 'again' };

/** Who gets a feature, and its pause, have a dialog of their own. */
export type OtherChange = Exclude<Change, { action: 'audience' | 'pause' }>;

/** A hand-picked list of stores. `stores`: those of this view. `elsewhere`: how many the other view has. */
export type Group = {
  id: string;
  name: string;
  stores: (StoreRef & Pick<StoreSummary, 'uninstalledAt'>)[];
  elsewhere: number;
};
/** One change for at most `MAX_STORES_AT_ONCE` stores; more than that is an error. It is all saved or nothing is.
 * `until` counts for `give` and `end-date`. `groupId`: when these are stores of that group, chosen as a group. */
export type StoresChange = {
  action: StoresAction;
  feature: FeatureId;
  storeIds: readonly string[];
  groupId: string | null;
  until: string | null;
};
export type StoresPreview = {
  /** What it does to each chosen store, by name. `until`: the end of the exception that it has now. */
  stores: (ViewedStoreRef & { plan: KnownPlan | null; outcome: StoreOutcome; until: string | null })[];
  /** How many of them are changed (`isChanged`). */
  changes: number;
  /** Paused: the outcomes are then what the stores have once it is resumed. */
  paused: boolean;
  group: { id: string; name: string } | null;
  /** Saving names it, so that nothing is saved over what changed meanwhile. */
  version: string;
};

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
  /** The name that the group has now with which a store was given a feature. Null once the group is deleted. */
  group: string | null;
  /** Null only where `needsReason` asks for none. */
  reason: string | null;
};
export type ChangeContext = {
  store: StoreDetail | null;
  problem: Problem | null;
  /** An error that PostHog has. */
  error: CrashGroup | null;
  /** Only for who gets a feature, and its pause. */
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
  /** Null when a store or the group isn't there anymore, or a store isn't in the group. */
  previewStores(change: StoresChange): Promise<StoresPreview | null>;
  /** As `apply`, with one line in the log per changed store. `saved` has their IDs with commas in between, as the pages
   * take them. */
  applyStores(
    change: StoresChange,
    version: string,
    by: string,
    reason: string,
  ): Promise<{ saved: string | null } | 'changed-meanwhile'>;
  /** By name. Groups change nothing for their stores, so they need no reason and aren't in the log. */
  groups(): Promise<Group[]>;
  /** The name has 1 to `MAX_GROUP_NAME` characters. `gone`: a store isn't there anymore. */
  makeGroup(name: string, storeIds: readonly string[]): Promise<{ id: string } | 'gone' | 'name-taken'>;
  renameGroup(id: string, name: string): Promise<'saved' | 'gone' | 'name-taken'>;
  deleteGroup(id: string): Promise<'saved' | 'gone'>;
  changeGroup(id: string, stores: { add: readonly string[]; remove: readonly string[] }): Promise<'saved' | 'gone'>;
  /** What these IDs from `apply` and `applyStores` are about. */
  saved(ids: readonly string[]): Promise<LoggedChange[]>;
}
