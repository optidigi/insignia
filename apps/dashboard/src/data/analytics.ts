import type { UninstallReason } from '@insignia/contracts';
import { addDays, daysBetween, utcDay } from '../lib/days.ts';
import { needsUsNow } from '../lib/problems.ts';
import { knowsRemoved, pays, type StoreFilter } from './filter.ts';
import {
  type Finding,
  findFindings,
  isInstalled,
  reference,
  type StoreChange,
  type StoreShoppers,
  sortChanges,
  storesWith,
  type WaitingStore,
  withNothingLive,
} from './findings.ts';
import { countIncomeHistory, type IncomeHistory, priceOf } from './income.ts';
import type { Mark } from './marks.ts';
import {
  type Cart,
  type CartNumbers,
  type Compared,
  compareDays,
  type countedSpan,
  countFailures,
  type DayCount,
  type DesignerFailure,
  type DesignerUse,
  daysOf,
  type ErasedStore,
  type LastStep,
  lastSteps,
  type Share,
  type Span,
  type StoreNumbers,
  type StoreRow,
  share,
  sum,
} from './numbers.ts';
import { OTHER, refusalName } from './refusals.ts';
import type { Plan, PlanChange, Problem, Refusals, StoreRef } from './types.ts';

/** `more`: the stores after the first three, and their change together. */
export type Movers = { first: StoreChange[]; more: { stores: StoreRef[]; change: number } };
/** Who makes up a change. `change`: all of it. */
export type Movement = { change: number; up: Movers; down: Movers };
/** Of a store whose data is erased only the date is known: null. */
export type StoreDay = { day: string; installed: number; added: (StoreRef | null)[]; removed: (StoreRef | null)[] };
/** `was` and other numbers of the period before are null when not all of its days were counted. */
export type ShopperNumbers = {
  steps: { opened: number; quantities: number; price: number; added: number };
  /** Openings that ended in the cart. */
  ended: Share;
  /** The last step before leaving, of the openings of which that is `known`. */
  left: Record<LastStep, Share> & { known: number; unknown: number };
};
/** `stores`: where it came up, the most often first. */
export type FailureCount = { failure: DesignerFailure; now: number; before: number | null; stores: StoreRef[] };
/** `plan` ends at `at`. `price`: in USD per 30 days. */
export type Stopping = { store: StoreRef; plan: Plan; at: string; price: number };
/** `store`: null when its data is erased. `reason`: null when Shopify didn't tell. `days`: since it installed. */
export type Left = { store: StoreRef | null; reason: UninstallReason | null; days: number };

/** What a number needs before it says something, by what is counted for it. */
export type Need =
  | 'openings'
  | 'new stores'
  | 'removed stores'
  | 'stores installed over 30 days ago'
  | 'stores that sold before'
  | 'stores of one month, 90 days later'
  | 'stores that sell'
  | 'stores'
  | 'orders';
export type Early = { needs: number; of: Need; has: number };
/** `early`: too little to say anything. `filter`: with this filter it can't be known. `off` and `failed`: PostHog. */
export type Part<Found> =
  ({ state: 'read' } & Found) | ({ state: 'early' } & Early) | { state: 'filter' } | { state: 'off' | 'failed' };
export type Parts = {
  /** `orders`: of the same stores on the same days, so none from after a store turned statistics off. */
  shoppers: Part<{ now: ShopperNumbers; before: ShopperNumbers | null; orders: number }>;
  /** `per100`: how many per 100 openings, from 100 on. `most`: the five most frequent. */
  failures: Part<{
    times: { now: number; before: number | null };
    per100: { now: number | null; before: number | null };
    most: FailureCount[];
  }>;
  /** Of the stores that were installed for the first time in the period: how many are that far now. `came`: all that
   * aren't erased. */
  newStores: Part<{
    installed: number;
    came: StoreRef[];
    setUp: StoreRef[];
    live: StoreRef[];
    /** Of whom a shopper opened the Designer. Null when that wasn't counted, or not from their first day. */
    opened: StoreRef[] | null;
    sold: StoreRef[];
    left: number;
  }>;
  /** At how many stores publishing was refused, and why. */
  refused: Part<{ stores: number; reasons: { name: string; stores: StoreRef[] }[] }>;
  /** `of`: the stores that came over 30 days ago, without those that went away and came back. `days`: of each that sold,
   * the fastest first. `median` is about those. */
  firstOrder: Part<{ of: number; median: number | null; days: WaitingStore[] }>;
  /** Of the stores that sold in the period before. `removed`: how many of `stopped` left. `erased`: how many more left
   * since then and are erased, so that nobody knows whether they sold. */
  kept: Part<{ again: Share; stopped: StoreRow[]; removed: number; erased: number }>;
  /** By month of the first installation, the last twelve with a store. `stores`: all that aren't erased. `gone`: as in
   * `StoreDay`. */
  staying: Part<{ months: { month: string; here: Share; stores: StoreRef[]; gone: (StoreRef | null)[] }[] }>;
  biggest: Part<{ five: Share; stores: (StoreRef & { orders: number })[] }>;
  /** How many installed stores have that many products live. */
  liveProducts: Part<{ groups: { name: string; stores: StoreRef[] }[] }>;
  /** The stores that `added.removed` counts, the last one first. */
  left: Part<{ stores: Left[] }>;
};
/** `gone`: how many of the stores that fit left. */
export type Analytics = Pick<StoreNumbers, 'span' | 'installed' | 'all' | 'planUnknown' | 'erased'> & {
  gone: number;
  /** At most three. */
  findings: Finding[];
  /** What PostHog didn't tell, so the findings say nothing about it. */
  missing: ('shoppers' | 'refusals')[];
  marks: Mark[];
  /** The only store that fits. `days`: from its first installation to that order, unless it went away in between. */
  one: { store: StoreRow; firstOrder: { at: string; days: number | null } | null } | null;
  orders: Compared & { days: DayCount[]; movement: Movement };
  /** `days`: how many stores had an order on that day. `started`, `stopped`: they make the change. `idle`: installed and
   * no order. */
  selling: Compared & { days: DayCount[]; started: StoreRow[]; stopped: StoreRow[]; idle: StoreRow[] };
  /** `here`: of the new ones, the newest first. `left`: the last one first. */
  added: Compared & { removed: Compared | null; days: StoreDay[]; here: StoreRow[]; left: StoreRow[] };
  cart: Exclude<Cart, { state: 'read' }> | ({ state: 'read'; movement: Movement | null } & CartNumbers);
  /** In USD per 30 days, at list price. It is "at most" only without `unknown`: installed stores of which we don't know
   * whether they pay. `stopping`: they pay until a day that is known, the first to stop first. */
  income: { total: number; paying: Share; unknown: StoreRef[]; stopping: Stopping[]; history: IncomeHistory };
  /** Of the installed stores, also the empty ones. `free`: on a paid plan without paying. */
  plans: { stores: { plan: Plan | 'unknown'; stores: StoreRef[] }[]; free: StoreRef[] };
  /** See `withNothingLive`. */
  nothingLive: WaitingStore[];
  parts: Parts;
  /** The parts that are too early, in the order of `parts`. */
  early: ({ part: keyof Parts } & Early)[];
};

export type AnalyticsFacts = {
  filter: StoreFilter;
  numbers: StoreNumbers;
  /** Those of `numbers`. */
  stores: readonly {
    row: StoreRow;
    perDay: { [day: string]: number };
    firstOrderAt: string | null;
    analyticsId: string | null;
    statistics: boolean;
    stopsAt: string | null;
    uninstallReason: UninstallReason | null;
  }[];
  erased: readonly ErasedStore[];
  cart: Cart;
  use: DesignerUse;
  useSpan: ReturnType<typeof countedSpan>;
  refusals: Refusals;
  /** Of every store of this view, also the erased ones. */
  planChanges: readonly PlanChange[];
  planChangesSince: string;
  /** Of every store. */
  problems: readonly Problem[];
  marks: Mark[];
  now: Date;
};

const PLANS = ['pro', 'standard', 'free', 'none', 'unknown'] as const;
function groupBy<One, Key>(all: readonly One[], keyOf: (one: One) => Key): Map<Key, One[]> {
  const groups = new Map<Key, One[]>();
  for (const one of all) {
    const group = groups.get(keyOf(one));
    if (group) group.push(one);
    else groups.set(keyOf(one), [one]);
  }
  return groups;
}
const dayOf = (time: string) => utcDay(new Date(time));
const early = (needs: number, of: Need, has: number) => ({ state: 'early', needs, of, has }) as const;

function movementOf(changes: readonly StoreChange[]): Movement {
  const movers = (way: 1 | -1): Movers => {
    const all = sortChanges(changes, way);
    const more = all.slice(3);
    return {
      first: all.slice(0, 3),
      more: { stores: more.map(reference), change: sum(more.map(({ change }) => change)) },
    };
  };
  return { change: sum(changes.map(({ change }) => change)), up: movers(1), down: movers(-1) };
}
const changeOf = (store: StoreRef, { now, before }: Compared): StoreChange => ({
  ...reference(store),
  change: now - before,
});

function countShoppers(shoppers: readonly StoreShoppers[], when: 'now' | 'before'): ShopperNumbers {
  const total = (of: 'opened' | 'quantities' | 'price') => sum(shoppers.map((one) => one[when][of]));
  const added = sum(shoppers.map((one) => one.added[when]));
  const steps = { opened: total('opened'), quantities: total('quantities'), price: total('price'), added };
  const each = shoppers.map((one) => lastSteps(one[when], one.added[when]));
  const known = sum(each.flatMap((one) => Object.values(one)));
  const at = (step: LastStep) => share(sum(each.map((one) => one[step])), known);
  return {
    steps,
    ended: share(added, steps.opened),
    left: {
      artwork: at('artwork'),
      quantities: at('quantities'),
      review: at('review'),
      known,
      unknown: Math.max(0, steps.opened - added - known),
    },
  };
}
function shopperParts(
  cart: Cart,
  shoppers: readonly StoreShoppers[],
  orders: number,
  complete: boolean,
): Pick<Parts, 'shoppers' | 'failures'> {
  if (cart.state !== 'read') return { shoppers: cart, failures: cart };
  const now = countShoppers(shoppers, 'now');
  const before = complete ? countShoppers(shoppers, 'before') : null;
  const failures = countFailures(shoppers.map((one) => one.now));
  const earlier = countFailures(shoppers.map((one) => one.before));
  const times = sum(failures.map((one) => one.times));
  const timesBefore = sum(earlier.map((one) => one.times));
  const per100 = (count: number, opened: number) => (opened >= 100 ? Math.round((1000 * count) / opened) / 10 : null);
  return {
    shoppers: now.steps.opened ? { state: 'read', now, before, orders } : early(1, 'openings', 0),
    failures: {
      state: 'read',
      times: { now: times, before: before && timesBefore },
      per100: {
        now: per100(times, now.steps.opened),
        before: before && per100(timesBefore, before.steps.opened),
      },
      most: failures.slice(0, 5).map(({ failure, times: count }) => ({
        failure,
        now: count,
        before: before && (earlier.find((one) => one.failure === failure)?.times ?? 0),
        stores: storesWith(shoppers, failure).map(reference),
      })),
    },
  };
}

function countRefused(refusals: Refusals, known: ReadonlyMap<string | null, StoreRow>): Parts['refused'] {
  if (refusals.state !== 'read') return { state: refusals.state };
  const refused = refusals.stores.flatMap(({ analyticsId, codes }) => {
    const store = known.get(analyticsId);
    return store ? [{ store: reference(store), reasons: new Set(codes.map(refusalName)) }] : [];
  });
  const names = new Set(refused.flatMap(({ reasons }) => [...reasons]));
  return {
    state: 'read',
    stores: refused.length,
    reasons: [...names]
      .map((name) => ({ name, stores: refused.flatMap(({ store, reasons }) => (reasons.has(name) ? store : [])) }))
      .sort((a, b) => Number(a.name === OTHER) - Number(b.name === OTHER) || b.stores.length - a.stores.length),
  };
}

const LIVE = [
  ['None', 0, 0],
  ['1', 1, 1],
  ['2 to 5', 2, 5],
  ['6 to 20', 6, 20],
  ['Over 20', 21, Number.POSITIVE_INFINITY],
] as const;
const countLive = (here: readonly StoreRow[]): Parts['liveProducts'] =>
  here.length < 5
    ? early(5, 'stores', here.length)
    : {
        state: 'read',
        groups: LIVE.map(([name, least, most]) => ({
          name,
          stores: here.filter(({ liveProducts: live }) => live >= least && live <= most).map(reference),
        })),
      };

type Dated = { firstInstalledAt: string; uninstalledAt: string | null; store: StoreRef | null };
function countStaying(all: readonly Dated[], filter: StoreFilter, until: string): Parts['staying'] {
  if (!knowsRemoved(filter)) return { state: 'filter' };
  const came = all.filter(({ firstInstalledAt }) => dayOf(firstInstalledAt) < until);
  const months = [...groupBy(came, ({ firstInstalledAt }) => firstInstalledAt.slice(0, 7))].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  // The last store of the month came at least 90 days ago.
  const isOld = (month: string) => addDays(`${addDays(`${month}-01`, 31).slice(0, 7)}-01`, 89) <= until;
  const most = Math.max(0, ...months.filter(([month]) => isOld(month)).map(([, stores]) => stores.length));
  if (most < 10) return early(10, 'stores of one month, 90 days later', most);
  return {
    state: 'read',
    months: months.slice(-12).map(([month, stores]) => ({
      month,
      here: share(stores.filter(isInstalled).length, stores.length),
      stores: stores.flatMap(({ store }) => store ?? []),
      gone: stores.filter((store) => !isInstalled(store)).map(({ store }) => store),
    })),
  };
}

const countIncome = (here: readonly StoreRow[], paying: StoreNumbers['paying']) => ({
  total: Math.round(100 * (paying.pro * priceOf('pro') + paying.standard * priceOf('standard'))) / 100,
  paying: share(paying.pro + paying.standard, here.length),
  unknown: here.filter(({ plan }) => pays(plan) === null).map(reference),
});
function countPlans(here: readonly StoreRow[]): Analytics['plans'] {
  const on = (plan: Plan | 'unknown') => here.filter((store) => (store.plan?.plan ?? 'unknown') === plan);
  return {
    stores: PLANS.map((plan) => ({ plan, stores: on(plan).map(reference) })),
    free: [...on('pro'), ...on('standard')].filter(({ plan }) => pays(plan) === false).map(reference),
  };
}

function storeDays(all: readonly (Dated & { installedAt: string })[], { from, until }: Span): StoreDay[] {
  const dated = all.map(({ store, ...one }) => ({
    store,
    first: dayOf(one.firstInstalledAt),
    installed: dayOf(one.installedAt),
    left: one.uninstalledAt && dayOf(one.uninstalledAt),
  }));
  const added = groupBy(dated, ({ first }) => first);
  const removed = groupBy(dated, ({ left }) => left);
  return daysOf({ before: from, from, until }, null, () => 0).map(({ day }) => ({
    day,
    installed: dated.filter(({ installed, left }) => installed <= day && (!left || left > day)).length,
    added: (added.get(day) ?? []).map(({ store }) => store),
    removed: (removed.get(day) ?? []).map(({ store }) => store),
  }));
}

/** The one place that counts for Analytics. What Stores shows too comes from `countStores` and `countCart`. */
export function countAnalytics(facts: AnalyticsFacts): Analytics {
  const { filter, numbers, stores, erased, cart, use, useSpan, refusals, problems, marks, now } = facts;
  const { span, orders, selling, stores: rows } = numbers;
  const here = rows.filter(isInstalled);
  const all = [
    ...rows.map(({ firstInstalledAt, installedAt, uninstalledAt, ...store }) => ({
      firstInstalledAt,
      installedAt,
      uninstalledAt,
      store: reference(store),
    })),
    ...erased.map((one) => ({ ...one, store: null })),
  ];
  const within = (time: string | null) => time !== null && dayOf(time) >= span.from && dayOf(time) < span.until;
  const byAnalyticsId = new Map(stores.map(({ analyticsId, row }) => [analyticsId, row]));
  byAnalyticsId.delete(null);

  const shoppers = (use.state === 'read' ? use.stores : []).flatMap(({ analyticsId, added, now, before }) => {
    const store = byAnalyticsId.get(analyticsId);
    return store ? [{ store, added: compareDays(added, useSpan), now, before }] : [];
  });
  const { complete } = useSpan;
  const lastCounted = new Map<string | null, string>(
    (use.state === 'read' ? use.stores : []).map((one) => [
      one.analyticsId,
      Object.keys(one.added).sort().at(-1) ?? '',
    ]),
  );
  const ordered = sum(
    stores.map(({ analyticsId, statistics, perDay }) => {
      const last = lastCounted.get(analyticsId);
      if (last === undefined) return 0;
      const counted = Object.entries(perDay).filter(([day]) => statistics || day <= last);
      return compareDays(Object.fromEntries(counted), useSpan).now;
    }),
  );
  const usedAt = new Set(shoppers.flatMap(({ store, now }) => (now.opened ? store.id : [])));

  const soldBefore = rows.filter((store) => store.orders.before);
  const sellsNow = (store: StoreRow) => isInstalled(store) && store.orders.now > 0;
  const stopped = soldBefore.filter((store) => !sellsNow(store)).sort((a, b) => b.orders.before - a.orders.before);
  const countKept = (): Parts['kept'] => {
    if (!knowsRemoved(filter)) return { state: 'filter' };
    if (soldBefore.length < 5) return early(5, 'stores that sold before', soldBefore.length);
    return {
      state: 'read',
      again: share(soldBefore.length - stopped.length, soldBefore.length),
      stopped,
      removed: stopped.filter((store) => !isInstalled(store)).length,
      erased: erased.filter(({ uninstalledAt }) => uninstalledAt && dayOf(uninstalledAt) >= span.before).length,
    };
  };

  const fresh = stores.filter(({ row }) => within(row.firstInstalledAt));
  const freshHere = fresh.filter(({ row }) => isInstalled(row));
  const names = (some: typeof stores) => some.map(({ row }) => reference(row));
  const countNew = (): Parts['newStores'] => {
    const installed = numbers.added.now;
    if (!installed) return early(1, 'new stores', installed);
    return {
      state: 'read',
      installed,
      came: names(fresh),
      setUp: names(freshHere.filter(({ row }) => row.setUpProducts)),
      live: names(freshHere.filter(({ row }) => row.liveProducts)),
      opened:
        use.state === 'read' &&
        freshHere.some(({ analyticsId, statistics }) => statistics || lastCounted.has(analyticsId)) &&
        freshHere.every(({ row }) => dayOf(row.firstInstalledAt) >= useSpan.from)
          ? names(freshHere.filter(({ row, firstOrderAt }) => usedAt.has(row.id) || firstOrderAt))
          : null,
      sold: names(freshHere.filter(({ firstOrderAt }) => firstOrderAt)),
      left: installed - freshHere.length,
    };
  };

  const daysToSell = ({ row, firstOrderAt }: (typeof stores)[number]) =>
    firstOrderAt && row.installedAt === row.firstInstalledAt
      ? Math.max(0, daysBetween(dayOf(row.firstInstalledAt), dayOf(firstOrderAt)))
      : null;
  const countFirstOrder = (): Parts['firstOrder'] => {
    const old = stores.filter(
      ({ row }) => row.installedAt === row.firstInstalledAt && dayOf(row.firstInstalledAt) < addDays(span.until, -30),
    );
    if (old.length < 10) return early(10, 'stores installed over 30 days ago', old.length);
    const days = old
      .flatMap((one) => {
        const count = daysToSell(one);
        return count === null ? [] : [{ ...reference(one.row), days: count }];
      })
      .sort((a, b) => a.days - b.days);
    const [low, high] = [days[Math.ceil(days.length / 2) - 1], days[Math.floor(days.length / 2)]];
    return {
      state: 'read',
      of: old.length,
      median: low && high ? Math.round((low.days + high.days) / 2) : null,
      days,
    };
  };

  const countLeft = (): Parts['left'] => {
    if (!numbers.removed) return { state: 'filter' };
    const left = [
      ...stores.map(({ row, uninstallReason }) => ({ ...row, uninstallReason, store: reference(row) })),
      ...erased.map((one) => ({ ...one, store: null })),
    ].flatMap(({ store, installedAt, uninstalledAt, uninstallReason: reason }) =>
      uninstalledAt && within(uninstalledAt)
        ? [{ store, reason, at: uninstalledAt, days: daysBetween(dayOf(installedAt), dayOf(uninstalledAt)) }]
        : [],
    );
    if (!left.length) return early(1, 'removed stores', 0);
    return {
      state: 'read',
      stores: left.sort((a, b) => b.at.localeCompare(a.at)).map(({ at: _, ...one }) => one),
    };
  };

  const countBiggest = (): Parts['biggest'] => {
    if (selling.now < 5) return early(5, 'stores that sell', selling.now);
    if (orders.now < 50) return early(50, 'orders', orders.now);
    const biggest = [...here].sort((a, b) => b.orders.now - a.orders.now).slice(0, 5);
    const together = sum(biggest.map((store) => store.orders.now));
    return {
      state: 'read',
      five: share(together, orders.now),
      stores: biggest.map((store) => ({ ...reference(store), orders: store.orders.now })),
    };
  };

  const sellingOn = new Map<string, number>();
  for (const { perDay } of stores)
    for (const [day, count] of Object.entries(perDay)) if (count) sellingOn.set(day, (sellingOn.get(day) ?? 0) + 1);

  const nothingLive = withNothingLive(rows, span.until);
  const wanted =
    refusals.state === 'read'
      ? new Set(
          refusals.stores.flatMap(({ analyticsId, codes }) =>
            codes.includes('FREE_PRODUCT_TAKEN') ? (byAnalyticsId.get(analyticsId)?.id ?? []) : [],
          ),
        )
      : null;
  const parts: Parts = {
    ...shopperParts(cart, shoppers, ordered, complete),
    newStores: countNew(),
    left: countLeft(),
    refused: countRefused(refusals, byAnalyticsId),
    firstOrder: countFirstOrder(),
    kept: countKept(),
    staying: countStaying(all, filter, span.until),
    biggest: countBiggest(),
    liveProducts: countLive(here),
  };
  const [only] = stores;
  return {
    span,
    installed: numbers.installed,
    gone: rows.length - here.length,
    all: numbers.all,
    planUnknown: numbers.planUnknown,
    erased: numbers.erased,
    findings: findFindings({
      stores: rows,
      orders,
      shoppers,
      shoppersComplete: complete,
      nothingLive,
      wanted,
      toDo: new Set(problems.filter(needsUsNow).flatMap(({ store }) => store?.id ?? [])),
      problems,
    }),
    missing: [
      ...(cart.state === 'read' ? [] : (['shoppers'] as const)),
      ...(refusals.state === 'read' ? [] : (['refusals'] as const)),
    ],
    marks,
    one:
      only && stores.length === 1 && isInstalled(only.row)
        ? {
            store: only.row,
            firstOrder: only.firstOrderAt === null ? null : { at: only.firstOrderAt, days: daysToSell(only) },
          }
        : null,
    orders: {
      ...orders,
      days: numbers.days,
      movement: movementOf(rows.map((store) => changeOf(store, store.orders))),
    },
    selling: {
      ...selling,
      days: daysOf(span, span.before, (day) => sellingOn.get(day) ?? 0),
      started: here
        .filter((store) => store.orders.now && !store.orders.before)
        .sort((a, b) => b.orders.now - a.orders.now),
      stopped,
      idle: here.filter((store) => !store.orders.now),
    },
    added: {
      ...numbers.added,
      removed: numbers.removed,
      days: storeDays(all, span),
      here: freshHere.map(({ row }) => row).sort((a, b) => b.firstInstalledAt.localeCompare(a.firstInstalledAt)),
      left: rows
        .filter(({ uninstalledAt }) => within(uninstalledAt))
        .sort((a, b) => (b.uninstalledAt ?? '').localeCompare(a.uninstalledAt ?? '')),
    },
    cart:
      cart.state === 'read'
        ? {
            state: 'read',
            added: cart.added,
            since: cart.since,
            days: cart.days,
            statisticsOff: cart.statisticsOff,
            movement: complete ? movementOf(shoppers.map(({ store, added }) => changeOf(store, added))) : null,
          }
        : cart,
    income: {
      ...countIncome(here, numbers.paying),
      stopping: stores
        .flatMap(({ row, stopsAt }) =>
          isInstalled(row) && row.plan && pays(row.plan) && stopsAt && Date.parse(stopsAt) > now.getTime()
            ? [{ store: reference(row), plan: row.plan.plan, at: stopsAt, price: priceOf(row.plan.plan) }]
            : [],
        )
        .sort((a, b) => a.at.localeCompare(b.at)),
      history: countIncomeHistory(facts.planChanges, {
        filter,
        span,
        stores: new Map(rows.map((store) => [store.id, reference(store)])),
        countedSince: facts.planChangesSince,
      }),
    },
    plans: countPlans(here),
    nothingLive,
    parts,
    early: Object.entries(parts).flatMap(([part, { state, ...found }]) =>
      state === 'early' ? [{ part: part as keyof Parts, ...(found as Early) }] : [],
    ),
  };
}
