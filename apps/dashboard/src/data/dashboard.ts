import { DAY } from '../lib/format.ts';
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
  type Change,
  type Crashes,
  type DashboardData,
  type DataOverview,
  FEATURES,
  type FeatureId,
  type FeatureUse,
  type FoundStore,
  type KnownPlan,
  type LoggedChange,
  type Plan,
  type Problem,
  STORE_FILTERS,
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
  testStores: readonly string[];
};
export type FoundProblem = Omit<Problem, 'test'>;
/** What a change is about, as the page showed it. Only what fits the change matters. */
export type Seen = {
  audience: Audience;
  exception: StoredException | null;
  test: boolean;
  statistics: boolean;
  problem: FoundProblem | null;
};
/** The plain facts and the writing. Which of them the screens show, and what they mean, is decided here. */
export interface Source {
  now(): Date;
  stores(): Promise<readonly StoreFacts[]>;
  /** Stores with this in their address: merchants first, then test stores, then who left. */
  find(part: string, atMost: number): Promise<readonly Omit<FoundStore, 'problems'>[]>;
  switches(): Promise<Switches>;
  products(storeId: string): Promise<StoreDetail['products']>;
  problems(): Promise<readonly FoundProblem[]>;
  requests(): Promise<Pick<DataOverview, 'requests' | 'posthog'>>;
  background(): Promise<Omit<SystemOverview, 'shopify'> & { installed: number }>;
  crashes(): Promise<Crashes>;
  knownCrashes(): Crashes;
  /** Every one there ever was, also of erased stores. */
  installations(): Promise<readonly Installation[]>;
  /** The first UTC day that PostHog has numbers of. */
  countedSince: string;
  /** From one UTC day until another. */
  designerUse(period: { from: string; until: string }): Promise<DesignerUse>;
  /** Newest first. */
  changes(about: { store?: string; id?: string; atMost: number }): Promise<LoggedChange[]>;
  /** Changes it and logs it in one transaction, which also checks that it is still as `seen`. */
  write(
    change: Change,
    seen: Seen,
    by: string,
    reason: string | null,
  ): Promise<{ id: string } | 'unchanged' | 'changed-meanwhile'>;
}

const PAGE_SIZE = 20;
/** Free and Standard have none of the features that can be switched. */
const paidFor = (plan: Plan) => plan === 'pro';
const planLimit = (plan: Plan | undefined): number | null | undefined =>
  plan === 'free' ? 1 : plan === undefined || plan === 'none' ? undefined : null;

/** Says what `grantedAccess` in the application package decides, and why. A test compares the two. */
export function resolveFeature(
  store: { plan: KnownPlan | null; test: boolean },
  { audiences, exceptions }: Pick<Switches, 'audiences' | 'exceptions'>,
  feature: FeatureId,
  now: Date,
): StoreFeature {
  const stored = exceptions.find(({ name }) => name === feature);
  const exception = stored && { on: stored.allowed, until: stored.endsAt, ended: hasEnded(stored, now) };
  const plan = store.plan?.plan;
  const answer = (on: boolean | null, why: StoreFeature['why']): StoreFeature => ({
    feature,
    on,
    why,
    exception: exception ?? null,
  });
  if (plan === 'none') return answer(false, 'no-plan');
  if (exception && !exception.ended) return answer(exception.on, 'exception');
  if (plan && paidFor(plan)) return answer(true, 'plan');
  const audience = audiences[feature];
  if (audience === 'everyone') return answer(true, 'everyone');
  if (audience === 'test_stores' && store.test) return answer(true, 'test_stores');
  return answer(plan ? false : null, 'plan');
}
const hasEnded = ({ endsAt }: StoredException, now: Date) => endsAt !== null && Date.parse(endsAt) <= now.getTime();
const reference = ({ id, domain }: StoreRef): StoreRef => ({ id, domain });

/** What a column shows, smallest first; names decide between equals. */
const PLAN_ORDER = ['pro', 'standard', 'free', 'none'];
const sorts: Record<StoreSort, (store: StoreSummary) => number | string> = {
  status: (store) => (store.problems ? 0 : store.uninstalledAt ? 3 : store.liveProducts ? 2 : 1),
  name: ({ domain }) => domain,
  plan: ({ plan }) => (plan ? PLAN_ORDER.indexOf(plan.plan) : PLAN_ORDER.length),
  products: ({ liveProducts }) => -liveProducts,
  orders: ({ ordersLast30Days }) => -ordersLast30Days,
  'last-order': ({ lastOrderAt }) => (lastOrderAt ? -Date.parse(lastOrderAt) : 0),
  installed: ({ installedAt, uninstalledAt }) => -Date.parse(uninstalledAt ?? installedAt),
};
function compareStores(sort: StoreSort, reverse: boolean) {
  const key = sorts[sort];
  return (a: StoreSummary, b: StoreSummary) => {
    const [one, other] = [key(a), key(b)];
    return (one < other ? -1 : one > other ? 1 : 0) * (reverse ? -1 : 1) || a.domain.localeCompare(b.domain);
  };
}

type Store = StoreFacts & { test: boolean; exceptions: StoredException[] };

export function createDashboard(source: Source): DashboardData {
  const { now } = source;
  // One request asks for the same facts several times: the menu, the page, and what is saved.
  const forget: (() => void)[] = [];
  const once = <Facts>(read: () => Promise<Facts>) => {
    let found: Promise<Facts> | undefined;
    forget.push(() => {
      found = undefined;
    });
    return () => (found ??= read());
  };
  const switches = once(source.switches);
  const stores = once(async (): Promise<Store[]> => {
    const [found, { testStores, exceptions }] = await Promise.all([source.stores(), switches()]);
    return found.map((store) => ({
      ...store,
      test: testStores.includes(store.id),
      exceptions: exceptions.filter(({ storeId }) => storeId === store.id),
    }));
  });
  const problems = once(async (): Promise<Problem[]> => {
    const [found, { testStores }] = await Promise.all([source.problems(), switches()]);
    return found
      .map((problem) => ({ ...problem, test: problem.store !== null && testStores.includes(problem.store.id) }))
      .sort((a, b) => a.since.localeCompare(b.since));
  });
  const installed = async () => (await stores()).filter(({ uninstalledAt }) => uninstalledAt === null);

  const problemKinds = once(async () => {
    const kinds = new Map<string, Set<string>>();
    for (const { store, kind, needsUs } of await problems())
      if (store && needsUs) kinds.set(store.id, (kinds.get(store.id) ?? new Set()).add(kind));
    return kinds;
  });
  const summaries = once(async () => {
    const kinds = await problemKinds();
    return new Map(
      (await stores()).map((store): [string, StoreSummary] => [
        store.id,
        {
          ...reference(store),
          test: store.test,
          installedAt: store.installedAt,
          uninstalledAt: store.uninstalledAt,
          plan: store.plan,
          liveProducts: store.liveProducts,
          ordersLast30Days: store.orders.last30Days,
          lastOrderAt: store.orders.lastAt,
          problems: kinds.get(store.id)?.size ?? 0,
        },
      ]),
    );
  });
  const setup = (store: Store): StoreDetail['setup'] => [
    { step: 'product', done: store.liveProducts > 0 },
    { step: 'theme', done: store.ticked.includes('storefront') },
    { step: 'test', done: store.orders.total > 0 || store.ticked.includes('test') },
    { step: 'order-card', done: store.ticked.includes('order-card') },
  ];
  const limitException = (store: Store) => {
    const stored = store.exceptions.find(({ name }) => name === PRODUCTS);
    return stored ? { limit: stored.places, until: stored.endsAt, ended: hasEnded(stored, now()) } : null;
  };
  async function detail(id: string): Promise<StoreDetail | null> {
    const store = (await stores()).find((one) => one.id === id);
    const summary = (await summaries()).get(id);
    if (!store || !summary) return null;
    const { audiences } = await switches();
    const limit = limitException(store);
    return {
      ...summary,
      setup: setup(store),
      features: FEATURES.map((feature) =>
        resolveFeature(store, { audiences, exceptions: store.exceptions }, feature, now()),
      ),
      productLimit: { limit: limit && !limit.ended ? limit.limit : planLimit(store.plan?.plan), exception: limit },
      products: await source.products(id),
      orders: { last30Days: store.orders.last30Days, total: store.orders.total, days: store.orders.days },
      statistics: store.statistics,
      openProblems: (await problems()).filter((problem) => problem.store?.id === id),
      changes: await source.changes({ store: id, atMost: 50 }),
    };
  }
  async function use(feature: FeatureId): Promise<FeatureUse> {
    const { audiences } = await switches();
    const has = { plan: 0, everyone: 0, exception: 0, unknown: 0 };
    let testStores = 0;
    const exceptions: FeatureUse['exceptions'] = [];
    for (const store of await installed()) {
      const { on, why, exception } = resolveFeature(store, { audiences, exceptions: store.exceptions }, feature, now());
      if (store.test) testStores += on ? 1 : 0;
      else if (on === null) has.unknown++;
      else if (on && why !== 'no-plan' && why !== 'test_stores') has[why]++;
      if (exception) exceptions.push({ store: reference(store), exception });
    }
    return { feature, audience: audiences[feature] ?? 'plan', has, testStores, exceptions };
  }
  async function effect(feature: FeatureId, to: Audience) {
    const { audiences } = await switches();
    const total = { gain: 0, lose: 0, unknown: 0, testStores: 0 };
    for (const store of await installed()) {
      const { exceptions } = store;
      const before = resolveFeature(store, { audiences, exceptions }, feature, now()).on;
      const after = resolveFeature(
        store,
        { audiences: { ...audiences, [feature]: to }, exceptions },
        feature,
        now(),
      ).on;
      if (before === after) continue;
      if (before === null || after === null) total.unknown++;
      else {
        total[after ? 'gain' : 'lose']++;
        if (store.test) total.testStores++;
      }
    }
    return total;
  }
  const filters: Record<StoreFilter, (store: StoreSummary) => boolean> = {
    installed: ({ uninstalledAt }) => uninstalledAt === null,
    attention: (store) => store.problems > 0,
    new: ({ uninstalledAt, installedAt }) =>
      uninstalledAt === null && Date.parse(installedAt) > now().getTime() - 7 * DAY,
    'no-product': ({ uninstalledAt, liveProducts }) => uninstalledAt === null && liveProducts === 0,
    test: ({ test }) => test,
    uninstalled: ({ uninstalledAt }) => uninstalledAt !== null,
  };
  const listed = (name: StoreFilter) => (store: StoreSummary) =>
    filters[name](store) && store.test === (name === 'test');
  async function changeContext(change: Change) {
    const problem =
      'problemId' in change ? ((await problems()).find(({ id }) => id === change.problemId) ?? undefined) : null;
    const store = 'storeId' in change ? ((await detail(change.storeId)) ?? undefined) : null;
    if (problem === undefined || store === undefined) return null;
    // An erased store has nothing left to change.
    if (problem && !problem.store) return null;
    const audience = change.action === 'audience';
    const { audiences, exceptions } = await switches();
    const name = change.action === 'products' ? PRODUCTS : change.action === 'feature' ? change.feature : null;
    const seen: Seen = {
      audience: (audience && audiences[change.feature]) || 'plan',
      exception: exceptions.find((one) => one.storeId === store?.id && one.name === name) ?? null,
      test: store?.test ?? false,
      statistics: store?.statistics ?? false,
      problem,
    };
    return {
      seen,
      store,
      problem,
      feature: audience ? await use(change.feature) : null,
      effect: audience ? await effect(change.feature, change.to) : null,
      version: JSON.stringify(
        store
          ? [
              store.features.map(({ exception }) => exception),
              store.productLimit.exception,
              store.test,
              store.statistics,
            ]
          : [seen.audience, problem?.since],
      ),
    };
  }
  return {
    now,
    async overview() {
      const own = await stores();
      const counted = own.filter(({ test, uninstalledAt }) => !test && uninstalledAt === null);
      const known = await summaries();
      const sum = (one: (orders: StoreFacts['orders']) => number) =>
        own.reduce((total, { test, orders }) => total + (test ? 0 : one(orders)), 0);
      return {
        problems: (await problems()).filter(({ test }) => !test),
        newStores: counted
          .flatMap((store) => {
            const summary = known.get(store.id);
            return summary && filters.new(summary)
              ? [{ ...summary, stepsDone: setup(store).filter(({ done }) => done).length }]
              : [];
          })
          .sort((a, b) => b.installedAt.localeCompare(a.installedAt)),
        counts: {
          installed: counted.length,
          live: counted.filter(({ liveProducts }) => liveProducts > 0).length,
          left: own.filter(({ test, uninstalledAt }) => !test && uninstalledAt !== null).length,
          selling: counted.filter(({ orders }) => orders.last30Days > 0).length,
          ordersLastDay: sum(({ lastDay }) => lastDay),
          ordersDayBefore: sum(({ dayBefore }) => dayBefore),
        },
        orderDays: Array.from({ length: 30 }, (_, day) => sum(({ days }) => days[day] ?? 0)),
        plans: counted.reduce(
          (total, { plan }) => {
            total[plan?.plan ?? 'unknown']++;
            return total;
          },
          { none: 0, free: 0, standard: 0, pro: 0, unknown: 0 },
        ),
        testStores: own.filter(({ test, uninstalledAt }) => test && uninstalledAt === null).length,
        changes: await source.changes({ atMost: 5 }),
      };
    },
    async stores({ search, filter, page, sort, reverse }) {
      const term = search.trim().toLowerCase();
      const matching = [...(await summaries()).values()].filter(({ domain }) => domain.includes(term));
      const found = matching.filter(listed(filter)).sort(compareStores(sort, reverse));
      const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
      const shown = Math.min(Math.max(1, page), pages);
      return {
        stores: found.slice((shown - 1) * PAGE_SIZE, shown * PAGE_SIZE),
        total: found.length,
        pages,
        page: shown,
        counts: Object.fromEntries(STORE_FILTERS.map((name) => [name, matching.filter(listed(name)).length])) as Record<
          StoreFilter,
          number
        >,
      };
    },
    store: detail,
    async find(search) {
      const [found, kinds] = await Promise.all([source.find(search.trim().toLowerCase(), 6), problemKinds()]);
      return found.map((store) => ({ ...store, problems: kinds.get(store.id)?.size ?? 0 }));
    },
    async findStore(domain) {
      const found = (await stores()).find((store) => store.domain === domain);
      return found ? reference(found) : null;
    },
    async features() {
      const all = await installed();
      return {
        features: await Promise.all(FEATURES.map(use)),
        productLimits: all.flatMap((store) => {
          const exception = limitException(store);
          return exception ? [{ store: reference(store), exception }] : [];
        }),
        testStores: all.filter(({ test }) => test).map(reference),
      };
    },
    problems,
    async handled() {
      const latest = await source.changes({ atMost: 200 });
      return latest.filter(({ change }) => change.action === 'handled' || change.action === 'retry').slice(0, 50);
    },
    async data() {
      const [requests, found, all] = await Promise.all([source.requests(), problems(), installed()]);
      return {
        ...requests,
        problems: found.filter(({ kind }) => kind === 'erasure-held'),
        statisticsOff: all.filter(({ statistics }) => !statistics).map(reference),
      };
    },
    crashes: source.crashes,
    knownCrashes: source.knownCrashes,
    async analytics(period, test) {
      const days = usePeriod(now(), period, source.countedSince);
      const [all, { testStores }, installations, use] = await Promise.all([
        stores(),
        switches(),
        source.installations(),
        days.from < days.until ? source.designerUse(days) : ({ state: 'read', stores: [] } as const),
      ]);
      const ours = all.filter((store) => store.test === test);
      const here = ours.filter(({ uninstalledAt }) => uninstalledAt === null);
      const { newStores, ...counts } = countStores(installations, testStores, { now: now(), period, test });
      const isNew = new Set(newStores.map(({ id }) => id));
      return {
        known: ours.length,
        ever: ours.length > 0 || (!test && installations.some(({ erased }) => erased)),
        installed: here.length,
        testStores: all.filter((store) => store.test && store.uninstalledAt === null).length,
        stores: counts,
        started: {
          ...countStarted(ours.filter(({ id }) => isNew.has(id))),
          erased: newStores.filter(({ erased }) => erased).length,
        },
        stuck: stuckLongest(here, now()),
        shoppers: use.state === 'read' ? { state: 'read', ...countShoppers(use.stores, ours, days) } : use,
        countedSince: days.cut ? source.countedSince : null,
        statisticsOff: here.filter(({ statistics }) => !statistics).length,
      };
    },
    async system() {
      const [{ installed: stores, ...background }, found] = await Promise.all([source.background(), problems()]);
      const unreachable = found.filter(({ kind }) => kind === 'shopify-unreachable');
      return {
        ...background,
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
    async change(id) {
      return (await source.changes({ id, atMost: 1 }))[0] ?? null;
    },
  };
}
