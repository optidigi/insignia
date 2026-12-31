import { createHash } from 'node:crypto';
import { decideFeature, exceptionEnded, PLAN_FEATURES } from '@insignia/application';
import { DAY, shortDomain } from '../lib/format.ts';
import { errorIssue } from '../lib/issues.ts';
import { toldTo } from '../lib/messages.ts';
import { needsUsNow } from '../lib/problems.ts';
import { otherView, type View } from '../lib/view.ts';
import { problemTitle } from '../lib/words.ts';
import {
  countShoppers,
  countStarted,
  countStores,
  type DesignerUse,
  type Installation,
  stuckLongest,
  usePeriod,
} from './analytics.ts';
import {
  type Audience,
  CHANGES,
  type Change,
  type Crashes,
  type CrashGroup,
  type DashboardData,
  type DataOverview,
  type DeletionRequest,
  FEATURES,
  type FeatureDetail,
  type FeatureId,
  type FeaturePreview,
  type FeatureUse,
  type FoundUse,
  type KnownPlan,
  type LoggedChange,
  type Plan,
  type Problem,
  type StoreDetail,
  type StoreFeature,
  type StoreFilter,
  type StoreRef,
  type StoreSort,
  type StoreSummary,
  type SystemOverview,
} from './types.ts';

/** A store whose data isn't erased. */
export type StoreFacts = StoreRef & {
  test: boolean;
  markedTest: boolean;
  developmentStore: boolean;
  installedAt: string;
  uninstalledAt: string | null;
  plan: KnownPlan | null;
  /** Products with a setup, live or not. */
  setUpProducts: number;
  liveProducts: number;
  orders: {
    lastDay: number;
    dayBefore: number;
    last30Days: number;
    total: number;
    lastAt: string | null;
    /** The last 30 times 24 hours, oldest first. */
    days: number[];
  };
  /** The steps that the store ticked itself. */
  ticked: readonly string[];
  statistics: boolean;
  analyticsId: string | null;
};
export const PRODUCTS = 'included-products';
export type StoredException = {
  storeId: string;
  name: FeatureId | typeof PRODUCTS;
  allowed: boolean;
  /** Only for the number of products, where null means no limit. */
  places: number | null;
  endsAt: string | null;
};
export type Switches = {
  /** Left out: by plan. */
  audiences: { [feature in FeatureId]?: Audience };
  exceptions: readonly StoredException[];
};
/** What a change is about, as the page showed it. Only what fits the change matters. */
export type Seen = {
  audience: Audience;
  exception: StoredException | null;
  markedTest: boolean;
  statistics: boolean;
  problem: Problem | null;
  /** `told`: when its report was last passed on, also when that no longer holds. */
  error: { id: string; since: string; title: string; told: Reported | null; test: boolean } | null;
};
/** Who passed on the report of an error that PostHog has, by its ID there. */
export type Reported = { id: string; at: string; by: string };
/** `analyticsIds`: how PostHog knows the stores where it happened, the latest first. */
export type FoundCrashes =
  | Exclude<Crashes, { state: 'read' }>
  | { state: 'read'; groups: (Omit<CrashGroup, 'storeRefs' | 'asked'> & { analyticsIds: readonly string[] })[] };
/** The plain facts and the writing. Which of them the screens show, and what they mean, is decided here. */
export interface Source {
  now(): Date;
  stores(): Promise<readonly StoreFacts[]>;
  switches(): Promise<Switches>;
  products(storeId: string): Promise<StoreDetail['products']>;
  problems(): Promise<readonly Problem[]>;
  requests(): Promise<Omit<DeletionRequest, 'asked'>[]>;
  background(): Promise<Omit<SystemOverview, 'shopify'> & Pick<DataOverview, 'posthog'> & { installed: number }>;
  /** An error that names no store belongs to Live. */
  crashes(view: View): Promise<FoundCrashes>;
  knownCrashes(view: View): FoundCrashes;
  /** An error can be in both views, and is passed on in each. */
  passedOn(view: View): Promise<readonly Reported[]>;
  /** Every one there ever was, also of erased stores. */
  installations(): Promise<readonly Installation[]>;
  /** The first UTC day that PostHog has numbers of. */
  countedSince: string;
  /** Where PostHog shows a store's events. Null without its project. */
  eventsUrl(analyticsId: string): string | null;
  /** From one UTC day until another. */
  designerUse(period: { from: string; until: string }): Promise<DesignerUse>;
  /** What stores used, from one UTC day until another. */
  featureUse(period: { from: string; until: string }): Promise<FoundUse>;
  /** Newest first. `view`: what isn't about a store, such as a feature's setting, is in Live. */
  changes(about: {
    store?: string;
    feature?: FeatureId;
    ids?: readonly string[];
    view?: View;
    atMost: number;
  }): Promise<LoggedChange[]>;
  /** Changes it and logs it in one transaction, which also checks that it is still as `seen`. */
  write(
    change: Change,
    seen: Seen,
    by: string,
    reason: string | null,
  ): Promise<{ id: string } | 'unchanged' | 'changed-meanwhile'>;
}

/** An order counts again when a later change of it is read, so its days don't say how often a store used it. */
const COUNTED_AGAIN: readonly FeatureId[] = ['m5.logo-later'];
const planLimit = (plan: Plan | undefined): number | null | undefined =>
  plan === 'free' ? 1 : plan === undefined || plan === 'none' ? undefined : null;

const grantOf = (known: KnownPlan | null) =>
  !known ? null : known.plan === 'none' ? known.plan : { features: PLAN_FEATURES[known.plan] };
/** What the application decides, and why. */
function resolveFeature(
  store: Store,
  audiences: Switches['audiences'],
  feature: FeatureId,
  now: Date,
  plan = grantOf(store.plan),
): StoreFeature {
  const { id: shopId, markedTest: testStore, developmentStore } = store;
  const exceptions = Object.fromEntries(store.exceptions.map((one) => [one.name, one]));
  const { allowed, reason } = decideFeature(
    plan,
    { shopId, testStore, developmentStore, audiences, exceptions },
    feature,
    now,
  );
  const stored = store.exceptions.find(({ name }) => name === feature);
  const exception = stored && { on: stored.allowed, until: stored.endsAt, ended: exceptionEnded(stored, now) };
  return { feature, on: allowed, why: reason, exception: exception ?? null };
}
const isPaying = (plan: KnownPlan | null) => plan?.paid === true && ['standard', 'pro'].includes(plan.plan);
const reference = ({ id, domain }: StoreRef): StoreRef => ({ id, domain });
const digest = (facts: unknown) => createHash('sha256').update(JSON.stringify(facts)).digest('hex');
const byName = (a: StoreRef, b: StoreRef) => a.domain.localeCompare(b.domain);
const withView = ({ id, domain, test }: Store) => ({ id, domain, test });

/** What a column shows, smallest first; names decide between equals. */
const PLAN_ORDER = ['pro', 'standard', 'free', 'none'];
const sorts: Record<StoreSort, (store: StoreSummary) => number | string> = {
  status: (store) => (store.problems ? 0 : store.waiting ? 1 : store.uninstalledAt ? 4 : store.liveProducts ? 3 : 2),
  name: ({ domain }) => domain,
  plan: ({ plan }) => (plan ? PLAN_ORDER.indexOf(plan.plan) : PLAN_ORDER.length),
  products: ({ liveProducts }) => -liveProducts,
  orders: ({ ordersLast30Days }) => -ordersLast30Days,
  'last-order': ({ lastOrderAt }) => (lastOrderAt ? -Date.parse(lastOrderAt) : 0),
  installed: ({ installedAt, uninstalledAt }) => -Date.parse(uninstalledAt ?? installedAt),
};
function compareStores(sort: StoreSort) {
  const key = sorts[sort];
  return (a: StoreSummary, b: StoreSummary) => {
    const [one, other] = [key(a), key(b)];
    return (one < other ? -1 : one > other ? 1 : 0) || a.domain.localeCompare(b.domain);
  };
}

/** Still seen so long after it was passed on, an error needs us again. */
const REPORT_HOLDS = 7 * DAY;
function complete(crashes: FoundCrashes, stores: readonly StoreFacts[], passedOn: readonly Reported[]): Crashes {
  if (crashes.state !== 'read') return crashes;
  const holding = ({ id, lastSeenAt }: Pick<CrashGroup, 'id' | 'lastSeenAt'>) => {
    const told = passedOn.find((one) => one.id === id);
    return told && Date.parse(lastSeenAt) <= Date.parse(told.at) + REPORT_HOLDS ? { at: told.at, by: told.by } : null;
  };
  const known = new Map(
    stores
      .filter(({ uninstalledAt }) => uninstalledAt === null)
      .map((store) => [store.analyticsId, reference(store)] as const),
  );
  return {
    state: 'read',
    groups: crashes.groups.map(({ analyticsIds, ...group }) => ({
      ...group,
      storeRefs: analyticsIds.flatMap((id) => known.get(id) ?? []).slice(0, 10),
      asked: holding(group),
    })),
  };
}

type Store = StoreFacts & { exceptions: StoredException[] };

/** Everything here is about the stores of one view, except what is named `every`, and Features and System. */
export function createDashboard(source: Source, view: View): DashboardData {
  const { now } = source;
  const here = ({ test }: { test: boolean }) => test === (view === 'test');
  // One request asks for the same facts several times: the menu, the page, and what is saved.
  const forget: (() => void)[] = [];
  const once = <Facts>(read: () => Promise<Facts>) => {
    let found: Promise<Facts> | undefined;
    forget.push(() => {
      found = undefined;
    });
    return () => (found ??= read());
  };
  const background = once(source.background);
  const switches = once(source.switches);
  const everyStore = once(async (): Promise<Store[]> => {
    const [found, { exceptions }] = await Promise.all([source.stores(), switches()]);
    return found.map((store) => ({
      ...store,
      exceptions: exceptions.filter(({ storeId }) => storeId === store.id),
    }));
  });
  const stores = async () => (await everyStore()).filter(here);
  const everyProblem = once(async () => [...(await source.problems())].sort((a, b) => a.since.localeCompare(b.since)));
  const problems = async () => (await everyProblem()).filter(here);
  const everyInstalled = async () => (await everyStore()).filter(({ uninstalledAt }) => uninstalledAt === null);
  const changes = once(() => source.changes({ view, atMost: 200 }));

  const problemKinds = once(async () => {
    const [open, waiting] = [new Map<string, Set<string>>(), new Map<string, Set<string>>()];
    for (const problem of await everyProblem()) {
      const kinds = needsUsNow(problem) ? open : problem.asked && toldTo(problem.kind) === 'store' ? waiting : null;
      const id = problem.store?.id;
      if (id && kinds) kinds.set(id, (kinds.get(id) ?? new Set()).add(problem.kind));
    }
    return { open, waiting };
  });
  const summaries = async (found: readonly Store[]) => {
    const { open, waiting } = await problemKinds();
    return found.map(
      (store): StoreSummary => ({
        ...withView(store),
        installedAt: store.installedAt,
        uninstalledAt: store.uninstalledAt,
        plan: store.plan,
        liveProducts: store.liveProducts,
        ordersLast30Days: store.orders.last30Days,
        lastOrderAt: store.orders.lastAt,
        problems: open.get(store.id)?.size ?? 0,
        waiting: waiting.get(store.id)?.size ?? 0,
      }),
    );
  };
  /** Stores with this in their address, and how many the other view has. */
  const search = async (words: string) => {
    const term = words.trim().toLowerCase();
    const every = (await everyStore()).filter(({ domain }) => domain.includes(term));
    const found = every.filter(here);
    return { found: await summaries(found), elsewhere: term ? every.length - found.length : 0 };
  };
  const findProblems = async (words: string) => {
    const term = shortDomain(words.trim().toLowerCase());
    if (!term) return [];
    return (await problems())
      .filter((problem) =>
        [problemTitle(problem), problem.subject, problem.store && shortDomain(problem.store.domain)].some((text) =>
          text?.toLowerCase().includes(term),
        ),
      )
      .sort((a, b) => Number(needsUsNow(b)) - Number(needsUsNow(a)))
      .slice(0, 4);
  };
  const setup = (store: Store): StoreDetail['setup'] => [
    { step: 'product', done: store.liveProducts > 0 },
    { step: 'theme', done: store.ticked.includes('storefront') },
    { step: 'test', done: store.orders.total > 0 || store.ticked.includes('test') },
    { step: 'order-card', done: store.ticked.includes('order-card') },
  ];
  const limitException = (store: Store) => {
    const stored = store.exceptions.find(({ name }) => name === PRODUCTS);
    return stored ? { limit: stored.places, until: stored.endsAt, ended: exceptionEnded(stored, now()) } : null;
  };
  async function detail(id: string): Promise<StoreDetail | null> {
    const store = (await everyStore()).find((one) => one.id === id);
    const [summary] = store ? await summaries([store]) : [];
    if (!store || !summary) return null;
    const { audiences } = await switches();
    const limit = limitException(store);
    return {
      ...summary,
      markedTest: store.markedTest,
      developmentStore: store.developmentStore,
      setup: setup(store),
      features: FEATURES.map((feature) => resolveFeature(store, audiences, feature, now())),
      productLimit: { limit: limit && !limit.ended ? limit.limit : planLimit(store.plan?.plan), exception: limit },
      products: await source.products(id),
      orders: { last30Days: store.orders.last30Days, total: store.orders.total, days: store.orders.days },
      statistics: store.statistics,
      eventsUrl: store.statistics && store.analyticsId ? source.eventsUrl(store.analyticsId) : null,
      openProblems: (await everyProblem()).filter((problem) => problem.store?.id === id),
      changes: await source.changes({ store: id, atMost: 50 }),
    };
  }
  const merchants = async () => (await everyInstalled()).filter(({ test }) => !test);
  const period = () => usePeriod(now(), 30, source.countedSince);
  const featureUse = once(() => source.featureUse(period()));
  /** What merchants used, by the store's ID. Null when it can't be read. */
  async function countedAt(feature: FeatureId) {
    const found = await featureUse();
    if (found.state !== 'read') return null;
    const known = new Map(
      (await everyStore()).filter(({ test }) => !test).map(({ analyticsId, id }) => [analyticsId, id]),
    );
    return new Map(
      (found.features[feature] ?? []).flatMap((one) => {
        const id = known.get(one.analyticsId);
        return id ? [[id, one] as const] : [];
      }),
    );
  }
  async function use(feature: FeatureId): Promise<FeatureUse> {
    const { audiences } = await switches();
    const by = { plan: 0, share: 0, test_stores: 0, everyone: 0, given: 0, taken: 0, 'plan-unknown': 0, none: 0 };
    let has = 0;
    let testStores = 0;
    const exceptions: FeatureUse['exceptions'] = [];
    for (const store of await everyInstalled()) {
      const { on, why, exception } = resolveFeature(store, audiences, feature, now());
      if (exception) exceptions.push({ store: withView(store), exception });
      if (store.test) {
        if (on) testStores++;
        continue;
      }
      by[why]++;
      if (on) has++;
    }
    const [counted, { state }] = await Promise.all([countedAt(feature), featureUse()]);
    const uses = [...(counted?.values() ?? [])];
    const known =
      uses.length > 0 || (await merchants()).some(({ statistics, analyticsId }) => statistics && analyticsId);
    const onMoreDays = COUNTED_AGAIN.includes(feature) ? null : uses.filter(({ days }) => days > 1).length;
    return {
      feature,
      audience: audiences[feature] ?? 'plan',
      has,
      by,
      used:
        state === 'read'
          ? { state, ...(known ? { stores: uses.length, onMoreDays } : { stores: null, onMoreDays: null }) }
          : { state },
      testStores,
      exceptions,
    };
  }
  const countedStores = async () => ({
    merchants: (await merchants()).length,
    plansUnknown: (await merchants()).filter(({ plan }) => !plan).length,
    statisticsOff: (await merchants()).filter(({ statistics }) => !statistics).length,
    usedSince: period().cut ? source.countedSince : null,
  });
  async function featureDetail(feature: FeatureId): Promise<FeatureDetail> {
    const { audiences } = await switches();
    const counted = await countedAt(feature);
    const stores = (await everyStore())
      .filter(({ test }) => !test)
      .sort(byName)
      .map((store) => {
        const { on, why } = resolveFeature(store, audiences, feature, now());
        const { plan, statistics, uninstalledAt } = store;
        const lastUsed = counted?.get(store.id)?.lastDay ?? null;
        const shown = { ...withView(store), plan, statistics, uninstalledAt, why, lastUsed };
        const left = uninstalledAt !== null;
        return { has: on && !left, hasNot: left || on === false, shown };
      });
    return {
      ...(await use(feature)),
      ...(await countedStores()),
      now: stores.filter(({ has }) => has).map(({ shown }) => shown),
      before: stores.filter(({ hasNot, shown }) => hasNot && shown.lastUsed).map(({ shown }) => shown),
      changes: await source.changes({ feature, atMost: 50 }),
    };
  }
  async function preview(feature: FeatureId, to: Audience): Promise<FeaturePreview> {
    const { audiences } = await switches();
    const found: FeaturePreview = {
      now: audiences[feature] ?? 'plan',
      gain: [],
      lose: [],
      mayGain: [],
      mayLose: [],
      unknown: 0,
      chosen: 0,
      mayBeChosen: 0,
    };
    for (const store of (await everyInstalled()).sort(byName)) {
      // Without a known plan: what it would be on one without the feature.
      const plan = grantOf(store.plan) ?? { features: [] };
      const before = resolveFeature(store, audiences, feature, now(), plan);
      const after = resolveFeature(store, { ...audiences, [feature]: to }, feature, now(), plan);
      if (after.why === 'share') found[store.plan ? 'chosen' : 'mayBeChosen']++;
      if (before.on === after.on) found.unknown += store.plan ? 0 : 1;
      else if (store.plan) found[after.on ? 'gain' : 'lose'].push(withView(store));
      else found[after.on ? 'mayGain' : 'mayLose'].push(withView(store));
    }
    return found;
  }
  const filters = {
    all: () => true,
    attention: (store) => store.problems > 0,
    new: ({ uninstalledAt, installedAt }: Pick<StoreSummary, 'uninstalledAt' | 'installedAt'>) =>
      uninstalledAt === null && Date.parse(installedAt) > now().getTime() - 7 * DAY,
    'no-product': ({ uninstalledAt, liveProducts }) => uninstalledAt === null && liveProducts === 0,
    paying: ({ uninstalledAt, plan }) => uninstalledAt === null && isPaying(plan),
    uninstalled: ({ uninstalledAt }) => uninstalledAt !== null,
  } satisfies Record<StoreFilter, (store: StoreSummary) => boolean>;
  const passedOn = once(() => source.passedOn(view));
  async function crashes(): Promise<Crashes> {
    const found = await source.crashes(view);
    if (found.state !== 'read' || !found.groups.length) return complete(found, [], []);
    return complete(found, ...(await Promise.all([stores(), passedOn()])));
  }
  /** One that needs us, or whose report was passed on. */
  async function findError(id: string) {
    const found = await crashes();
    const error = found.state === 'read' ? found.groups.find((one) => one.id === id) : undefined;
    const issue = error && errorIssue(error, now());
    if (!error || !issue || issue.state === 'wait') return null;
    const told = (await passedOn()).find((one) => one.id === id) ?? null;
    return { group: error, seen: { id, since: error.firstSeenAt, title: issue.title, told, test: view === 'test' } };
  }
  async function changeContext(change: Change) {
    const own =
      'problemId' in change ? ((await everyProblem()).find(({ id }) => id === change.problemId) ?? undefined) : null;
    const error = own === undefined && change.action === 'asked' ? await findError(change.problemId) : null;
    const problem = error ? null : own;
    const store = 'storeId' in change ? ((await detail(change.storeId)) ?? undefined) : null;
    if (problem === undefined || store === undefined) return null;
    // An erased store has nothing left to change, but a report can still be passed on.
    const whom = problem && change.action === 'asked' ? toldTo(problem.kind) : 'store';
    if (!whom || (whom === 'store' && problem && !problem.store)) return null;
    const effect = change.action === 'audience' ? await preview(change.feature, change.to) : null;
    const { exceptions } = await switches();
    const name = change.action === 'products' ? PRODUCTS : change.action === 'feature' ? change.feature : null;
    const seen: Seen = {
      audience: effect?.now ?? 'plan',
      exception: exceptions.find((one) => one.storeId === store?.id && one.name === name) ?? null,
      markedTest: store?.markedTest ?? false,
      statistics: store?.statistics ?? false,
      problem,
      error: error?.seen ?? null,
    };
    return {
      seen,
      store,
      problem,
      error: error?.group ?? null,
      preview: effect,
      version: digest(
        store
          ? [
              store.features.map(({ exception }) => exception),
              store.productLimit.exception,
              store.markedTest,
              store.statistics,
            ]
          : [
              effect && [
                effect.now,
                ...[effect.gain, effect.lose, effect.mayGain, effect.mayLose].map((some) => some.map(({ id }) => id)),
              ],
              problem && [problem.kind, problem.since, problem.asked?.at],
              error && [error.seen.id, error.seen.told?.at, error.group.asked !== null],
            ],
      ),
    };
  }
  return {
    now,
    async overview() {
      const own = await stores();
      const installed = own.filter(({ uninstalledAt }) => uninstalledAt === null);
      const sum = (one: (orders: StoreFacts['orders']) => number) =>
        own.reduce((total, { orders }) => total + one(orders), 0);
      const between = ({ days }: StoreFacts['orders'], from: number, until: number) =>
        days.slice(from, until).reduce((total, day) => total + day, 0);
      const selling = (from: number, until: number) =>
        own.filter(({ orders }) => between(orders, from, until) > 0).length;
      const month = countStores(await source.installations(), { now: now(), period: 30, test: view === 'test' });
      const added = installed.filter(filters.new).sort((a, b) => b.installedAt.localeCompare(a.installedAt));
      return {
        problems: await problems(),
        installed: installed.length,
        orders: { now: sum(({ last30Days }) => last30Days), before: null },
        selling: { now: installed.filter(({ orders }) => orders.last30Days > 0).length, before: null },
        added: month.added,
        removed: month.removed,
        newStores: added.map((store) => ({
          ...reference(store),
          installedAt: store.installedAt,
          stepsDone: setup(store).filter(({ done }) => done).length,
          next: setup(store).find(({ done }) => !done)?.step ?? null,
        })),
        counts: {
          installed: installed.length,
          live: installed.filter(({ liveProducts }) => liveProducts > 0).length,
          left: own.length - installed.length,
          selling: installed.filter(({ orders }) => orders.last30Days > 0).length,
          ordersLastDay: sum(({ lastDay }) => lastDay),
          ordersDayBefore: sum(({ dayBefore }) => dayBefore),
        },
        orderDays: Array.from({ length: 30 }, (_, day) => sum(({ days }) => days[day] ?? 0)),
        weeks: {
          orders: { last: sum((orders) => between(orders, 23, 30)), before: sum((orders) => between(orders, 16, 23)) },
          stores: { last: selling(23, 30), before: selling(16, 23) },
        },
        paying: {
          standard: installed.filter(({ plan }) => isPaying(plan) && plan?.plan === 'standard').length,
          pro: installed.filter(({ plan }) => isPaying(plan) && plan?.plan === 'pro').length,
        },
      };
    },
    async stores({ search: words, filter, sort }) {
      const { found, elsewhere } = await search(words);
      return { stores: found.filter(filters[filter]).sort(compareStores(sort)), elsewhere };
    },
    async store(id) {
      const store = await detail(id);
      return store && here(store) ? store : null;
    },
    async find(words) {
      const [{ found, elsewhere }, about] = await Promise.all([search(words), findProblems(words)]);
      const left = ({ uninstalledAt }: StoreSummary) => Number(uninstalledAt !== null);
      const sorted = found.sort((a, b) => left(a) - left(b) || a.domain.localeCompare(b.domain));
      return { stores: sorted.slice(0, 6), elsewhere, problems: about };
    },
    async named(name, everywhere) {
      const every = await everyStore();
      const exact = every.find(({ domain }) => domain === (name.includes('.') ? name : `${name}.myshopify.com`));
      const all = exact
        ? [exact]
        : every.filter(({ domain, uninstalledAt }) => uninstalledAt === null && domain.includes(name));
      const found = everywhere ? all : all.filter(here);
      return { stores: found.map(reference), elsewhere: all.length - found.length };
    },
    async elsewhere({ store, problem }) {
      const other = otherView(view);
      const every = store ? await everyStore() : await everyProblem();
      const found = every.find(({ id }) => id === (store ?? problem));
      if (found) return here(found) ? null : other;
      const crashes = problem ? await source.crashes(other) : null;
      return crashes?.state === 'read' && crashes.groups.some(({ id }) => id === problem) ? other : null;
    },
    async features() {
      return {
        ...(await countedStores()),
        features: await Promise.all(FEATURES.map(use)),
      };
    },
    async productLimits() {
      return (await everyInstalled()).flatMap((store) => {
        const exception = limitException(store);
        return exception ? [{ store: withView(store), exception }] : [];
      });
    },
    feature: featureDetail,
    audience: async (feature) => (await switches()).audiences[feature] ?? 'plan',
    problems,
    async handled() {
      return (await changes()).filter(({ change }) => 'problemId' in change).slice(0, 50);
    },
    everyChange: () => source.changes({ atMost: CHANGES }),
    async data() {
      const [requests, { posthog }, found, all] = await Promise.all([
        source.requests(),
        background(),
        problems(),
        stores(),
      ]);
      return {
        requests: requests.filter(here).map((request) => ({
          ...request,
          asked: found.find(({ id }) => [`erasure:${request.id}`, `message:${request.id}`].includes(id))?.asked ?? null,
        })),
        // Nothing says anymore whose they were.
        posthog: view === 'live' ? posthog : { waiting: 0, oldestAt: null },
        problems: found.filter(({ kind }) => kind === 'erasure-held'),
        statisticsOff: all
          .filter(({ statistics, uninstalledAt }) => !statistics && uninstalledAt === null)
          .map(reference),
      };
    },
    crashes,
    knownCrashes: async () => complete(source.knownCrashes(view), [], await passedOn()),
    async analytics(period) {
      const days = usePeriod(now(), period, source.countedSince);
      const [ours, installations, use] = await Promise.all([
        stores(),
        source.installations(),
        days.from < days.until ? source.designerUse(days) : ({ state: 'read', stores: [] } as const),
      ]);
      const installed = ours.filter(({ uninstalledAt }) => uninstalledAt === null);
      const { newStores, ...counts } = countStores(installations, { now: now(), period, test: view === 'test' });
      const isNew = new Set(newStores.map(({ id }) => id));
      return {
        known: ours.length,
        ever: installations.some(here),
        installed: installed.length,
        stores: counts,
        started: {
          ...countStarted(ours.filter(({ id }) => isNew.has(id))),
          erased: newStores.filter(({ erased }) => erased).length,
        },
        stuck: stuckLongest(installed, now()),
        shoppers: use.state === 'read' ? { state: 'read', ...countShoppers(use.stores, ours, days) } : use,
        countedSince: days.cut ? source.countedSince : null,
        statisticsOff: installed.filter(({ statistics }) => !statistics).length,
      };
    },
    async system() {
      const [{ installed: stores, posthog: _, ...rest }, found] = await Promise.all([background(), everyProblem()]);
      const unreachable = found.filter(({ kind }) => kind === 'shopify-unreachable');
      return {
        ...rest,
        shopify: { stores, unreachable: unreachable.length, since: unreachable[0]?.since ?? null },
      };
    },
    changeContext,
    async apply(change, version, by, reason) {
      const before = await changeContext(change);
      if (before?.version !== version) return 'changed-meanwhile';
      const written = await source.write(change, before.seen, by, reason);
      if (written === 'changed-meanwhile') {
        // The page shows what it is now.
        for (const each of forget) each();
        return written;
      }
      return { saved: written === 'unchanged' ? null : written.id };
    },
    saved: (ids) => source.changes({ ids, atMost: ids.length }),
  };
}
