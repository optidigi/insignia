import type { UninstallReason, UsageProperties } from '@insignia/contracts';
import { addDays, daysBetween, daysFrom, utcDay } from '../lib/days.ts';
import type { StoreFilter } from './filter.ts';
import type { StoreRef, StoreSummary } from './types.ts';

export const PERIODS = [7, 30, 90, 'all'] as const;
export type Period = (typeof PERIODS)[number];
export type StoreQuery = { filter: StoreFilter; period: Period };

/** Whole UTC days: a period from `from` until `until`, which is today, and the one before it from `before`. With all time
 * there is none before it, so `before` is `from`. */
export type Span = { before: string; from: string; until: string };
/** `first`: where all time begins. */
export function spanOf(now: Date, period: Period, first = utcDay(now)): Span {
  const until = utcDay(now);
  if (period === 'all') return { before: first, from: first, until };
  return { before: addDays(until, -2 * period), from: addDays(until, -period), until };
}
/** The day that the first of these stores came, or today. */
export const firstDay = (stores: readonly { firstInstalledAt: string }[], now: Date) =>
  utcDay(new Date(stores.reduce((first, { firstInstalledAt: at }) => Math.min(first, Date.parse(at)), now.getTime())));
/** The same, without the days before something was counted. `complete`: there is a period before, with all its days. */
export function countedSpan({ before, from, until }: Span, since: string) {
  const later = (day: string) => (day < since ? since : day);
  return { before: later(before), from: later(from), until, complete: before < from && before >= since };
}
export type Compared = { now: number; before: number };
/** `before`: null when there is no period before, or when it wasn't counted on all of its days. */
export type Tally = { now: number; before: number | null };
const tallyOf = ({ now, before }: Compared, span: Span): Tally => ({
  now,
  before: span.before < span.from ? before : null,
});
/** `before`: on the same day of the period before. */
export type DayCount = Compared & { day: string };
export const daysOf = ({ before, from, until }: Span, count: (day: string) => number): DayCount[] => {
  const apart = daysBetween(before, from);
  return daysFrom(from, daysBetween(from, until)).map((day) => ({
    day,
    now: count(day),
    before: apart ? count(addDays(day, -apart)) : 0,
  }));
};
/** What the stores have together on each day. */
export function addUp(stores: readonly { [day: string]: number }[]): (day: string) => number {
  const perDay = new Map<string, number>();
  for (const store of stores) for (const day in store) perDay.set(day, (perDay.get(day) ?? 0) + (store[day] ?? 0));
  return (day) => perDay.get(day) ?? 0;
}
export function compareDays(perDay: { [day: string]: number }, { before, from, until }: Span): Compared {
  const sums = { now: 0, before: 0 };
  for (const day in perDay) {
    const value = perDay[day] ?? 0;
    if (day >= from && day < until) sums.now += value;
    else if (day >= before && day < from) sums.before += value;
  }
  return sums;
}

/** What is left of a store whose data is gone. */
export type ErasedStore = {
  /** Its first installation. */
  firstInstalledAt: string;
  installedAt: string;
  uninstalledAt: string | null;
  uninstallReason: UninstallReason | null;
  test: boolean;
};
/** A line of the list. */
export type StoreRow = StoreSummary & { orders: Compared };
export type StoreNumbers = {
  span: Span;
  /** Those that fit the filter, also the ones that left. */
  stores: StoreRow[];
  installed: number;
  /** Without any filter. `ever`: also erased. */
  all: { installed: number; removed: number; ever: boolean };
  /** Left out only because we don't know their plan. */
  planUnknown: StoreRef[];
  orders: Tally;
  /** Installed stores with an order in the period, and every store that had one in the period before. */
  selling: Tally;
  /** Installed for the first time. */
  added: Tally;
  /** Left and didn't come back. Null when the filter asks what we no longer know of such a store. */
  removed: Tally | null;
  /** How many of the new and the removed ones are erased, so that the list can't have them. */
  erased: number;
  /** Installed stores whose plan costs money. */
  paying: { standard: number; pro: number };
  days: DayCount[];
};
type Counted = Pick<StoreRow, 'firstInstalledAt' | 'uninstalledAt' | 'orders'> & {
  perDay: { [day: string]: number };
};
/** How many of these moments are in each of both periods. */
export function compareTimes(times: readonly (string | null)[], span: Span): Tally {
  const { before, from, until } = span;
  const days = times.flatMap((time) => (time ? [utcDay(new Date(time))] : []));
  return tallyOf(
    {
      now: days.filter((day) => day >= from && day < until).length,
      before: days.filter((day) => day >= before && day < from).length,
    },
    span,
  );
}
/** Home and Stores both count here, so their numbers are the same. `erased` has only those that fit the filter. */
export function countStores(stores: readonly Counted[], erased: readonly ErasedStore[], span: Span) {
  const installed = stores.filter(({ uninstalledAt }) => uninstalledAt === null);
  const all = [...stores, ...erased];
  return {
    installed: installed.length,
    orders: tallyOf(
      {
        now: stores.reduce((sum, { orders }) => sum + orders.now, 0),
        before: stores.reduce((sum, { orders }) => sum + orders.before, 0),
      },
      span,
    ),
    selling: tallyOf(
      {
        now: installed.filter(({ orders }) => orders.now > 0).length,
        before: stores.filter(({ orders }) => orders.before > 0).length,
      },
      span,
    ),
    added: compareTimes(
      all.map(({ firstInstalledAt }) => firstInstalledAt),
      span,
    ),
    removed: compareTimes(
      all.map(({ uninstalledAt }) => uninstalledAt),
      span,
    ),
    erased: erased.filter(
      ({ firstInstalledAt, uninstalledAt }) =>
        compareTimes([firstInstalledAt], span).now || compareTimes([uninstalledAt], span).now,
    ).length,
    days: daysOf(span, addUp(stores.map(({ perDay }) => perDay))),
  };
}

export type DesignerFailure = Extract<
  keyof UsageProperties<'designer_day_counted'>,
  `refused_${string}` | `error_${string}`
>;
/** `left`: closed at any step, as far as the Designer could still report it. */
export type UseSums = {
  opened: number;
  quantities: number;
  price: number;
  left: number;
  failures: { [failure in DesignerFailure]?: number };
};
/** What one store's shoppers did in the Designer. `analyticsId` is how PostHog knows the store. */
export type StoreUse = {
  analyticsId: string;
  /** Designs added to the cart, in both periods. */
  added: { [day: string]: number };
  now: UseSums;
  before: UseSums;
};
/** `off`: no key for it. `failed`: no answer. */
export type DesignerUse = { state: 'off' | 'failed' } | { state: 'read'; stores: StoreUse[] };
export type CartNumbers = {
  /** Null: every one of these stores has statistics off. */
  added: Tally | null;
  /** The first day with numbers, when that is within the two periods, or with all time. Then nothing is said about the
   * period before. */
  since: string | null;
  days: DayCount[];
  /** Installed, but not counted. */
  statisticsOff: StoreRef[];
};
export type Cart = { state: 'off' | 'failed' } | ({ state: 'read' } & CartNumbers);

export const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** `percent`: null below 30, where one more or less moves it too much to say anything. */
export type Share = { part: number; of: number; percent: number | null };
export const share = (part: number, of: number): Share => ({
  part,
  of,
  percent: of >= 30 ? Math.round((100 * part) / of) : null,
});
export const LAST_STEPS = ['artwork', 'quantities', 'review'] as const;
export type LastStep = (typeof LAST_STEPS)[number];
/** The last step before leaving, of the openings of which the Designer could still report that. An event that lost a
 * part can contradict itself, so nothing goes below zero. */
export function lastSteps(use: UseSums, added: number): Record<LastStep, number> {
  const least = (value: number) => Math.max(0, value);
  return {
    artwork: least(use.left - least(use.quantities - added)),
    quantities: least(use.quantities - use.price),
    review: least(use.price - added),
  };
}

/** How often each of them occurred, the most frequent first. */
export function countFailures(uses: readonly Pick<UseSums, 'failures'>[]) {
  const failures = new Map<DesignerFailure, number>();
  for (const use of uses)
    for (const [name, times] of Object.entries(use.failures)) {
      const failure = name as DesignerFailure;
      if (times) failures.set(failure, (failures.get(failure) ?? 0) + times);
    }
  return [...failures]
    .map(([failure, times]) => ({ failure, times }))
    .sort((a, b) => b.times - a.times || a.failure.localeCompare(b.failure));
}
export function countCart(
  use: readonly StoreUse[],
  stores: readonly (StoreRef & { analyticsId: string | null; statistics: boolean; uninstalledAt: string | null })[],
  span: ReturnType<typeof countedSpan>,
): CartNumbers {
  const known = new Set(stores.map(({ analyticsId }) => analyticsId));
  const found = use.filter(({ analyticsId }) => known.has(analyticsId));
  const added = found.map((one) => compareDays(one.added, span));
  const now = sum(added.map((one) => one.now));
  const off = stores.filter(({ statistics }) => !statistics);
  return {
    added:
      stores.length > 0 && off.length === stores.length && found.length === 0
        ? null
        : { now, before: span.complete ? sum(added.map((one) => one.before)) : null },
    since: span.complete ? null : span.before,
    days: daysOf(span.complete ? span : { ...span, before: span.from }, addUp(found.map((one) => one.added))),
    statisticsOff: off.filter(({ uninstalledAt }) => uninstalledAt === null).map(({ id, domain }) => ({ id, domain })),
  };
}
