import { PLAN_CHOICES, type StoreFilter, type StoreGroup } from '../data/filter.ts';
import { PERIODS, type StoreQuery, type StoreRow } from '../data/numbers.ts';
import { FEATURES, type FeatureId, type StoreRef } from '../data/types.ts';
import { shortDomain } from './format.ts';
import { featureNames, planNames, problemWords } from './words.ts';

/** The address of Stores and of Analytics: which stores, which period, and how they are shown. */
export const NUMBERS = ['orders', 'selling', 'new', 'cart'] as const;
export const PARTS = ['overview', 'growth', 'shoppers', 'income'] as const;
export const SORTS = ['orders', 'change', 'name', 'plan', 'installed'] as const;
export type Sort = (typeof SORTS)[number];
export type StoresView = StoreQuery & {
  /** Of Analytics. */
  part: (typeof PARTS)[number];
  /** The number that its overview explains. */
  show: (typeof NUMBERS)[number];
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
  part: 'overview',
  show: 'orders',
  sort: 'orders',
  turned: false,
  whole: false,
  give: null,
};
const MOST_NAMES = 50;
const MOST_CHIPS = 3;

export const storeHref = (id: string, period = PLAIN.period) =>
  `/stores/${encodeURIComponent(id)}${period === PLAIN.period ? '' : `?days=${period}`}`;
export function storesQuery(view: Partial<StoresView>) {
  const { filter, period, part, show, sort, turned, whole, give } = { ...PLAIN, ...view };
  const query = new URLSearchParams();
  const { stores = [], ...choices } = filter;
  for (const [name, value] of Object.entries(choices)) query.set(name, value);
  for (const name of stores) query.append('store', name);
  if (period !== PLAIN.period) query.set('days', String(period));
  if (part !== PLAIN.part) query.set('part', part);
  if (show !== PLAIN.show) query.set('show', show);
  if (sort !== PLAIN.sort || turned) query.set('sort', `${turned ? '-' : ''}${sort}`);
  if (whole) query.set('list', 'all');
  if (give) query.set('give', give);
  return query;
}
const address = (path: string, query: URLSearchParams) => `${path}${query.size ? `?${query}` : ''}`;
export const storesHref = (view: Partial<StoresView> = {}) =>
  address('/stores', storesQuery({ ...view, part: PLAIN.part, show: PLAIN.show }));
/** Its stores, period, part and number; how a list is shown means nothing there. */
export const analyticsHref = ({ filter, period, part, show }: Partial<StoresView> = {}) =>
  address(
    '/analytics',
    storesQuery({
      filter: filter ?? {},
      period: period ?? PLAIN.period,
      part: part ?? PLAIN.part,
      show: show ?? PLAIN.show,
    }),
  );
/** The way that a list is sorted when it is too long to name its stores. */
export type Order = Sort | '-change' | '-orders' | '-plan';
export const canName = (stores: readonly StoreRef[]) => stores.length <= MOST_NAMES;
/** Opens just these, one at its own page. An address can't name more than 50: then all that fit, in this order. */
export function chosenHref({ filter, period }: StoreQuery, stores: readonly StoreRef[], order: Order) {
  const [only, second] = stores;
  if (only && !second) return storeHref(only.id, period);
  return canName(stores)
    ? storesHref({ filter: { stores: stores.map(({ domain }) => shortDomain(domain)) }, period })
    : storesHref({ filter, period, ...readSort(order) });
}
const readSort = (sort: string) => ({
  sort: SORTS.find((name) => name === sort.replace(/^-/, '')) ?? PLAIN.sort,
  turned: sort.startsWith('-'),
});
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
    // Income was a number before.
    part: choice('part', PARTS) ?? (input.get('show') === 'income' ? 'income' : PLAIN.part),
    show: choice('show', NUMBERS) ?? PLAIN.show,
    ...readSort(input.get('sort') ?? ''),
    whole: input.get('list') === 'all',
    give: choice('give', FEATURES) ?? null,
  };
}

const without = (filter: StoreFilter, name: keyof StoreFilter): StoreFilter => {
  const { [name]: _, ...rest } = filter;
  return rest;
};
const groupName = (groups: readonly StoreGroup[], id: string) =>
  groups.find((group) => group.id === id)?.name ?? 'deleted';
/** What is filtered on, each with the filter that stays when it is taken off. */
export function filterChips(filter: StoreFilter, groups: readonly StoreGroup[]): { name: string; rest: StoreFilter }[] {
  const { plan, pays, installed, orders, feature, group, stores = [] } = filter;
  const chip = (name: keyof StoreFilter, text: string | undefined | false) =>
    text ? [{ name: text, rest: without(filter, name) }] : [];
  return [
    ...chip('plan', plan && `Plan: ${planNames[plan]}`),
    ...chip('pays', pays && (pays === 'yes' ? 'Paying' : 'Not paying')),
    ...chip(
      'installed',
      installed && (installed === 'new' ? 'Installed in the last 90 days' : 'Installed over 90 days ago'),
    ),
    ...chip('orders', orders && (orders === 'sells' ? 'Sells' : 'Doesn’t sell')),
    ...chip('feature', feature && `Has ${featureNames[feature].name}`),
    ...chip('group', group && `Group: ${groupName(groups, group)}`),
    ...(stores.length > MOST_CHIPS
      ? chip('stores', `${stores.length} chosen stores`)
      : stores.map((name) => {
          const others = stores.filter((other) => other !== name);
          return { name, rest: { ...without(filter, 'stores'), ...(others.length && { stores: others }) } };
        })),
  ];
}
/** Everything that can be filtered on. One of a kind takes the place of the other. */
export function filterChoices(groups: readonly StoreGroup[]): { title: string; items: [string, StoreFilter][] }[] {
  return [
    { title: 'Plan', items: PLAN_CHOICES.map((plan) => [planNames[plan], { plan }]) },
    {
      title: 'Payment',
      items: [
        ['Paying', { pays: 'yes' }],
        ['Not paying', { pays: 'no' }],
      ],
    },
    {
      title: 'Installed',
      items: [
        ['In the last 90 days', { installed: 'new' }],
        ['Over 90 days ago', { installed: 'older' }],
      ],
    },
    {
      title: 'Orders',
      items: [
        ['Sells', { orders: 'sells' }],
        ['Doesn’t sell', { orders: 'none' }],
      ],
    },
    { title: 'Feature', items: FEATURES.map((feature) => [featureNames[feature].name, { feature }]) },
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
  return setUpProducts ? 'No product live' : 'Nothing set up yet';
}
export const orderNames: Record<Order, string> = {
  orders: 'the most orders first',
  '-orders': 'the fewest orders first',
  change: 'sorted by change',
  '-change': 'sorted by change',
  name: 'by name',
  plan: 'sorted by plan',
  '-plan': 'unknown plans first',
  installed: 'the newest first',
};
