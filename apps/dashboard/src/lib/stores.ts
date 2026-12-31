import { PLAN_CHOICES, type StoreFilter, type StoreGroup } from '../data/filter.ts';
import { PERIODS, type StoreQuery, type StoreRow } from '../data/numbers.ts';
import { FEATURES, type FeatureId, type StoreRef } from '../data/types.ts';
import { shortDomain } from './format.ts';
import { featureNames, planNames, problemWords } from './words.ts';

/** The address of Stores: which stores, which period, and how they are shown. */
export const CHARTS = ['orders', 'selling', 'new', 'cart'] as const;
export const SORTS = ['orders', 'change', 'name', 'plan', 'installed'] as const;
export type Sort = (typeof SORTS)[number];
export type StoresView = StoreQuery & {
  /** The number whose chart is open. */
  show: (typeof CHARTS)[number];
  sort: Sort;
  /** The other way around. */
  turned: boolean;
  /** The whole list, however long. */
  whole: boolean;
  /** The feature that the ticked stores will be given. */
  give: FeatureId | null;
};
const PLAIN: StoresView = {
  filter: {},
  period: 30,
  show: 'orders',
  sort: 'orders',
  turned: false,
  whole: false,
  give: null,
};
const MOST_NAMES = 50;

export const storeHref = (id: string) => `/stores/${encodeURIComponent(id)}`;
export function storesQuery(view: Partial<StoresView>) {
  const { filter, period, show, sort, turned, whole, give } = { ...PLAIN, ...view };
  const query = new URLSearchParams();
  const { stores = [], ...choices } = filter;
  for (const [name, value] of Object.entries(choices)) query.set(name, value);
  for (const name of stores) query.append('store', name);
  if (period !== PLAIN.period) query.set('days', String(period));
  if (show !== PLAIN.show) query.set('show', show);
  if (sort !== PLAIN.sort || turned) query.set('sort', `${turned ? '-' : ''}${sort}`);
  if (whole) query.set('list', 'all');
  if (give) query.set('give', give);
  return query;
}
export function storesHref(view: Partial<StoresView> = {}): string {
  const query = storesQuery(view);
  return `/stores${query.size ? `?${query}` : ''}`;
}
/** Opens Stores on just these. An address can't name more than 50: then on all that fit, sorted by change. */
export function chosenHref({ filter, period }: StoreQuery, stores: readonly StoreRef[], way: 'up' | 'down' = 'up') {
  return stores.length > MOST_NAMES
    ? storesHref({ filter, period, sort: 'change', turned: way === 'down' })
    : storesHref({ filter: { stores: stores.map(({ domain }) => shortDomain(domain)) }, period });
}
export function readStores(input: URLSearchParams): StoresView {
  const choice = <Value extends string>(name: string, values: readonly Value[]) =>
    values.find((value) => value === input.get(name));
  const plan = choice('plan', PLAN_CHOICES);
  const pays = choice('pays', ['yes', 'no']);
  const installed = choice('installed', ['new', 'older']);
  const orders = choice('orders', ['sells', 'none']);
  const feature = choice('feature', FEATURES);
  const group = input.get('group')?.slice(0, 100);
  const names = input.getAll('store').map((name) => shortDomain(name.trim().toLowerCase().slice(0, 100)));
  const stores = [...new Set(names)].filter(Boolean).slice(0, MOST_NAMES);
  const sort = input.get('sort') ?? '';
  return {
    filter: {
      ...(plan && { plan }),
      ...(pays && { pays }),
      ...(installed && { installed }),
      ...(orders && { orders }),
      ...(feature && { feature }),
      ...(group && { group }),
      ...(stores.length && { stores }),
    },
    period: PERIODS.find((days) => String(days) === input.get('days')) ?? PLAIN.period,
    show: choice('show', CHARTS) ?? PLAIN.show,
    sort: SORTS.find((name) => name === sort.replace(/^-/, '')) ?? PLAIN.sort,
    turned: sort.startsWith('-'),
    whole: input.get('list') === 'all',
    give: choice('give', FEATURES) ?? null,
  };
}

const without = (filter: StoreFilter, name: keyof StoreFilter): StoreFilter => {
  const { [name]: _, ...rest } = filter;
  return rest;
};
const groupName = (groups: readonly StoreGroup[], id: string) =>
  groups.find((group) => group.id === id)?.name ?? 'isn’t there anymore';
/** What is filtered on, each with the filter that stays when it is taken off. */
export function filterChips(filter: StoreFilter, groups: readonly StoreGroup[]): { name: string; rest: StoreFilter }[] {
  const { plan, pays, installed, orders, feature, group, stores = [] } = filter;
  const chip = (name: keyof StoreFilter, text: string | undefined | false) =>
    text ? [{ name: text, rest: without(filter, name) }] : [];
  return [
    ...chip('plan', plan && `On ${planNames[plan]} now`),
    ...chip('pays', pays && (pays === 'yes' ? 'Paying now' : 'Not paying now')),
    ...chip(
      'installed',
      installed && (installed === 'new' ? 'First installed in the last 90 days' : 'First installed longer ago'),
    ),
    ...chip('orders', orders && (orders === 'sells' ? 'Sells' : 'Doesn’t sell')),
    ...chip('feature', feature && `Has ${featureNames[feature].name}`),
    ...chip('group', group && `Group: ${groupName(groups, group)}`),
    ...stores.map((name) => {
      const others = stores.filter((other) => other !== name);
      return { name, rest: { ...without(filter, 'stores'), ...(others.length && { stores: others }) } };
    }),
  ];
}
/** Everything that can be filtered on. One of a kind takes the place of the other. */
export function filterChoices(groups: readonly StoreGroup[]): { title: string; items: [string, StoreFilter][] }[] {
  return [
    { title: 'Plan', items: PLAN_CHOICES.map((plan) => [planNames[plan], { plan }]) },
    {
      title: 'Pays',
      items: [
        ['Paying', { pays: 'yes' }],
        ['Not paying', { pays: 'no' }],
      ],
    },
    {
      title: 'First installed',
      items: [
        ['In the last 90 days', { installed: 'new' }],
        ['Longer ago', { installed: 'older' }],
      ],
    },
    {
      title: 'Orders',
      items: [
        ['Sells', { orders: 'sells' }],
        ['Doesn’t sell', { orders: 'none' }],
      ],
    },
    { title: 'Has the feature', items: FEATURES.map((feature) => [featureNames[feature].name, { feature }]) },
    { title: 'Group', items: groups.map(({ id, name }) => [name, { group: id }]) },
  ];
}

const PLAN_ORDER = ['pro', 'standard', 'free', 'none'];
const sorts: Record<Sort, (store: StoreRow) => number | string> = {
  orders: ({ orders }) => -orders.now,
  change: ({ orders }) => orders.before - orders.now,
  name: ({ domain }) => domain,
  plan: ({ plan }) => (plan ? PLAN_ORDER.indexOf(plan.plan) : PLAN_ORDER.length),
  installed: ({ installedAt }) => -Date.parse(installedAt),
};
/** Between equals: the most orders in the period before, and then the name. */
export function sortStores(stores: readonly StoreRow[], { sort, turned }: Pick<StoresView, 'sort' | 'turned'>) {
  const key = sorts[sort];
  const way = turned ? -1 : 1;
  return stores
    .map((store) => ({ store, key: key(store) }))
    .sort(
      (a, b) =>
        way * (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
        b.store.orders.before - a.store.orders.before ||
        (a.store.domain < b.store.domain ? -1 : 1),
    )
    .map(({ store }) => store);
}

const STOPS = ['store-frozen', 'store-locked', 'store-blocked', 'store-closed'] as const;
/** Why an installed store doesn't sell, as far as we can see. `stops`: the kinds of problems it has. */
export function lackText(
  { liveProducts, setUpProducts, lastOrderAt }: Pick<StoreRow, 'liveProducts' | 'setUpProducts' | 'lastOrderAt'>,
  kinds: ReadonlySet<string>,
): string {
  const stop = STOPS.find((kind) => kinds.has(kind));
  if (stop) return problemWords[stop].title(null, 1);
  if (lastOrderAt) return 'No order in this period';
  if (liveProducts) return 'Live, no order yet';
  return setUpProducts ? 'No product live yet' : 'Nothing set up yet';
}
