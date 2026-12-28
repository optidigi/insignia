import {
  AUDIENCES,
  type Audience,
  type Change,
  type DashboardData,
  type DeletionRequest,
  FEATURES,
  type FeatureId,
  type KnownPlan,
  type LoggedChange,
  type Plan,
  type Problem,
  type ProblemKind,
  type ProductLimit,
  STORE_FILTERS,
  type StoreDetail,
  type StoreFeature,
  type StoreFilter,
  type StoreProduct,
  type StoreRef,
  type StoreSummary,
} from './types.ts';

/** Made-up stores, so that the screens can be judged before they read the database. Changes last until a restart. */
export const SAMPLES = {
  busy: 'Busy day',
  quiet: 'All fine',
  stopped: 'Work stopped',
  offline: 'No database',
} as const;
export type SampleName = keyof typeof SAMPLES;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PAGE_SIZE = 20;
const PAID: Record<FeatureId, readonly Plan[]> = {
  'logo-later': ['pro'],
  'copy-setup': ['pro'],
  'batch-tools': ['pro'],
};

type Store = StoreRef & {
  test: boolean;
  installedAt: number;
  uninstalledAt: number | null;
  plan: KnownPlan | null;
  steps: { theme: boolean; card: boolean };
  products: StoreProduct[];
  orders: { last30Days: number; total: number; lastAt: number | null };
  statistics: boolean;
  exceptions: Partial<Record<FeatureId, { on: boolean; until: string | null }>>;
  limit: { limit: number | null } | null;
};
type StoredProblem = Omit<Problem, 'store'> & { storeId: string | null };

const NAMES = [
  'atelier-vlinder', 'bakfiets-en-co', 'bergkamp-teamwear', 'blue-harbour-print', 'boomgaard-shirts', 'brass-and-thread',
  'canal-street-caps', 'copperline-goods', 'de-drukkerij-delft', 'dune-and-pine', 'ember-workshop', 'fabrik-nord',
  'fjord-outfitters', 'foxglove-studio', 'gouden-draad', 'granite-gym-wear', 'greenhouse-totes', 'halfpipe-supply',
  'harbor-lights-merch', 'heritage-stitchers', 'ink-and-ivory', 'juniper-kids', 'kaap-noord', 'kite-and-anchor',
  'lakeside-uniforms', 'lumen-events', 'maple-row-gifts', 'marnix-merchandise', 'midnight-press', 'moss-and-main',
  'nachtwerk-clothing', 'noorderlicht-textiel', 'northfield-schoolwear', 'oak-street-aprons', 'open-air-festival',
  'paper-plane-prints', 'polder-sports', 'quarry-climbing', 'red-door-embroidery', 'river-bend-breweries',
  'saffron-kitchenwear', 'sint-joris-scouting', 'slow-sunday', 'studio-zeeman', 'summit-crew', 'tall-ship-tees',
  'tinsmith-tools', 'tulip-lane', 'urban-allotment', 'van-dam-werkkleding', 'velvet-hour', 'wharf-nine', 'wild-orchard',
  'zomerkamp-shop',
]; // biome-ignore format: a list of names

const PRODUCTS = [
  'Heavyweight hoodie', 'Organic cotton tee', 'Canvas tote bag', 'Five-panel cap', 'Softshell jacket', 'Crew socks',
  'Enamel mug', 'Kids sweatshirt', 'Polo shirt', 'Work apron',
]; // biome-ignore format: a list of names

const LONG_NAME = 'the-original-amsterdam-workwear-and-promotional-clothing-store';
const LONG_PRODUCT =
  'Unisex heavyweight brushed-fleece zip hoodie with contrast drawcords and embroidered cuffs, sizes XS to 5XL (made to order)';

const iso = (time: number) => new Date(time).toISOString();

function products(count: number, index: number, now: number): StoreProduct[] {
  return Array.from({ length: count }, (_, at) => ({
    title: PRODUCTS[(at + index) % PRODUCTS.length] as string,
    state: at % 6 === 5 ? 'draft' : 'live',
    changedAt: iso(now - (at + 1) * ((index % 5) + 1) * 19 * HOUR),
  }));
}

function makeStores(now: number, count: number): Store[] {
  return NAMES.slice(0, count).map((name, index) => {
    const plan = (['free', 'pro', 'standard', 'free', 'pro', null, 'free', 'standard'] as const)[index % 8] ?? null;
    const age = index < 4 ? (index * 40 + 5) * HOUR : (index * 5 + 9) * DAY;
    const live = index < 4 ? index % 2 : index % 9 === 0 ? 0 : plan === 'free' || !plan ? 1 : (index % 12) + 2;
    const monthly = live ? ((index * 7) % 23) * (plan === 'pro' ? 4 : 1) : 0;
    return {
      id: `s${index + 1}`,
      domain: `${name}-sample.myshopify.com`,
      test: false,
      installedAt: now - age,
      uninstalledAt: null,
      plan: !plan
        ? null
        : index % 5 === 3
          ? { plan, from: 'quote', at: iso(now - (index % 9) * 11 * HOUR - HOUR) }
          : { plan, from: 'app', at: null },
      steps: { theme: live > 0 && index % 7 !== 2, card: index % 3 === 0 && live > 0 },
      products: products(live + (index % 9 === 0 && index > 3 ? 0 : index % 3), index, now).map((product, at) => ({
        ...product,
        state: at < live ? 'live' : 'draft',
      })),
      orders: {
        last30Days: monthly,
        total: Math.round(monthly * (age / DAY / 30 + 1)),
        lastAt: monthly ? now - ((index * 5) % 47) * HOUR - 20 * MINUTE : null,
      },
      statistics: true,
      exceptions: {},
      limit: null,
    };
  });
}

function build(sample: SampleName, now: number) {
  const stores = makeStores(now, sample === 'busy' ? NAMES.length : 9);
  const store = (name: string) => {
    const found = stores.find(({ domain }) => domain.startsWith(name));
    if (!found) throw new Error(`No sample store ${name}`);
    return found;
  };
  const testStores: Store[] = ['insignia-test-eu', 'insignia-test-us', 'insignia-demo'].map((name, index) => ({
    ...(stores[4 + index] as Store),
    id: `t${index + 1}`,
    domain: `${name}-sample.myshopify.com`,
    test: true,
    exceptions: {},
    installedAt: now - (90 - index * 20) * DAY,
    plan: { plan: 'free', from: 'app', at: null },
  }));
  stores.push(...testStores);
  const problems: StoredProblem[] = [];
  const audiences: Record<FeatureId, Audience> = { 'logo-later': 'plan', 'copy-setup': 'plan', 'batch-tools': 'plan' };
  const log: (Omit<LoggedChange, 'store'> & { storeId: string | null })[] = [];
  const requests: (Omit<DeletionRequest, 'store'> & { storeId: string | null })[] = [];
  const problem = (kind: ProblemKind, storeId: string | null, age: number, more: Partial<StoredProblem> = {}) => {
    problems.push({
      id: `p${problems.length + 1}`,
      kind,
      storeId,
      subject: null,
      since: iso(now - age),
      code: kind.toUpperCase().replaceAll('-', '_'),
      needsUs: true,
      retriesUntil: null,
      ...more,
    });
  };
  const logged = (age: number, by: string, storeId: string | null, change: Change, reason: string) =>
    log.push({ id: `c${log.length + 1}`, at: iso(now - age), by, storeId, change, subject: null, reason });
  const request = (
    kind: DeletionRequest['kind'],
    storeId: string | null,
    age: number,
    state: DeletionRequest['state'],
    orders: number | null = null,
  ) =>
    requests.push({
      id: `d${requests.length + 1}`,
      kind,
      storeId,
      askedAt: iso(now - age),
      state,
      finishedAt: state === 'done' ? iso(now - age + 3 * HOUR) : null,
      orders,
    });

  const caps = store('canal-street-caps');
  caps.plan = { plan: 'free', from: 'app', at: null };
  caps.exceptions['logo-later'] = { on: true, until: iso(now + 24 * DAY) };
  logged(
    6 * DAY,
    'shamil@example.com',
    caps.id,
    { action: 'feature', storeId: caps.id, feature: 'logo-later', to: 'on', until: iso(now + 24 * DAY) },
    'Wants to try it before moving to Pro',
  );
  request('shopper', store('brass-and-thread').id, 9 * DAY, 'done', 2);
  request('store', null, 34 * DAY, 'done');

  if (sample === 'busy') {
    const long = store('atelier-vlinder');
    long.domain = `${LONG_NAME}-x.myshopify.com`;
    long.installedAt = now - 75 * DAY;
    long.plan = { plan: 'pro', from: 'app', at: null };
    long.products = products(38, 0, now);
    long.products[0] = { title: LONG_PRODUCT, state: 'stopped', changedAt: iso(now - 95 * MINUTE) };
    long.products[1] = { title: 'Rain poncho', state: 'deleted', changedAt: iso(now - 2 * DAY) };
    long.orders = { last30Days: 212, total: 618, lastAt: now - 6 * MINUTE };
    long.steps = { theme: true, card: true };

    const maple = store('maple-row-gifts');
    maple.plan = { plan: 'free', from: 'app', at: null };
    maple.products = products(1, 3, now);
    maple.exceptions['batch-tools'] = { on: true, until: iso(now - 3 * DAY) };
    const nacht = store('nachtwerk-clothing');
    nacht.exceptions['copy-setup'] = { on: false, until: null };
    nacht.plan = { plan: 'pro', from: 'app', at: null };
    const polder = store('polder-sports');
    polder.plan = { plan: 'free', from: 'app', at: null };
    polder.limit = { limit: 5 };
    polder.products = products(5, 8, now);
    const quarry = store('quarry-climbing');
    quarry.statistics = false;
    quarry.plan = null;
    const ended = store('gouden-draad');
    ended.plan = { plan: 'none', from: 'app', at: null };
    audiences['copy-setup'] = 'test-stores';

    for (const [name, days] of [
      ['urban-allotment', 1],
      ['velvet-hour', 12],
      ['wharf-nine', 60],
    ] as const) {
      const gone = store(name);
      gone.uninstalledAt = now - days * DAY;
      gone.products = gone.products.map((product) => ({
        ...product,
        changedAt: iso(Date.parse(product.changedAt) - days * DAY),
      }));
      if (gone.orders.lastAt) gone.orders.lastAt -= days * DAY;
      if (days >= 30) gone.orders.last30Days = 0;
    }

    problem('order-unmatched', long.id, 50 * MINUTE, { subject: '#10482', code: 'ORDER_LINE_MISMATCH' });
    problem('order-unmatched', long.id, 5 * HOUR, { subject: '#10467', code: 'ORDER_LINE_MISMATCH' });
    problem('order-unmatched', long.id, 26 * HOUR, { subject: null, code: 'INCOMPLETE_AUTHORIZATION_SET' });
    problem('order-changed', store('fjord-outfitters').id, 3 * HOUR, {
      subject: '#2291',
      code: 'UNSUPPORTED_ORDER_EDIT',
    });
    problem('order-unread', store('kaap-noord').id, 8 * DAY, {
      subject: 'Shopify ID 6120934415',
      code: 'incomplete_order',
    });
    problem('order-unread', store('summit-crew').id, 5 * HOUR, {
      subject: 'Shopify ID 6121770382',
      code: 'provider_order_error',
      needsUs: false,
      retriesUntil: iso(now + 7 * DAY - 5 * HOUR),
    });
    problem('publish-stopped', long.id, 95 * MINUTE, { subject: LONG_PRODUCT, code: 'policy-written' });
    problem('publish-conflict', store('ember-workshop').id, 2 * DAY, {
      subject: 'Work apron',
      code: 'publication-field-conflict',
    });
    problem('connection-lost', store('halfpipe-supply').id, 3 * DAY, { code: 'reauth-required' });
    problem('email-uncertain', store('ink-and-ivory').id, 20 * HOUR, { subject: '#884', code: 'UNCERTAIN' });
    problem('file-cleanup', store('lumen-events').id, 4 * DAY, { subject: '3 files', code: 'STORAGE_UNAVAILABLE' });
    problem('erasure-held', store('wharf-nine').id, 11 * DAY, { code: 'SHOP_ERASURE_BLOCKED' });
    for (const other of stores.filter(({ uninstalledAt }) => !uninstalledAt).slice(10, 33))
      problem('shopify-unreachable', other.id, 25 * MINUTE, { code: 'PURCHASE_DISCOVERY_UNAVAILABLE', needsUs: false });

    const partner = 'partner@example.com';
    const shamil = 'shamil@example.com';
    logged(
      2 * HOUR,
      shamil,
      quarry.id,
      { action: 'statistics', storeId: quarry.id, to: 'off', erase: true },
      'A staff member objected by email',
    );
    logged(
      DAY,
      partner,
      null,
      { action: 'audience', feature: 'copy-setup', to: 'test-stores' },
      'Trying it on Free first',
    );
    logged(
      4 * DAY,
      partner,
      polder.id,
      { action: 'products', storeId: polder.id, to: 5 },
      'Agreed for their club season',
    );
    logged(
      9 * DAY,
      shamil,
      nacht.id,
      { action: 'feature', storeId: nacht.id, feature: 'copy-setup', to: 'off', until: null },
      'Copies kept failing, looking into it',
    );
    logged(
      17 * DAY,
      shamil,
      maple.id,
      { action: 'feature', storeId: maple.id, feature: 'batch-tools', to: 'on', until: iso(now - 3 * DAY) },
      'Two weeks to try it',
    );

    request('store', store('wharf-nine').id, 11 * DAY, 'held');
    request('store', store('urban-allotment').id, 2 * HOUR, 'running');
    request('shopper', long.id, 3 * HOUR, 'waiting', 4);
    request('copy', store('tinsmith-tools').id, 2 * DAY, 'done', 1);
    request('store', null, 8 * DAY, 'done');
  }
  return { stores, problems, audiences, log, requests };
}

function planLimit(plan: Plan | undefined): number | null | undefined {
  return plan === 'free' ? 1 : plan === undefined || plan === 'none' ? undefined : null;
}

export function createSampleData(sample: SampleName, clock: () => Date = () => new Date()): DashboardData {
  if (sample === 'offline')
    return new Proxy({} as DashboardData, {
      get: () => () => {
        throw new Error('Sample: the database does not answer');
      },
    });
  const started = clock().getTime();
  const state = build(sample, started);
  const reference = (id: string | null): StoreRef | null => {
    const found = state.stores.find((store) => store.id === id);
    return found ? { id: found.id, domain: found.domain } : null;
  };
  const time = () => clock().getTime();
  const installed = () => state.stores.filter(({ uninstalledAt }) => uninstalledAt === null);

  /** The store's exception, then the feature's setting, then the plan. Without an active plan nobody gets anything. */
  function resolve(store: Store, feature: FeatureId, audience = state.audiences[feature]): StoreFeature {
    const stored = store.exceptions[feature];
    const ended = stored?.until ? Date.parse(stored.until) <= time() : false;
    const exception = stored ? { ...stored, ended } : null;
    const plan = store.plan?.plan;
    const answer = (on: boolean | null, why: StoreFeature['why']): StoreFeature => ({ feature, on, why, exception });
    if (plan === 'none') return answer(false, 'no-plan');
    if (exception && !ended) return answer(exception.on, 'exception');
    if (audience === 'everyone') return answer(true, 'everyone');
    if (audience === 'test-stores' && store.test) return answer(true, 'test-store');
    return answer(plan ? PAID[feature].includes(plan) : null, 'plan');
  }
  const limitOf = (store: Store): ProductLimit => ({
    limit: store.limit ? store.limit.limit : planLimit(store.plan?.plan),
    exception: store.limit,
  });
  const allProblems = (): Problem[] =>
    state.problems
      .map(({ storeId, ...problem }) => ({ ...problem, store: reference(storeId) }))
      .sort((a, b) => a.since.localeCompare(b.since));
  const allChanges = (): LoggedChange[] =>
    state.log
      .map(({ storeId, ...entry }) => ({ ...entry, store: reference(storeId) }))
      .sort((a, b) => b.at.localeCompare(a.at));
  const summary = (store: Store): StoreSummary => ({
    id: store.id,
    domain: store.domain,
    test: store.test,
    installedAt: iso(store.installedAt),
    uninstalledAt: store.uninstalledAt === null ? null : iso(store.uninstalledAt),
    plan: store.plan,
    liveProducts: store.products.filter(({ state: at }) => at === 'live').length,
    lastOrderAt: store.orders.lastAt === null ? null : iso(store.orders.lastAt),
    problems: new Set(state.problems.filter((one) => one.storeId === store.id && one.needsUs).map(({ kind }) => kind))
      .size,
  });
  const setup = (store: Store): StoreDetail['setup'] => [
    { step: 'product', done: summary(store).liveProducts > 0 },
    { step: 'theme', done: store.steps.theme },
    { step: 'test', done: store.orders.total > 0 },
    { step: 'order-card', done: store.steps.card },
  ];
  const detail = (store: Store): StoreDetail => ({
    ...summary(store),
    setup: setup(store),
    features: FEATURES.map((feature) => resolve(store, feature)),
    productLimit: limitOf(store),
    products: {
      total: store.products.length,
      newest: [...store.products].sort((a, b) => b.changedAt.localeCompare(a.changedAt)).slice(0, 8),
    },
    orders: { last30Days: store.orders.last30Days, total: store.orders.total },
    statistics: store.statistics,
    openProblems: allProblems().filter((problem) => problem.store?.id === store.id),
    changes: allChanges().filter((entry) => entry.store?.id === store.id),
  });
  const use = (feature: FeatureId) => {
    const has = { plan: 0, testStores: 0, everyone: 0, exception: 0, unknown: 0 };
    for (const store of installed()) {
      const { on, why } = resolve(store, feature);
      if (on === null) has.unknown++;
      else if (on && why === 'plan') has.plan++;
      else if (on && why === 'test-store') has.testStores++;
      else if (on && why === 'everyone') has.everyone++;
      else if (on && why === 'exception') has.exception++;
    }
    return {
      feature,
      audience: state.audiences[feature],
      has,
      exceptions: installed().flatMap((store) => {
        const { exception } = resolve(store, feature);
        return exception ? [{ store: { id: store.id, domain: store.domain }, exception }] : [];
      }),
    };
  };
  const filters: Record<StoreFilter, (store: Store) => boolean> = {
    installed: (store) => store.uninstalledAt === null,
    attention: (store) => summary(store).problems > 0,
    new: (store) => store.uninstalledAt === null && store.installedAt > time() - 7 * DAY,
    'no-product': (store) => store.uninstalledAt === null && summary(store).liveProducts === 0,
    test: (store) => store.test,
    uninstalled: (store) => store.uninstalledAt !== null,
  };
  async function context(change: Change) {
    const problem =
      change.action === 'retry' || change.action === 'handled'
        ? allProblems().find(({ id }) => id === change.problemId)
        : null;
    if (problem === undefined) return null;
    const found = 'storeId' in change ? state.stores.find(({ id }) => id === change.storeId) : null;
    if (found === undefined) return null;
    const feature = change.action === 'audience' ? use(change.feature) : null;
    let effect = null;
    if (change.action === 'audience') {
      effect = { gain: 0, lose: 0, unknown: 0 };
      for (const store of installed()) {
        const before = resolve(store, change.feature).on;
        const after = resolve(store, change.feature, change.to).on;
        if (before === after) continue;
        if (before === null || after === null) effect.unknown++;
        else effect[after ? 'gain' : 'lose']++;
      }
    }
    return {
      store: found ? detail(found) : null,
      problem,
      feature,
      effect,
      version: JSON.stringify([found?.exceptions, found?.limit, found?.test, found?.statistics, feature?.audience]),
    };
  }
  return {
    now: clock,
    async overview() {
      const all = installed();
      return {
        problems: allProblems(),
        newStores: all
          .filter(filters.new)
          .sort((a, b) => b.installedAt - a.installedAt)
          .map((store) => ({ ...summary(store), stepsDone: setup(store).filter(({ done }) => done).length })),
        counts: {
          installed: all.length,
          selling: all.filter((store) => store.orders.last30Days > 0).length,
          ordersLastDay: sample === 'busy' ? 64 : 11,
          ordersDayBefore: sample === 'busy' ? 58 : 9,
        },
        changes: allChanges().slice(0, 4),
      };
    },
    async stores({ search, filter, page }) {
      const term = search.trim().toLowerCase();
      const matching = state.stores.filter((store) => store.domain.includes(term));
      const found = matching.filter(filters[filter]).sort((a, b) => a.domain.localeCompare(b.domain));
      const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
      const shown = Math.min(Math.max(1, page), pages);
      return {
        stores: found.slice((shown - 1) * PAGE_SIZE, shown * PAGE_SIZE).map(summary),
        total: found.length,
        pages,
        page: shown,
        counts: Object.fromEntries(
          STORE_FILTERS.map((name) => [name, matching.filter(filters[name]).length]),
        ) as Record<StoreFilter, number>,
      };
    },
    async store(id) {
      const found = state.stores.find((store) => store.id === id);
      return found ? detail(found) : null;
    },
    async findStore(domain) {
      return reference(state.stores.find((store) => store.domain === domain)?.id ?? null);
    },
    async features() {
      return {
        features: FEATURES.map(use),
        productLimits: installed().flatMap((store) =>
          store.limit ? [{ store: { id: store.id, domain: store.domain }, limit: store.limit.limit }] : [],
        ),
        testStores: installed()
          .filter(({ test }) => test)
          .map(({ id, domain }) => ({ id, domain })),
      };
    },
    async problems() {
      return allProblems();
    },
    async data() {
      return {
        requests: state.requests
          .map(({ storeId, ...request }) => ({ ...request, store: reference(storeId) }))
          .sort((a, b) => b.askedAt.localeCompare(a.askedAt)),
        posthog: sample === 'busy' ? { waiting: 1, oldestAt: iso(started - 8 * DAY) } : { waiting: 0, oldestAt: null },
        problems: allProblems().filter(({ kind }) => kind === 'erasure-held' || kind === 'deletion-overdue'),
        statisticsOff: installed()
          .filter(({ statistics }) => !statistics)
          .map(({ id, domain }) => ({ id, domain })),
      };
    },
    async system() {
      const unreachable = state.problems.filter(({ kind }) => kind === 'shopify-unreachable');
      return {
        workerSeenAt: iso(sample === 'stopped' ? started - 41 * MINUTE : time() - 2 * MINUTE),
        shopify: { stores: installed().length, unreachable: unreachable.length, since: unreachable[0]?.since ?? null },
        waiting:
          sample === 'stopped'
            ? { count: 37, oldestAt: iso(started - 39 * MINUTE) }
            : sample === 'busy'
              ? { count: 4, oldestAt: iso(time() - 3 * MINUTE) }
              : { count: 0, oldestAt: null },
        overdue: 0,
        schema: { version: '20261228000300', pending: 0 },
        commit: '818b47cca',
      };
    },
    changeContext: context,
    async apply(change, version, by, reason) {
      const before = await context(change);
      if (before?.version !== version) return 'changed-meanwhile';
      const store = 'storeId' in change ? state.stores.find(({ id }) => id === change.storeId) : undefined;
      if (store && change.action === 'feature') {
        if (change.to === 'default') delete store.exceptions[change.feature];
        else store.exceptions[change.feature] = { on: change.to === 'on', until: change.until };
      }
      if (store && change.action === 'products')
        store.limit = change.to === 'default' ? null : { limit: change.to === 'unlimited' ? null : change.to };
      if (store && change.action === 'test-store') store.test = change.to === 'on';
      if (store && change.action === 'statistics') {
        store.statistics = false;
        if (store.plan?.from === 'app') store.plan = null;
      }
      if (change.action === 'audience' && AUDIENCES.includes(change.to)) state.audiences[change.feature] = change.to;
      if (change.action === 'retry' || change.action === 'handled')
        state.problems = state.problems.filter(({ id }) => id !== change.problemId);
      const entry = {
        id: `c${state.log.length + 1}`,
        at: iso(time()),
        by,
        storeId: store?.id ?? before.problem?.store?.id ?? null,
        change,
        subject: before.problem?.subject ?? null,
        reason,
      };
      state.log.push(entry);
      const { storeId, ...rest } = entry;
      return { ...rest, store: reference(storeId) };
    },
    async change(id) {
      return allChanges().find((entry) => entry.id === id) ?? null;
    },
  };
}
