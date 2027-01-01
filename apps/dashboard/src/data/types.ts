import type { FeatureReason, FeatureStart, StoreOutcome, StoresAction } from '@insignia/application';
import { type FeatureAudience, SWITCHABLE_FEATURES, type SwitchableFeature } from '@insignia/contracts';
import type { View } from '../lib/view.ts';
import type { Analytics } from './analytics.ts';
import type { StoreGroup } from './filter.ts';
import type { Helped } from './helped.ts';
import type { Mark } from './marks.ts';
import type { Cart, Period, StoreNumbers, StoreQuery } from './numbers.ts';
import type { Website } from './website.ts';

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
  /** For every store that doesn't have it by its plan. */
  paused: boolean;
  exception: FeatureException | null;
};
/** `limit` null: no limit. Without an exception it is the plan's, `undefined` when we don't know that plan. */
export type ProductLimit = { limit: number | null | undefined; exception: LimitException | null };
export type LimitException = { limit: number | null; until: string | null; ended: boolean };

export type StoreSummary = ViewedStoreRef & {
  installedAt: string;
  /** Earlier when the store came back. */
  firstInstalledAt: string;
  uninstalledAt: string | null;
  plan: KnownPlan | null;
  /** Products with a setup, live or not. */
  setUpProducts: number;
  liveProducts: number;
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
  /** Ever. */
  orders: number;
  statistics: boolean;
  /** Its events in PostHog. */
  eventsUrl: string | null;
  openProblems: Problem[];
  changes: LoggedChange[];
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

/** One store's use of a feature: the UTC days on which it did, oldest first. */
export type CountedUse = { analyticsId: string; days: readonly string[] };
/** `off`: no key for it. `failed`: no answer. */
export type FoundUse =
  { state: 'off' | 'failed' } | { state: 'read'; features: { [feature in FeatureId]?: readonly CountedUse[] } };
/** Why publishing was refused, each code once. At least: a store can have statistics off, and an event can get lost. */
export type Refusals =
  | { state: 'off' | 'failed' }
  | {
      state: 'read';
      stores: readonly { analyticsId: string; codes: readonly string[] }[];
    };
/** `storeId`: null when its data is erased, and then `at` is only the day. `from`: null for the plan that a store had when
 * counting began. */
export type PlanChange = {
  at: string;
  storeId: string | null;
  from: Plan | null;
  fromPaid: boolean | null;
  to: Plan;
  toPaid: boolean;
  test: boolean;
};
/** Who has a feature, of the installed stores of this view. */
export type FeatureUse = {
  feature: FeatureId;
  /** For the stores of both views. */
  audience: Audience;
  /** Then only a plan gives it, whatever the audience and the exceptions say. */
  paused: boolean;
  has: number;
  /** The reason that each has it or not. */
  by: Record<FeatureReason, number>;
  /** Stores of this view that used it, also ones that don't have it now. Null: that can't be known. */
  used: { state: 'off' | 'failed' } | { state: 'read'; stores: number | null };
};
export type FeatureStore = StoreRef &
  Pick<StoreDetail, 'plan'> & {
    why: FeatureReason;
    /** We gave it to this store, also while its plan has it too or it is paused. */
    given: boolean;
    /** The UTC days since `usedFrom` on which it was used, oldest first. Null: that can't be known. */
    used: readonly string[] | null;
    /** As at `StoreDetail`. A paused feature keeps the start of what Resume gives back. */
    start: FeatureStart | null;
    /** Until when, for a store that was given it or from which it was taken. Null: no end. */
    until: string | null;
  };
type Counted = {
  /** The first of the last 30 whole UTC days on which use was counted. */
  usedFrom: string;
  /** Fewer than 30 days were counted. */
  usedShort: boolean;
};
export type FeatureDetail = FeatureUse &
  Counted & {
    /** Installed stores that have it now. */
    now: FeatureStore[];
    /** Installed stores from which we took it. */
    taken: FeatureStore[];
    /** Null when it isn't paused. `stores`: installed stores that have it again when it is resumed, and
     * why they have it then. */
    pause: { since: string | null; stores: FeatureStore[] } | null;
    /** What happened at those of `now` that got it from us. */
    helped: { store: FeatureStore; help: Helped }[];
    /** How many more got it from us, but nobody knows since when. */
    startUnknown: number;
    /** False when only is known whether a store used it, not on how many days. */
    daysKnown: boolean;
    /** Marked test stores in the other view that have it, when that is who gets it. */
    testStores: number;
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

/** Who gets a feature, its pause and giving it have a dialog of their own. */
export type OtherChange =
  | Exclude<Change, { action: 'audience' | 'pause' | 'feature' }>
  | (Extract<Change, { action: 'feature' }> & { to: 'off' | 'default' });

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
  /** What it does to each chosen store, by name. `until`: the end of the exception that it has now. `takenAt`: since when we
   * took it, when that is why it is skipped and we know. */
  stores: (ViewedStoreRef & {
    plan: KnownPlan | null;
    outcome: StoreOutcome;
    until: string | null;
    takenAt: string | null;
  })[];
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
  /** How many stores were changed at once. Only `everyChange` has one line for all of them. */
  stores: number;
  change: Change;
  /** For `feature`: what we had given or taken there until this change. */
  was: { on: boolean; until: string | null } | null;
  /** What `retry`, `handled` and `asked` were about. */
  subject: string | null;
  /** `asked` was about a report, not about a message to the store. */
  report: boolean;
  /** The name that the group has now with which a store was given a feature. Null once the group is deleted. */
  group: string | null;
  /** Null where `needsReason` asks for none, and for what `/give` changes. */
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
/** All of it is about one view: real stores, or test stores.
 * Only System is about both, and so is what a setting of a feature changes. */
export interface DashboardData {
  now(): Date;
  /** The stores that fit a filter, with their numbers next to those of the period before. */
  stores(query: StoreQuery): Promise<StoreNumbers>;
  /** What the shoppers of the same stores did in the Designer. This one waits for PostHog. */
  cart(query: StoreQuery): Promise<Cart>;
  /** All of the Analytics page. Its orders, stores and designs are those of `stores` and `cart`. */
  analytics(query: StoreQuery): Promise<Analytics>;
  /** Our own website, and the real stores that are new beside it. The same in both views. */
  website(period: Period): Promise<Website>;
  /** The changes of who gets a feature that touched the same stores, on the days of the chart. */
  marks(query: StoreQuery): Promise<Mark[]>;
  store(id: string): Promise<StoreDetail | null>;
  /** The first six stores with this in their address, and how many the other view has. Also the first four open problems
   * with it in their title, subject or store. Without a search: the stores that need us. */
  find(search: string): Promise<{ stores: FoundStore[]; elsewhere: number; problems: Problem[] }>;
  /** The store with this address, or else the installed stores with this in it.
   * `elsewhere`: how many the other view has. */
  named(name: string): Promise<{ stores: StoreRef[]; elsewhere: number }>;
  /** The other view, when this store or problem is there. */
  elsewhere(about: { store?: string | undefined; problem?: string | undefined }): Promise<View | null>;
  features(): Promise<FeatureOverview>;
  feature(id: FeatureId): Promise<FeatureDetail>;
  audience(feature: FeatureId): Promise<Audience>;
  productLimits(): Promise<{ store: StoreRef; exception: LimitException }[]>;
  /** Everything open, oldest first; also what Privacy shows. */
  problems(): Promise<Problem[]>;
  /** What we did about problems and errors, newest first. */
  handled(): Promise<LoggedChange[]>;
  /** What we changed at the stores of both views and on Features, newest first. One line per change, also of many stores. */
  everyChange(): Promise<LoggedChange[]>;
  data(): Promise<DataOverview>;
  crashes(): Promise<Crashes>;
  /** What was read last, without waiting for PostHog and without the stores. */
  knownCrashes(): Promise<Crashes>;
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
  /** As `apply`, with one line in the log per changed store, and without a reason: the chosen stores or their group say
   * enough. `saved` has their IDs with commas in between, as the pages take them. */
  applyStores(
    change: StoresChange,
    version: string,
    by: string,
  ): Promise<{ saved: string | null } | 'changed-meanwhile'>;
  /** By name, with their stores of this view, also ones that removed Insignia. `elsewhere`: how many more the other view
   * has; a group with only those isn't here. Groups change nothing for their stores, so they need no reason and aren't
   * in the log. */
  groups(): Promise<(StoreGroup & { elsewhere: number })[]>;
  /** The name has 1 to `MAX_GROUP_NAME` characters. `gone`: a store isn't there anymore. */
  makeGroup(name: string, storeIds: readonly string[]): Promise<{ id: string } | 'gone' | 'name-taken'>;
  renameGroup(id: string, name: string): Promise<'saved' | 'gone' | 'name-taken'>;
  deleteGroup(id: string): Promise<'saved' | 'gone'>;
  changeGroup(id: string, stores: { add: readonly string[]; remove: readonly string[] }): Promise<'saved' | 'gone'>;
  /** What these IDs from `apply` and `applyStores` are about. */
  saved(ids: readonly string[]): Promise<LoggedChange[]>;
}
