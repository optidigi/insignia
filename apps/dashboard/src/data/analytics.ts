import type { UsageProperties } from '@insignia/contracts';
import { addDays, dayOf, daysBetween, daysFrom, utcDay, weeks } from '../lib/days.ts';
import { DAY } from '../lib/format.ts';
import type { StoreRef } from './types.ts';

export const PERIODS = [7, 30, 90] as const;
export type Period = (typeof PERIODS)[number];

/** One installation of a store. A store that comes back has another one, which isn't its `first`. */
export type Installation = {
  storeId: string;
  first: boolean;
  installedAt: string;
  uninstalledAt: string | null;
  /** The store's data is gone, and with it whether it was one of our own test stores. */
  erased: boolean;
};
export type DesignerFailure = Extract<
  keyof UsageProperties<'designer_day_counted'>,
  `refused_${string}` | `error_${string}`
>;
/** What one store's shoppers did in the Designer in a period. `analyticsId` is how PostHog knows the store. */
export type StoreUse = {
  analyticsId: string;
  days: { day: string; opened: number; added: number }[];
  quantities: number;
  price: number;
  failures: { [failure in DesignerFailure]?: number };
};
/** `off`: no key for it. `failed`: no answer. */
export type DesignerUse = { state: 'off' | 'failed' } | { state: 'read'; stores: StoreUse[] };

export type Step = 'setup' | 'live' | 'order';
type Compared = { now: number; before: number };
export type StoreCounts = {
  added: Compared;
  removed: Compared;
  /** Stores that came back, each once. */
  returned: number;
  /** Stores in these numbers whose data is gone. */
  erased: number;
  bars: { days: string[]; installed: number; removed: number }[];
  /** The stores that were new in the period. */
  newStores: { id: string; erased: boolean }[];
};
export type Shoppers = {
  days: { day: string; opened: number; added: number }[];
  steps: { opened: number; quantities: number; price: number; added: number };
  /** The five most frequent. */
  failures: { failure: DesignerFailure; times: number }[];
  /** At most five. */
  busiest: { store: StoreRef; opened: number; added: number }[];
};
export type Analytics = {
  /** Installed, or left without being erased. */
  known: number;
  /** Whether there ever was one, also erased. */
  ever: boolean;
  installed: number;
  testStores: number;
  stores: Omit<StoreCounts, 'newStores'>;
  /** Of the new stores. Left out of the steps, because we can't tell how far they got: who removed Insignia before
   * a first order (`gaveUp`; an uninstall also takes the products off), and who is `erased`. */
  started: { installed: number; setup: number; live: number; order: number; gaveUp: number; erased: number };
  /** At most five installed stores, the longest first. */
  stuck: { store: StoreRef; lacks: Step; days: number }[];
  shoppers: { state: 'off' | 'failed' } | ({ state: 'read' } & Shoppers);
  /** The first day with numbers, when the period reaches further back. */
  countedSince: string | null;
  statisticsOff: number;
};

/** Merchants, or our own test stores. An erased store counts as a merchant, because nothing says that it wasn't. */
export function countStores(
  installations: readonly Installation[],
  testStores: readonly string[],
  { now, period, test }: { now: Date; period: Period; test: boolean },
): StoreCounts {
  const from = addDays(dayOf(now), 1 - period);
  const before = addDays(from, -period);
  const ours = installations
    .filter(({ storeId, erased }) => (!erased && testStores.includes(storeId)) === test)
    .map((one) => ({ ...one, start: dayOf(one.installedAt), end: one.uninstalledAt && dayOf(one.uninstalledAt) }));
  const compare = (found: (string | null)[]): Compared => ({
    now: found.filter((day) => day && day >= from).length,
    before: found.filter((day) => day && day >= before && day < from).length,
  });
  const first = ours.filter((one) => one.first);
  const days = daysFrom(from, period);
  const counted = ours.filter(({ start, end }) => start >= before || (end && end >= before));
  return {
    added: compare(first.map(({ start }) => start)),
    removed: compare(ours.map(({ end }) => end)),
    returned: new Set(ours.filter((one) => !one.first && one.start >= from).map(({ storeId }) => storeId)).size,
    erased: new Set(counted.filter(({ erased }) => erased).map(({ storeId }) => storeId)).size,
    bars: (period === 7 ? days.map((day) => [day]) : weeks(days)).map((part) => ({
      days: part,
      installed: ours.filter(({ start }) => part.includes(start)).length,
      removed: ours.filter(({ end }) => end && part.includes(end)).length,
    })),
    newStores: first.filter(({ start }) => start >= from).map(({ storeId, erased }) => ({ id: storeId, erased })),
  };
}

type Progress = { setUpProducts: number; liveProducts: number; orders: { total: number } };
/** The first step that a store hasn't reached. Whoever sold something got through the earlier ones. */
export function lacking({ setUpProducts, liveProducts, orders }: Progress): Step | null {
  if (orders.total) return null;
  if (liveProducts) return 'order';
  return setUpProducts ? 'live' : 'setup';
}
export function countStarted(stores: readonly (Progress & { uninstalledAt: string | null })[]) {
  const followed = stores.filter(({ uninstalledAt, orders }) => uninstalledAt === null || orders.total > 0);
  const lacks = followed.map(lacking);
  const setup = lacks.filter((step) => step !== 'setup');
  const live = setup.filter((step) => step !== 'live');
  return {
    installed: followed.length,
    setup: setup.length,
    live: live.length,
    order: live.filter((step) => step !== 'order').length,
    gaveUp: stores.length - followed.length,
  };
}
export const stuckLongest = (stores: readonly (StoreRef & Progress & { installedAt: string })[], now: Date) =>
  stores
    .flatMap((store) => {
      const lacks = lacking(store);
      return lacks ? [{ store, lacks, days: Math.floor((now.getTime() - Date.parse(store.installedAt)) / DAY) }] : [];
    })
    .sort((a, b) => a.store.installedAt.localeCompare(b.store.installedAt))
    .slice(0, 5)
    .map(({ store: { id, domain }, ...stuck }) => ({ store: { id, domain }, ...stuck }));

/** PostHog has whole UTC days, sent the day after: the last one is yesterday. */
export function usePeriod(now: Date, period: Period, countedSince: string) {
  const until = utcDay(now);
  const from = addDays(until, -period);
  return { from: from < countedSince ? countedSince : from, until, cut: from < countedSince };
}
export function countShoppers(
  use: readonly StoreUse[],
  stores: readonly (StoreRef & { analyticsId: string | null })[],
  { from, until }: { from: string; until: string },
): Shoppers {
  const known = new Map(stores.map(({ id, domain, analyticsId }) => [analyticsId, { id, domain }]));
  const found = use.flatMap((one) => {
    const store = known.get(one.analyticsId);
    if (!store) return [];
    const sum = (of: 'opened' | 'added') => one.days.reduce((total, day) => total + day[of], 0);
    return [{ ...one, store, opened: sum('opened'), added: sum('added') }];
  });
  const total = (of: 'opened' | 'quantities' | 'price' | 'added') => found.reduce((sum, one) => sum + one[of], 0);
  const days = new Map(daysFrom(from, daysBetween(from, until)).map((day) => [day, { day, opened: 0, added: 0 }]));
  const failures = new Map<DesignerFailure, number>();
  for (const one of found) {
    for (const { day, opened, added } of one.days) {
      const sum = days.get(day);
      if (!sum) continue;
      sum.opened += opened;
      sum.added += added;
    }
    for (const [name, times] of Object.entries(one.failures)) {
      const failure = name as DesignerFailure;
      if (times) failures.set(failure, (failures.get(failure) ?? 0) + times);
    }
  }
  return {
    days: [...days.values()],
    steps: { opened: total('opened'), quantities: total('quantities'), price: total('price'), added: total('added') },
    failures: [...failures]
      .map(([failure, times]) => ({ failure, times }))
      .sort((a, b) => b.times - a.times || a.failure.localeCompare(b.failure))
      .slice(0, 5),
    busiest: found
      .filter(({ opened }) => opened > 0)
      .sort((a, b) => b.opened - a.opened || b.added - a.added || a.store.domain.localeCompare(b.store.domain))
      .slice(0, 5)
      .map(({ store, opened, added }) => ({ store, opened, added })),
  };
}
