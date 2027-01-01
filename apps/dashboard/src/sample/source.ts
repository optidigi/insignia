import { isChanged, type SwitchEvent, storeOutcome } from '@insignia/application';
import { type ConfigRejectionCode, UNINSTALL_REASONS, type UninstallReason } from '@insignia/contracts';
import {
  browserErrorReport,
  type ErrorReport,
  exceptionProperties,
  loggedErrorReport,
} from '@insignia/observability/error-report';
import {
  type FoundCrashes,
  PRODUCTS,
  type Reported,
  type Source,
  type StoredException,
  type StoreFacts,
} from '../data/dashboard.ts';
import type { StoreGroup } from '../data/filter.ts';
import type { ErasedStore } from '../data/numbers.ts';
import type {
  Audience,
  Change,
  DeletionRequest,
  FeatureId,
  KnownPlan,
  LoggedChange,
  Plan,
  PlanChange,
  Problem,
  ProblemKind,
  Refusals,
  StoreProduct,
  StoreRef,
} from '../data/types.ts';
import { addDays, utcDay } from '../lib/days.ts';
import { toldTo } from '../lib/messages.ts';
import type { View } from '../lib/view.ts';
import { askedSince, storeEventsUrl } from '../live/posthog.ts';
import { sampleFeatureUse, sampleUse } from './use.ts';
import { sampleWebsite } from './website.ts';

/** Made-up stores, so that the screens can be judged before they read the database. Changes last until a restart. */
export const SAMPLES = {
  busy: 'Busy day',
  quiet: 'All fine',
  crashes: 'Fine, with bugs',
  launch: 'No stores yet',
  one: 'One store',
  many: '1,000 stores',
  stopped: 'Work stopped',
  offline: 'No database',
} as const;
export type SampleName = keyof typeof SAMPLES;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Orders in the last 30 days, and in the 30 before those. */
type Sales = { now: number; before: number; lastAt: number };
type Store = StoreRef & {
  markedTest: boolean;
  developmentStore: boolean;
  installedAt: number;
  uninstalledAt: number | null;
  plan: KnownPlan | null;
  stopsAt: number | null;
  reason: UninstallReason | null;
  steps: { theme: boolean; card: boolean };
  products: StoreProduct[];
  /** Null: it never sold. */
  sales: Sales | null;
  /** When it came back. */
  firstInstalledAt?: number;
  statistics: boolean;
  exceptions: Omit<StoredException, 'storeId'>[];
};
type StoredProblem = Omit<Problem, 'store' | 'test'> & { storeId: string | null };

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

const TITLES = [
  'Heavyweight hoodie', 'Organic cotton tee', 'Canvas tote bag', 'Five-panel cap', 'Softshell jacket', 'Crew socks',
  'Enamel mug', 'Kids sweatshirt', 'Polo shirt', 'Work apron',
]; // biome-ignore format: a list of names

/** The first three are in every situation. */
const BULK = ['de-drukkerij-delft', 'canal-street-caps', 'bergkamp-teamwear', 'heritage-stitchers', 'ember-workshop'];
const LONG_NAME = 'the-original-amsterdam-workwear-and-promotional-clothing-store';
const LONG_PRODUCT =
  'Unisex heavyweight brushed-fleece zip hoodie with contrast drawcords and embroidered cuffs, sizes XS to 5XL (made to order)';

/** Days between installing and the first order. */
const WAITS = [6, 2, 4, 1, 9, 3, 12, 5, 21, 8, 4, 14, 7, 3, 6, 11, 2, 18, 5, 10, 4, 27, 8, 3, 41, 6, 9, 34];

const iso = (time: number) => new Date(time).toISOString();
const seen = (plan: Plan, time: number, paid = plan === 'standard' || plan === 'pro'): KnownPlan => ({
  plan,
  at: iso(time),
  paid,
});
const only = (name: FeatureId, allowed: boolean, until: number | null): Omit<StoredException, 'storeId'> => ({
  name,
  allowed,
  places: null,
  endsAt: until === null ? null : iso(until),
});

/** Spreads its orders over its whole life, at least 180 days, and today: weekly quiet days, nothing before its first order or after its last. */
function spread({ sales, installedAt }: Store, now: number, seed: number): StoreFacts['orders'] {
  if (!sales) return { total: 0, firstAt: null, lastAt: null, perDay: {} };
  const perDay: { [day: string]: number } = {};
  const today = Math.floor(now / DAY);
  const last = Math.floor(sales.lastAt / DAY);
  const came = Math.floor(installedAt / DAY);
  const first = came + Math.min(WAITS[seed % WAITS.length] ?? 0, Math.floor((last - came) / 3));
  const blocks = Math.max(6, Math.ceil((today - first) / 30));
  for (let block = 0; block < blocks; block++) {
    const total = block === 0 ? sales.now : Math.round(sales.before * 0.92 ** (block - 1));
    const days = Array.from({ length: 30 }, (_, at) => today - 30 * (block + 1) + at);
    const weights = days.map((day) =>
      day < first || day > last ? 0 : (1 + ((day * 7 + seed * 5) % 6) / 4) * ([2, 3].includes(day % 7) ? 0.45 : 1),
    );
    const all = weights.reduce((sum, weight) => sum + weight, 0);
    let [given, passed] = [0, 0];
    for (const [at, weight] of weights.entries()) {
      passed += weight;
      const here = Math.round((total * passed) / (all || 1)) - given;
      given += here;
      if (here) perDay[utcDay(new Date((days[at] ?? 0) * DAY))] = here;
    }
  }
  const lastDay = utcDay(new Date(sales.lastAt));
  perDay[lastDay] ||= 1;
  const firstDay = Object.keys(perDay).sort()[0] ?? lastDay;
  return {
    total: Object.values(perDay).reduce((sum, orders) => sum + orders, 0),
    firstAt: iso(Math.min(sales.lastAt, Math.max(installedAt, Date.parse(firstDay) + 12 * HOUR))),
    lastAt: iso(sales.lastAt),
    perDay,
  };
}

function products(count: number, index: number, now: number): StoreProduct[] {
  return Array.from({ length: count }, (_, at) => ({
    title: TITLES[(at + index) % TITLES.length] as string,
    state: at % 6 === 5 ? 'draft' : 'live',
    changedAt: iso(now - (at + 1) * ((index % 5) + 1) * 19 * HOUR),
  }));
}

function makeStores(now: number, count: number): Store[] {
  return Array.from({ length: count }, (_, index) => {
    const more = index >= NAMES.length;
    const name = `${NAMES[index % NAMES.length]}${more ? `-${Math.floor(index / NAMES.length) + 1}` : ''}`;
    const plan = (['free', 'pro', 'standard', 'free', 'pro', null, 'free', 'standard'] as const)[index % 8] ?? null;
    const age = index < 4 ? (index * 40 + 5) * HOUR : (more ? 1 + ((index * 37) % 720) : index * 3 - 3) * DAY;
    const gone = more && index % 9 === 4 ? Math.floor(age / 3) : null;
    const live = index < 4 ? index % 2 : index % 9 === 0 ? 0 : plan === 'free' || !plan ? 1 : (index % 12) + 2;
    const monthly = live ? ((index * 7) % 23) * (plan === 'pro' ? 4 : 1) : 0;
    const quiet = gone ?? 0;
    const lastAt = monthly ? Math.max(now - quiet - ((index * 5) % 47) * HOUR - 20 * MINUTE, now - age + HOUR) : null;
    return {
      id: `s${index + 1}`,
      domain: `${name}-sample.myshopify.com`,
      markedTest: false,
      developmentStore: false,
      installedAt: now - age,
      uninstalledAt: gone === null ? null : now - gone,
      plan: plan && seen(plan, now - (index % 9) * 7 * HOUR - HOUR),
      stopsAt: null,
      reason: gone === null ? null : (UNINSTALL_REASONS[index % 10] ?? null),
      steps: { theme: live > 0 && index % 7 !== 2, card: index % 3 === 0 && live > 0 },
      products: products(live + (index % 9 === 0 && index > 3 ? 0 : index % 3), index, now).map((product, at) => ({
        ...product,
        state: at < live ? 'live' : 'draft',
      })),
      sales: lastAt === null ? null : { now: monthly, before: Math.round(monthly * (0.6 + (index % 6) / 8)), lastAt },
      statistics: true,
      exceptions: [],
    };
  });
}

function build(sample: SampleName, now: number) {
  const stores = makeStores(now, { busy: NAMES.length, launch: 22, many: 1000 }[sample as string] ?? 9);
  const store = (name: string) => {
    const found = stores.find(({ domain }) => domain.startsWith(name));
    if (!found) throw new Error(`No sample store ${name}`);
    return found;
  };
  const testStore = (name: string, index: number): Store => ({
    ...(stores[4 + (index % 5)] as Store),
    id: `t${index + 1}`,
    domain: `${name}-sample.myshopify.com`,
    markedTest: name !== 'studio-north-dev',
    developmentStore: index > 0,
    exceptions: [],
    installedAt: now - ([90, 70, 50, 26, 12, 3, 38][index] ?? 0) * DAY,
    uninstalledAt: index === 4 ? now - 2 * DAY : null,
    plan: stores[4 + (index % 5)]?.plan ?? seen('free', now - 5 * HOUR),
  });
  // The last one is another company's.
  const names = ['test-eu', 'test-us', 'demo', 'review', 'old-theme', 'plan-pro'].map((name) => `insignia-${name}`);
  stores.push(...[...names, 'studio-north-dev'].map(testStore));
  const problems: StoredProblem[] = [];
  const audiences: { [feature in FeatureId]?: Audience } = {};
  const paused = new Set<FeatureId>();
  const groups: StoreGroup[] = [];
  const passedOn: (Reported & { test: boolean })[] = [];
  const log: (Omit<LoggedChange, 'store' | 'stores' | 'group' | 'was'> & {
    storeId: string | null;
    groupId: string | null;
    test: boolean;
  })[] = [];
  const erased: ErasedStore[] = [];
  const requests: (Omit<DeletionRequest, 'store' | 'asked'> & { storeId: string | null })[] = [];
  /** In this one there are only test stores. */
  const launch = sample === 'launch';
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
      asked: null,
      dueAt: null,
      ...more,
    });
  };
  const logged = (
    age: number,
    by: string,
    storeId: string | null,
    change: Change,
    reason: string | null,
    subject: string | null = null,
    report = false,
  ) =>
    log.push({
      id: `c${log.length + 1}`,
      at: iso(now - age),
      by,
      storeId,
      change,
      subject,
      report,
      groupId: null,
      reason,
      test: false,
    });
  const request = (
    kind: DeletionRequest['kind'],
    storeId: string | null,
    age: number,
    state: DeletionRequest['state'],
    orders: number | null = null,
    test = launch,
  ) =>
    requests.push({
      id: `d${requests.length + 1}`,
      kind,
      storeId,
      askedAt: iso(now - age),
      state,
      finishedAt: state === 'done' ? iso(now - age + 3 * HOUR) : null,
      orders,
      test,
    });

  /** Gave a feature to these stores, that many days ago. */
  const gave = (
    days: number,
    feature: FeatureId,
    names: string[],
    until: number | null,
    group: string | null = null,
  ) => {
    for (const one of names.map(store)) {
      one.exceptions.push(only(feature, true, until));
      const end = until === null ? null : iso(until);
      const made: Change = { action: 'feature', storeId: one.id, feature, to: 'on', until: end };
      logged(days * DAY, 'shamil@example.com', one.id, made, 'Asked for it by email');
      Object.assign(log.at(-1) ?? {}, { groupId: group });
    }
  };

  // The sixth has its own line in one of the situations.
  for (const { id, installedAt } of stores.filter((one) => one.markedTest && one.id !== 't6')) {
    const mark: Change = { action: 'test-store', storeId: id, to: 'on' };
    logged(now - installedAt - HOUR, 'armin@example.com', id, mark, 'One of ours');
  }

  const caps = store('canal-street-caps');
  caps.plan = seen('free', now - 5 * HOUR);
  caps.exceptions.push(only('m5.logo-later', true, now + 24 * DAY));
  logged(
    6 * DAY,
    'shamil@example.com',
    caps.id,
    { action: 'feature', storeId: caps.id, feature: 'm5.logo-later', to: 'on', until: iso(now + 24 * DAY) },
    'Wants to try it before moving to Pro',
  );
  request('shopper', store('brass-and-thread').id, 9 * DAY, 'done', 2);
  request('store', null, 34 * DAY, 'done');

  if (sample === 'busy') {
    const long = store('atelier-vlinder');
    long.domain = `${LONG_NAME}-x.myshopify.com`;
    long.installedAt = now - 75 * DAY;
    long.plan = seen('pro', now - 5 * HOUR);
    long.products = products(38, 0, now);
    long.products[0] = { title: LONG_PRODUCT, state: 'stopped', changedAt: iso(now - 95 * MINUTE) };
    long.products[1] = { title: 'Rain poncho', state: 'deleted', changedAt: iso(now - 2 * DAY) };
    long.sales = { now: 212, before: 148, lastAt: now - 6 * MINUTE };
    long.steps = { theme: true, card: true };

    const maple = store('maple-row-gifts');
    maple.plan = seen('free', now - 5 * HOUR);
    maple.products = products(1, 3, now);
    maple.exceptions.push(only('m5.production-tools', true, now - 3 * DAY));
    const nacht = store('nachtwerk-clothing');
    nacht.exceptions.push(only('m5.copy-setup', false, null));
    nacht.plan = seen('pro', now - 5 * HOUR, false);
    const polder = store('polder-sports');
    polder.plan = seen('free', now - 5 * HOUR);
    polder.exceptions.push({ name: PRODUCTS, allowed: true, places: 5, endsAt: iso(now + 160 * DAY) });
    polder.products = products(5, 8, now);
    const quarry = store('quarry-climbing');
    quarry.statistics = false;
    quarry.plan = null;
    gave(45, 'm5.copy-setup', ['marnix-merchandise', 'northfield-schoolwear', 'open-air', 'paper-plane'], null);
    for (const [days, to, reason] of [
      [20, 'on', 'Copies failed'],
      [18, 'off', 'It is solved'],
    ] as const)
      logged(days * DAY, 'armin@example.com', null, { action: 'pause', feature: 'm5.copy-setup', to }, reason);
    paused.add('m5.logo-later');
    logged(
      3 * DAY,
      'shamil@example.com',
      null,
      { action: 'pause', feature: 'm5.logo-later', to: 'on' },
      'Uploads fail',
    );
    const ended = store('gouden-draad');
    ended.plan = seen('none', now - 5 * HOUR);
    audiences['m5.copy-setup'] = 'test_stores';
    audiences['m5.production-tools'] = 10;
    const [given, taken] = [store('slow-sunday'), store('oak-street-aprons')];
    given.exceptions.push(only('m5.production-tools', true, now + 40 * DAY));
    taken.exceptions.push(only('m5.production-tools', false, null));

    for (const [name, days, reason] of [
      ['urban-allotment', 1, 'features'],
      ['velvet-hour', 12, 'not_using'],
      ['wharf-nine', 60, null],
    ] as const) {
      const gone = store(name);
      gone.reason = reason;
      gone.uninstalledAt = now - days * DAY;
      gone.products = gone.products.map((product) => ({
        ...product,
        changedAt: iso(Date.parse(product.changedAt) - days * DAY),
      }));
      if (gone.sales) gone.sales.lastAt -= days * DAY;
    }

    problem('order-unmatched', long.id, 50 * MINUTE, { subject: '#10482', code: 'ORDER_LINE_MISMATCH' });
    problem('order-unmatched', long.id, 5 * HOUR, { subject: '#10467', code: 'ORDER_LINE_MISMATCH' });
    problem('order-unmatched', long.id, 26 * HOUR, { subject: null, code: 'INCOMPLETE_AUTHORIZATION_SET' });
    problem('order-changed', store('fjord-outfitters').id, 3 * HOUR, {
      subject: '#2291',
      code: 'UNSUPPORTED_ORDER_EDIT',
    });
    problem('order-unread', store('kaap-noord').id, 8 * DAY, {
      id: 'skip:s:gid://shopify/Order/6120934415',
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
      asked: { at: iso(now - DAY), by: 'armin@example.com' },
    });
    problem('connection-lost', store('halfpipe-supply').id, 3 * DAY, { code: 'reauth-required' });
    problem('store-frozen', store('tulip-lane').id, 2 * DAY, { code: 'STORE_FROZEN', needsUs: false });
    problem('email-uncertain', store('ink-and-ivory').id, 20 * HOUR, { subject: '#884', code: 'UNCERTAIN' });
    problem('file-cleanup', store('lumen-events').id, 4 * DAY, { subject: '3 files', code: 'STORAGE_UNAVAILABLE' });
    problem('order-unmatched', 't1', 2 * DAY, { subject: '#1007', code: 'ORDER_LINE_MISMATCH' });
    problem('connection-lost', 't4', 9 * DAY, { code: 'reauth-required' });
    problem('order-unread', 't2', 7 * HOUR, {
      subject: 'Shopify ID 7001200034',
      code: 'provider_order_error',
      needsUs: false,
      retriesUntil: iso(now + 7 * DAY - 7 * HOUR),
    });
    const stuck = (kind: DeletionRequest['kind'], storeId: string, age: number, code = 'SHOP_ERASURE_BLOCKED') => {
      request(kind, storeId, age, 'held');
      const [as, start] =
        kind === 'store' ? (['erasure-held', 'erasure'] as const) : (['message-failed', 'message'] as const);
      problem(as, storeId, age, { id: `${start}:d${requests.length}`, code, dueAt: iso(now - age + 30 * DAY) });
    };
    stuck('store', 't5', DAY);
    stuck('store', store('wharf-nine').id, 11 * DAY);
    stuck('shopper', store('zomerkamp-shop').id, 12 * DAY, 'customers/redact PRIVACY_REQUEST_FAILED');
    for (const other of stores.filter(({ uninstalledAt }) => !uninstalledAt).slice(10, 33))
      problem('shopify-unreachable', other.id, 25 * MINUTE, { code: 'PURCHASE_DISCOVERY_UNAVAILABLE', needsUs: false });

    const armin = 'armin@example.com';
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
      armin,
      null,
      { action: 'audience', feature: 'm5.copy-setup', to: 'test_stores' },
      'Trying it on Free first',
    );
    logged(
      4 * DAY,
      armin,
      polder.id,
      { action: 'products', storeId: polder.id, to: 5, until: iso(now + 160 * DAY) },
      'Agreed for their club season',
    );
    for (const [days, by, to, reason] of [
      [14, armin, 10, 'Next step after our own stores'],
      [22, shamil, 'test_stores', 'First at our own stores'],
    ] as const)
      logged(days * DAY, by, null, { action: 'audience', feature: 'm5.production-tools', to }, reason);
    logged(
      6 * DAY,
      armin,
      given.id,
      { action: 'feature', storeId: given.id, feature: 'm5.production-tools', to: 'on', until: iso(now + 40 * DAY) },
      'Asked for it by email',
    );
    logged(
      9 * DAY,
      shamil,
      taken.id,
      { action: 'feature', storeId: taken.id, feature: 'm5.production-tools', to: 'off', until: null },
      'Wants to wait until after its sale',
    );
    logged(
      9 * DAY,
      shamil,
      nacht.id,
      { action: 'feature', storeId: nacht.id, feature: 'm5.copy-setup', to: 'off', until: null },
      'Copies kept failing, looking into it',
    );
    logged(
      17 * DAY,
      shamil,
      maple.id,
      { action: 'feature', storeId: maple.id, feature: 'm5.production-tools', to: 'on', until: iso(now - 3 * DAY) },
      'Two weeks to try it',
    );
    logged(
      DAY,
      armin,
      store('ember-workshop').id,
      { action: 'asked', problemId: 'p8', to: 'sent' },
      null,
      'publishing',
    );
    passedOn.push({ id: 'e2', at: iso(now - 20 * HOUR), by: shamil, test: false });
    logged(20 * HOUR, shamil, null, { action: 'asked', problemId: 'e2', to: 'sent' }, null, null, true);
    logged(26 * HOUR, armin, long.id, { action: 'handled', problemId: 'p0' }, null, '#10391');

    request('store', store('urban-allotment').id, 2 * HOUR, 'running');
    request('shopper', long.id, 3 * HOUR, 'waiting', 4);
    request('copy', store('tinsmith-tools').id, 2 * DAY, 'done', 1);
    request('store', null, 8 * DAY, 'done');
    request('shopper', 't1', 5 * DAY, 'done', 1);
    request('store', null, 20 * DAY, 'done', null, true);
    store('insignia-demo').statistics = false;
    logged(3 * DAY, armin, 't6', { action: 'test-store', storeId: 't6', to: 'on' }, 'For trying the Pro plan');
    logged(
      5 * DAY,
      shamil,
      't3',
      { action: 'statistics', storeId: 't3', to: 'off', erase: false },
      'Checking that nothing is measured',
    );
    logged(8 * DAY, shamil, 't1', { action: 'handled', problemId: 'p00' }, null, '#1003');
    const over = (installed: number, left: number, test: boolean, uninstallReason: UninstallReason | null) =>
      erased.push({
        firstInstalledAt: iso(now - installed),
        installedAt: iso(now - installed),
        uninstalledAt: iso(now - left),
        uninstallReason,
        test,
      });
    over(24 * DAY, 10 * DAY, false, null);
    over(28 * DAY, 22 * DAY, true, 'testing_apps');
    store('oak-street-aprons').stopsAt = now + 5 * DAY;
    store('river-bend-breweries').stopsAt = now + 14 * DAY;
    const returned = store('lakeside-uniforms');
    returned.firstInstalledAt = now - 150 * DAY;
    returned.installedAt = now - 16 * DAY;
    const unsold = store('copperline-goods');
    unsold.uninstalledAt = now - 9 * DAY;
    unsold.reason = 'too_expensive';
    unsold.sales = null;
  }
  if (launch) {
    for (const [index, one] of stores.entries()) {
      if (!one.id.startsWith('s')) continue;
      one.markedTest = true;
      one.domain = `insignia-test-${index + 1}-sample.myshopify.com`;
    }
    problem('connection-lost', 't4', 26 * HOUR, { code: 'reauth-required' });
  }
  if (!launch) {
    // Most situations have only the first of these stores.
    const ids = (...names: string[]) =>
      stores.filter(({ domain }) => names.some((name) => domain.startsWith(name))).map(({ id }) => id);
    groups.push(
      {
        id: 'g1',
        name: 'Launch partners',
        storeIds: ids('boomgaard-shirts', 'copperline-goods', 'greenhouse-totes', 'kaap-noord', 'oak-street-aprons'),
      },
      { id: 'g2', name: 'Asked for bulk downloads', storeIds: ids(...BULK) },
    );
    for (const [at, name] of BULK.slice(0, 3).entries()) store(name).installedAt = now - (70 + at * 9) * DAY;
    const bulk = store('bergkamp-teamwear');
    bulk.products = products(3, 2, now);
    bulk.steps.theme = true;
    bulk.sales = { now: 24, before: 17, lastAt: now - 5 * HOUR };
    const names = BULK.filter((name) => stores.some(({ domain }) => domain.startsWith(name)));
    gave(22, 'm5.production-tools', names, now + 59 * DAY, 'g2');
  }
  if (sample === 'one') {
    const only = store('bergkamp-teamwear');
    only.installedAt = now - 85 * DAY;
    only.plan = seen('free', now - 5 * HOUR);
    only.products = products(1, 2, now);
    only.sales = { now: 12, before: 7, lastAt: now - 26 * HOUR };
    only.exceptions = [];
    stores.splice(0, stores.length, only, ...stores.filter(({ id }) => id.startsWith('t')));
    for (const list of [log, requests, groups]) list.length = 0;
  }
  const orders = new Map(stores.map((one, index) => [one.id, spread(one, now, index)]));
  return { stores, orders, problems, passedOn, audiences, paused, groups, log, requests, erased };
}

/** Who changed plan, how many days ago. Each is on the last one now. */
const MOVES: [name: string, days: number, from: Plan, to: Plan][] = [
  ['greenhouse-totes', 48, 'free', 'standard'],
  ['summit-crew', 41, 'free', 'standard'],
  ['summit-crew', 23, 'standard', 'pro'],
  ['lumen-events', 16, 'standard', 'pro'],
  ['ember-workshop', 11, 'free', 'standard'],
  ['greenhouse-totes', 6, 'standard', 'free'],
  ['slow-sunday', 4, 'free', 'standard'],
];
/** Every change since counting began, so that they add up to what the stores have now. */
function planChanges(
  stores: readonly StoreFacts[],
  erased: readonly ErasedStore[],
  now: number,
  since: number,
): PlanChange[] {
  const isPaid = (plan: Plan) => plan === 'standard' || plan === 'pro';
  const change = (at: number, test: boolean, storeId: string | null, from: Plan | null, to: Plan): PlanChange => ({
    at: iso(at),
    storeId,
    from,
    fromPaid: from && isPaid(from),
    to,
    toPaid: isPaid(to),
    test,
  });
  const some = stores.flatMap(({ id, domain, plan, installedAt, uninstalledAt, test }): PlanChange[] => {
    if (!plan || plan.plan === 'none') return [];
    const came = Date.parse(installedAt);
    const left = uninstalledAt === null ? null : Date.parse(uninstalledAt);
    if (left !== null && left < since) return [];
    const moves = MOVES.filter(([name]) => domain === `${name}-sample.myshopify.com`);
    const first = moves[0]?.[2] ?? plan.plan;
    const last = (made: PlanChange): PlanChange => ({ ...made, toPaid: plan.paid === true });
    return [
      came < since ? change(since, test, id, null, first) : change(came + HOUR, test, id, 'none', first),
      ...moves.map(([, days, from, to]) => change(now - days * DAY, test, id, from, to)),
    ]
      .map((made) => (made.to === plan.plan ? last(made) : made))
      .concat(left !== null && plan.paid ? [change(left, test, id, plan.plan, 'none')] : []);
  });
  const gone = erased.flatMap(({ installedAt, uninstalledAt, test }) => [
    change(Date.parse(installedAt.slice(0, 10)), test, null, 'none', 'standard'),
    change(Date.parse(uninstalledAt?.slice(0, 10) ?? ''), test, null, 'standard', 'none'),
  ]);
  return [...some, ...gone].sort((a, b) => a.at.localeCompare(b.at));
}
/** On Free and wanted a second product, or something else that stopped them. */
const REFUSED: [name: string, days: number, code: ConfigRejectionCode][] = [
  ['fabrik-nord', 3, 'FREE_PRODUCT_TAKEN'],
  ['kaap-noord', 12, 'FREE_PRODUCT_TAKEN'],
  ['fabrik-nord', 5, 'PUBLICATION_INCOMPLETE'],
  ['marnix-merchandise', 9, 'PUBLICATION_INCOMPLETE'],
  ['harbor-lights-merch', 20, 'PUBLICATION_INCOMPLETE'],
  ['dune-and-pine', 22, 'STORE_SETUP_PERMISSION_REQUIRED'],
];

/** As web, worker and the Designer report them. */
type Report = [ErrorReport, latest: number[], stores: number, age: number];
const REPORTS: Report[] = [
  [
    browserErrorReport('designer', { type: 'TypeError', file: 'designer.js', line: 812, column: 14 }, {}),
    [2, 3, 1, 4, 6, 11, 14],
    6,
    12 * MINUTE,
  ],
  [
    loggedErrorReport('worker', 'queue_job_rejected', {
      errorClass: 'ARTWORK_FILE_FAILED',
      failureKind: 'unexpected.error',
      errorSite: 'apps/worker/dist/artwork-runner.js:88',
      errorFunction: 'inspectNext',
    }),
    [1, 0, 0, 2],
    2,
    9 * HOUR,
  ],
  [
    loggedErrorReport('server', 'admin_request_failed', {
      errorClass: 'ShopifyAdminUnavailableError',
      providerCode: 'TIMEOUT',
      adminRoute: 'catalog',
    }),
    [2, 0, 1, 0, 3, 0, 0, 1, 0, 0, 0, 2],
    4,
    3 * HOUR,
  ],
  [
    loggedErrorReport('worker', 'queue_job_rejected', {
      errorClass: 'LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE',
      failureKind: 'product_fields.unauthorized',
    }),
    [1],
    1,
    5 * HOUR,
  ],
  // Over, and already a problem of the store.
  [
    loggedErrorReport('server', 'buyer_request_failed', {
      errorClass: 'ProviderReadUnavailable',
      providerKind: 'shop_context.network',
      buyerStage: 'config',
    }),
    [3, 0, 0],
    1,
    2 * DAY,
  ],
  [
    loggedErrorReport('worker', 'queue_job_rejected', {
      errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
      failureKind: 'order_read.throttled',
    }),
    [23],
    23,
    25 * MINUTE,
  ],
];
/** Of test stores. The first is also at merchants. */
const TEST_REPORTS: Report[] = [
  [(REPORTS[0] as Report)[0], [1, 0, 2], 2, 2 * HOUR],
  [
    loggedErrorReport('worker', 'queue_job_rejected', {
      errorClass: 'ANALYTICS_DELETION_UNAVAILABLE',
      failureKind: 'unexpected.error',
    }),
    [4, 1],
    1,
    6 * HOUR,
  ],
];
const read = (reports: readonly Report[], own: string, storeIds: 's' | 't'): FoundCrashes => ({
  state: 'read',
  groups: reports.map(([sent, latest, stores, age], at) => {
    const [first] = exceptionProperties(sent).$exception_list;
    return {
      id: at ? `${own}${at + 1}` : 'e1',
      title: first?.type ?? '',
      detail: first?.value ?? '',
      times: latest.reduce((sum, day) => sum + day, 0),
      stores,
      days: [...Array(30 - latest.length).fill(0), ...latest],
      firstSeenAt: iso(Date.now() - latest.length * DAY + 2 * HOUR),
      lastSeenAt: iso(Date.now() - age),
      url: 'https://eu.posthog.com/error-tracking',
      analyticsIds: Array.from({ length: stores }, (_, index) => `${storeIds}${index + 1}`),
    };
  }),
});
const FOUND: Record<View, FoundCrashes> = { live: read(REPORTS, 'e', 's'), test: read(TEST_REPORTS, 'x', 't') };

export function createSampleSource(sample: SampleName, clock: () => Date = () => new Date()): Source {
  if (sample === 'offline')
    return new Proxy({} as Source, {
      get: () => () => {
        throw new Error('Sample: the database does not answer');
      },
    });
  const started = clock().getTime();
  const time = () => clock().getTime();
  const state = build(sample, started);
  const crashes = (view: View): FoundCrashes => {
    if (sample === 'stopped') return { state: 'failed' };
    const some = sample === 'busy' || sample === 'crashes' || (sample === 'launch' && view === 'test');
    return some ? FOUND[view] : { state: 'read', groups: [] };
  };
  const reference = (id: string | null): StoreRef | null => {
    const found = state.stores.find((store) => store.id === id);
    return found ? { id: found.id, domain: found.domain } : null;
  };
  /** One store is how it looks on the first day. */
  const countedDays = { one: 1, many: 700 }[sample as string] ?? 130;
  const today = utcDay(new Date(started));
  const countedSince = askedSince(addDays(today, -countedDays), today);
  const isTest = (store: Store) => store.markedTest || store.developmentStore;
  /** `erased`: what is left of a store whose data is gone. */
  const about = (id: string | null, erased = false) => {
    const found = state.stores.find((store) => store.id === id);
    return { store: reference(id), test: found ? isTest(found) : erased };
  };
  const facts = (store: Store): StoreFacts => ({
    id: store.id,
    domain: store.domain,
    test: isTest(store),
    markedTest: store.markedTest,
    developmentStore: store.developmentStore,
    firstInstalledAt: iso(store.firstInstalledAt ?? store.installedAt),
    installedAt: iso(store.installedAt),
    uninstalledAt: store.uninstalledAt === null ? null : iso(store.uninstalledAt),
    plan: store.plan,
    stopsAt: store.stopsAt === null ? null : iso(store.stopsAt),
    uninstallReason: store.reason,
    setUpProducts: store.products.length,
    liveProducts: store.products.filter(({ state: at }) => at === 'live').length,
    orders: state.orders.get(store.id) ?? { total: 0, firstAt: null, lastAt: null, perDay: {} },
    ticked: [store.steps.theme && 'storefront', store.steps.card && 'order-card'].filter((step) => step !== false),
    statistics: store.statistics,
    analyticsId: store.id,
  });
  const change = (change: Change, by: string, test: boolean) => {
    const store = 'storeId' in change ? state.stores.find(({ id }) => id === change.storeId) : undefined;
    const replace = (name: StoredException['name'], exception: Omit<StoredException, 'storeId'> | null) => {
      if (store)
        store.exceptions = [...store.exceptions.filter((one) => one.name !== name), ...(exception ? [exception] : [])];
    };
    switch (change.action) {
      case 'feature':
        return replace(
          change.feature,
          change.to === 'default'
            ? null
            : only(change.feature, change.to === 'on', change.until ? Date.parse(change.until) : null),
        );
      case 'products':
        return replace(
          PRODUCTS,
          change.to === 'default'
            ? null
            : {
                name: PRODUCTS,
                allowed: true,
                places: change.to === 'unlimited' ? null : change.to,
                endsAt: change.until,
              },
        );
      case 'test-store':
        if (store) store.markedTest = change.to === 'on';
        return;
      case 'statistics':
        if (store) store.statistics = false;
        return;
      case 'audience':
        state.audiences[change.feature] = change.to;
        return;
      case 'pause':
        state.paused[change.to === 'on' ? 'add' : 'delete'](change.feature);
        return;
      case 'retry':
      case 'handled':
        state.problems = state.problems.filter(({ id }) => id !== change.problemId);
        return;
      case 'asked':
        for (const problem of state.problems)
          if (problem.id === change.problemId) problem.asked = change.to === 'sent' ? { at: iso(time()), by } : null;
        if (state.problems.some(({ id }) => id === change.problemId)) return;
        state.passedOn = state.passedOn.filter((one) => one.id !== change.problemId || one.test !== test);
        if (change.to === 'sent') state.passedOn.push({ id: change.problemId, at: iso(time()), by, test });
    }
  };
  const switches = () => ({
    audiences: { ...state.audiences },
    paused: [...state.paused],
    exceptions: state.stores.flatMap(({ id, exceptions }) => exceptions.map((one) => ({ ...one, storeId: id }))),
  });
  const groupName = (id: string | null) => state.groups.find((group) => group.id === id)?.name ?? null;
  const isTaken = (name: string, id?: string) =>
    state.groups.some((group) => group.id !== id && group.name.toLowerCase() === name.toLowerCase());
  return {
    now: clock,
    async history() {
      return [...state.log]
        .sort((a, b) => a.at.localeCompare(b.at))
        .flatMap(({ at, change, groupId }): SwitchEvent[] => {
          if (change.action === 'audience') return [{ at, kind: 'audience', feature: change.feature, to: change.to }];
          if (change.action === 'pause')
            return [{ at, kind: 'paused', feature: change.feature, to: change.to === 'on' }];
          if (change.action === 'test-store')
            return [{ at, kind: 'test-store', storeId: change.storeId, to: change.to === 'on' }];
          if (change.action !== 'feature') return [];
          const { feature, storeId, to, until } = change;
          const exception = to === 'default' ? null : { allowed: to === 'on', endsAt: until };
          return [{ at, kind: 'exception', feature, storeId, to: exception, group: groupName(groupId) }];
        });
    },
    groups: async () => state.groups.map((group) => ({ ...group, storeIds: [...group.storeIds] })),
    async makeGroup(name, storeIds) {
      if (isTaken(name)) return 'name-taken';
      const id = `g${Math.max(0, ...state.groups.map((group) => Number(group.id.slice(1)))) + 1}`;
      state.groups.push({ id, name, storeIds: [...storeIds] });
      return { id };
    },
    async renameGroup(id, name) {
      const group = state.groups.find((one) => one.id === id);
      if (!group) return 'gone';
      if (isTaken(name, id)) return 'name-taken';
      group.name = name;
      return 'saved';
    },
    async deleteGroup(id) {
      const left = state.groups.filter((group) => group.id !== id);
      if (left.length === state.groups.length) return 'gone';
      state.groups = left;
      return 'saved';
    },
    async changeGroup(id, { add, remove }) {
      const group = state.groups.find((one) => one.id === id);
      if (!group) return 'gone';
      group.storeIds = [...new Set([...group.storeIds, ...add])].filter((one) => !remove.includes(one));
      return 'saved';
    },
    async writeStores({ action, feature, until, groupId }, seen, seenAt, by) {
      const to = action === 'take-back' ? 'default' : 'on';
      const ids = seen
        .filter((one) => isChanged(storeOutcome(action, one, feature, seenAt)))
        .map(({ shopId: storeId }) => {
          const made: Change = { action: 'feature', storeId, feature, to, until: to === 'on' ? until : null };
          change(made, by, false);
          const id = `c${state.log.length + 1}`;
          const line = { id, at: iso(time()), by, storeId, change: made, reason: null, groupId };
          state.log.push({ ...line, subject: null, report: false, test: false });
          return id;
        });
      return ids.length ? { ids } : 'unchanged';
    },
    async stores() {
      return state.stores.map(facts);
    },
    switches: async () => switches(),
    async products(storeId) {
      const all = state.stores.find(({ id }) => id === storeId)?.products ?? [];
      return {
        total: all.length,
        newest: [...all].sort((a, b) => b.changedAt.localeCompare(a.changedAt)).slice(0, 8),
      };
    },
    async problems() {
      return state.problems.map(({ storeId, ...problem }) => ({ ...problem, ...about(storeId) }));
    },
    async requests() {
      return state.requests
        .map(({ storeId, ...request }) => ({ ...request, ...about(storeId, request.test) }))
        .sort((a, b) => b.askedAt.localeCompare(a.askedAt));
    },
    crashes: async (view) => crashes(view),
    knownCrashes: crashes,
    async passedOn(view) {
      return state.passedOn.filter(({ test }) => test === (view === 'test'));
    },
    erased: async () => state.erased,
    eventsUrl: (analyticsId) => storeEventsUrl('0', analyticsId),
    countedSince,
    // Before the first store counting still has to start.
    websiteSince: sample === 'launch' ? addDays(today, 1) : countedSince,
    async featureUse(period) {
      const givenOn = (storeId: string, feature: FeatureId) =>
        state.log
          .find(({ change }) => change.action === 'feature' && change.storeId === storeId && change.feature === feature)
          ?.at.slice(0, 10) ?? null;
      return sample === 'stopped'
        ? { state: 'failed' }
        : sampleFeatureUse(state.stores.map(facts), switches(), period, givenOn);
    },
    planChanges: async () => planChanges(state.stores.map(facts), state.erased, started, started - countedDays * DAY),
    async refusals({ from, until }): Promise<Refusals> {
      if (sample === 'stopped') return { state: 'failed' };
      const some = REFUSED.filter(([, days]) => {
        const day = utcDay(new Date(started - days * DAY));
        return day >= from && day < until;
      });
      return {
        state: 'read',
        stores: [...Map.groupBy(some, ([name]) => name)].flatMap(([name, codes]) =>
          state.stores
            .filter(({ domain }) => domain === `${name}-sample.myshopify.com`)
            .map(({ id }) => ({ analyticsId: id, codes: codes.map(([, , code]) => code) })),
        ),
      };
    },
    async designerUse(span) {
      if (sample === 'stopped') return { state: 'failed' };
      return sampleUse(
        state.stores
          .filter(({ statistics, products }) => statistics && products.some(({ state: at }) => at === 'live'))
          .map(({ id, installedAt, uninstalledAt }) => ({
            id,
            from: iso(installedAt).slice(0, 10),
            until: uninstalledAt === null ? null : iso(uninstalledAt).slice(0, 10),
            orders: state.orders.get(id)?.perDay ?? {},
          })),
        span,
      );
    },
    website: async (span) => sampleWebsite(sample, span),
    async background() {
      return {
        installed: state.stores.filter(({ uninstalledAt }) => uninstalledAt === null).length,
        workerSeenAt: iso(sample === 'stopped' ? started - 41 * MINUTE : time() - 2 * MINUTE),
        waiting:
          sample === 'stopped'
            ? { count: 37, oldestAt: iso(started - 39 * MINUTE) }
            : sample === 'busy'
              ? { count: 4, oldestAt: iso(time() - 3 * MINUTE) }
              : { count: 0, oldestAt: null },
        posthog: sample === 'busy' ? { waiting: 1, oldestAt: iso(started - 8 * DAY) } : { waiting: 0, oldestAt: null },
        monitor: { backupAt: iso(sample === 'stopped' ? started - 31 * HOUR : started - 7 * HOUR), overdue: 0 },
        schema: { version: '20270101000100', pending: 0 },
        commit: '818b47cca',
      };
    },
    async changes({ store, ids, view, problems, together, atMost }) {
      const inOrder = [...state.log].sort((a, b) => a.at.localeCompare(b.at));
      const act = ({ at, change }: (typeof inOrder)[number]) =>
        change.action === 'feature' ? JSON.stringify([at, { ...change, storeId: null }]) : change;
      const acts = Map.groupBy(inOrder, act);
      return inOrder
        .filter((entry) => !together || acts.get(act(entry))?.at(-1) === entry)
        .filter(({ change }) => !problems || 'problemId' in change)
        .map((entry) => {
          const { change } = entry;
          const stores = together ? (acts.get(act(entry))?.length ?? 1) : 1;
          if (change.action !== 'feature') return { ...entry, stores, was: null };
          const last = inOrder
            .slice(0, inOrder.indexOf(entry))
            .map((one) => one.change)
            .findLast(
              (one) => one.action === 'feature' && one.storeId === change.storeId && one.feature === change.feature,
            );
          const had = last?.action === 'feature' && last.to !== 'default' ? last : null;
          return { ...entry, stores, was: had && { on: had.to === 'on', until: had.until } };
        })
        .filter((entry) => (store === undefined || entry.storeId === store) && (!ids || ids.includes(entry.id)))
        .filter(({ storeId, test }) => view === undefined || about(storeId, test).test === (view === 'test'))
        .map(({ storeId, groupId, test: _, ...entry }) => ({
          ...entry,
          store: reference(storeId),
          group: groupName(groupId),
        }))
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, atMost);
    },
    async write(made, seen, by, reason) {
      const about = 'problemId' in made ? state.problems.find(({ id }) => id === made.problemId) : undefined;
      const test = seen.error?.test ?? false;
      change(made, by, test);
      const id = `c${state.log.length + 1}`;
      const subject = seen.error ? `“${seen.error.title}”` : (about?.subject ?? null);
      const report = made.action === 'asked' && (!about || toldTo(about.kind) === 'report');
      const storeId = 'storeId' in made ? made.storeId : (about?.storeId ?? null);
      state.log.push({ id, at: iso(time()), by, storeId, change: made, subject, report, groupId: null, reason, test });
      return { id };
    },
  };
}
