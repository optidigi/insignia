import { daysBetween, utcDay } from '../lib/days.ts';
import {
  type Compared,
  countFailures,
  type DesignerFailure,
  LAST_STEPS,
  type LastStep,
  lastSteps,
  type Share,
  type Span,
  type StoreRow,
  share,
  sum,
  type Tally,
  type UseSums,
} from './numbers.ts';
import type { Problem, ProblemKind, StoreRef } from './types.ts';

export type StoreChange = StoreRef & { change: number };
export type WaitingStore = StoreRef & { days: number };
/** One sentence, in the order of `findFindings`. `stores`: whom it names, the most important first. No other finding
 * names them. */
export type Finding =
  /** They sold in the period before and nothing now. `cause`: a problem that we know of and that isn't in To do. */
  | { rule: 'stopped-selling'; stores: (StoreRef & { before: number; cause: ProblemKind | null })[] }
  /** `stores`: the fewest, at most three, that make at least half of it. `spread`: when it takes more, all that went the
   * same way; `stores` are then the first three. Nobody is named when there is one store or another finding has them. */
  | { rule: 'orders-changed'; orders: Compared; change: number; stores: StoreChange[]; spread: StoreRef[] | null }
  /** `stores`: the one with at least half of them, if any. `at`: where it came up, the most often first. */
  | { rule: 'more-failures'; failure: DesignerFailure; times: Compared; at: StoreRef[]; stores: StoreTimes[] }
  /** `was`: only when it clearly changed. `stores`: where clearly more leave at this step than elsewhere. */
  | { rule: 'last-step'; step: LastStep; share: Share; was: Share | null; stores: (StoreRef & { share: Share })[] }
  | { rule: 'selling-less'; stores: (StoreRef & { orders: Compared })[] }
  /** `days`: since it was installed for the first time. */
  | { rule: 'nothing-live'; stores: WaitingStore[] }
  /** On Free now, and refused a second product. */
  | { rule: 'second-product'; stores: StoreRef[] }
  /** `others`: the orders without it. */
  | { rule: 'biggest-store'; share: Share; others: Tally; stores: StoreRef[] };
type StoreTimes = StoreRef & { times: number };

/** What the shoppers of one store did, in both periods. */
export type StoreShoppers = { store: StoreRef; added: Compared; now: UseSums; before: UseSums };
export type FindingFacts = {
  /** All that fit the filter, also the ones that left. */
  stores: readonly StoreRow[];
  orders: Tally;
  /** Empty when they can't be read. */
  shoppers: readonly StoreShoppers[];
  /** Whether the shoppers of the period before were counted on all of its days. */
  shoppersComplete: boolean;
  nothingLive: readonly WaitingStore[];
  /** Null when that can't be read. */
  wanted: ReadonlySet<string> | null;
  /** Those with a problem in To do. */
  toDo: ReadonlySet<string>;
  problems: readonly Pick<Problem, 'store' | 'kind'>[];
};

export const reference = ({ id, domain }: StoreRef): StoreRef => ({ id, domain });
export const isInstalled = ({ uninstalledAt }: { uninstalledAt: string | null }) => uninstalledAt === null;
/** What keeps a whole store from selling. */
const CAUSES: readonly ProblemKind[] = [
  'connection-lost',
  'store-frozen',
  'store-locked',
  'store-blocked',
  'store-closed',
  'publish-stopped',
  'publish-conflict',
];
const difference = ({ now, before }: Compared) => now - before;
/** More than chance: with nothing changed, counts of this size differ so much less than once in 300 times. */
const isBeyondChance = (count: Compared) => difference(count) ** 2 >= 9 * (count.now + count.before);
const isClear = (count: Compared) =>
  Math.abs(difference(count)) >= 10 && 5 * Math.abs(difference(count)) >= count.before && isBeyondChance(count);

/** New in the period, at least 14 days ago, still here, and no product is live. The longest first. */
export const withNothingLive = (stores: readonly StoreRow[], { from, until }: Span): WaitingStore[] =>
  stores
    .filter((store) => isInstalled(store) && !store.liveProducts)
    .map((store) => ({ ...reference(store), days: daysBetween(utcDay(new Date(store.firstInstalledAt)), until) }))
    .filter(({ days }) => days >= 14 && days <= daysBetween(from, until))
    .sort((a, b) => b.days - a.days);

/** Every store that moved, with what moved it the most first. */
export function sortChanges(changes: readonly StoreChange[], way: 1 | -1): StoreChange[] {
  return changes.filter(({ change }) => change * way > 0).sort((a, b) => way * (b.change - a.change));
}

/** Where a failure came up, the most often first. */
export const storesWith = (shoppers: readonly StoreShoppers[], failure: DesignerFailure): StoreTimes[] =>
  shoppers
    .map((one) => ({ ...reference(one.store), times: one.now.failures[failure] ?? 0 }))
    .filter((one) => one.times)
    .sort((a, b) => b.times - a.times);

type Rule = (facts: FindingFacts, isFree: (store: StoreRef) => boolean) => Finding | null;
const RULES: readonly Rule[] = [
  function stoppedSelling({ stores, toDo, problems }) {
    const stopped = stores
      .filter((store) => isInstalled(store) && store.orders.before >= 5 && !store.orders.now && !toDo.has(store.id))
      .sort((a, b) => b.orders.before - a.orders.before)
      .map((store) => ({
        ...reference(store),
        before: store.orders.before,
        cause: problems.find((one) => one.store?.id === store.id && CAUSES.includes(one.kind))?.kind ?? null,
      }));
    return stopped.length ? { rule: 'stopped-selling', stores: stopped } : null;
  },
  function ordersChanged({ stores, orders: { now, before } }, isFree) {
    if (before === null) return null;
    const orders = { now, before };
    if (!isClear(orders)) return null;
    const change = difference(orders);
    const found = { rule: 'orders-changed', orders, change, stores: [], spread: null } as const;
    if (stores.length === 1) return { ...found, stores: [] };
    const changes = stores.map((store) => ({ ...reference(store), change: difference(store.orders) }));
    const same = sortChanges(changes, change > 0 ? 1 : -1);
    const makesHalf = (count: number) =>
      2 * Math.abs(sum(same.slice(0, count).map((one) => one.change))) >= Math.abs(change);
    const few = [1, 2, 3].find(makesHalf);
    if (!few) return { ...found, stores: same.filter(isFree).slice(0, 3), spread: same.map(reference) };
    const most = same.slice(0, few);
    return { ...found, stores: most.every(isFree) ? most : [] };
  },
  function moreFailures({ shoppers, shoppersComplete }, isFree) {
    if (!shoppersComplete) return null;
    const openings = {
      now: sum(shoppers.map(({ now }) => now.opened)),
      before: sum(shoppers.map(({ before }) => before.opened)),
    };
    const earlier = countFailures(shoppers.map(({ before }) => before));
    for (const { failure, times: now } of countFailures(shoppers.map((one) => one.now))) {
      const times = { now, before: earlier.find((one) => one.failure === failure)?.times ?? 0 };
      if (now < 20 || now < times.before || !isClear(times)) continue;
      // More shoppers alone aren't a finding: its share of the openings is at least a fifth higher too.
      if (!openings.before || 5 * now * openings.before < 6 * times.before * openings.now) continue;
      const at = storesWith(shoppers, failure);
      const most = at.filter((one) => 2 * one.times >= now && isFree(one)).slice(0, 1);
      return { rule: 'more-failures', failure, times, at: at.map(reference), stores: shoppers.length > 1 ? most : [] };
    }
    return null;
  },
  function lastStep({ shoppers, shoppersComplete }, isFree) {
    const leaving = shoppers.map(({ store, added, now, before }) => ({
      store,
      now: lastSteps(now, added.now),
      before: lastSteps(before, added.before),
    }));
    const known = (steps: Record<LastStep, number>) => sum(Object.values(steps));
    const total = (when: 'now' | 'before', step: LastStep) => sum(leaving.map((one) => one[when][step]));
    const all = sum(leaving.map(({ now }) => known(now)));
    const [first, next] = LAST_STEPS.map((step) => ({ step, left: total('now', step) })).sort(
      (a, b) => b.left - a.left,
    );
    if (all < 100 || !first || !next || 10 * (first.left - next.left) < all) return null;
    const { step } = first;
    const [now, before] = [
      share(first.left, all),
      share(total('before', step), sum(leaving.map((one) => known(one.before)))),
    ];
    const stores = leaving
      .map((one) => ({ ...reference(one.store), share: share(one.now[step], known(one.now)) }))
      .filter((one) => one.share.of >= 30 && one.share.part / one.share.of >= now.part / now.of + 0.1 && isFree(one))
      .sort((a, b) => b.share.part - a.share.part);
    return {
      rule: 'last-step',
      step,
      share: now,
      was: shoppersComplete && isOtherShare(now, before) ? before : null,
      stores,
    };
  },
  function sellingLess({ stores }, isFree) {
    if (stores.length === 1) return null;
    const less = stores
      // Nothing at all is for the first rule, or already in To do.
      .filter(({ orders }) => orders.now && orders.before >= 10 && 2 * orders.now <= orders.before)
      .filter((store) => isInstalled(store) && isBeyondChance(store.orders) && isFree(store))
      .sort((a, b) => difference(a.orders) - difference(b.orders))
      .map((store) => ({ ...reference(store), orders: store.orders }));
    return less.length ? { rule: 'selling-less', stores: less } : null;
  },
  function waitingLong({ nothingLive }, isFree) {
    const stores = nothingLive.filter(isFree);
    return stores.length ? { rule: 'nothing-live', stores } : null;
  },
  function secondProduct({ stores, wanted }, isFree) {
    const found = stores.filter(
      (store) => isInstalled(store) && store.plan?.plan === 'free' && wanted?.has(store.id) && isFree(store),
    );
    return found.length ? { rule: 'second-product', stores: found.map(reference) } : null;
  },
  function biggestStore({ stores, orders }, isFree) {
    const selling = stores.filter((store) => isInstalled(store) && store.orders.now);
    const [biggest] = selling.sort((a, b) => b.orders.now - a.orders.now);
    if (!biggest || selling.length < 5 || orders.now < 50 || 5 * biggest.orders.now < 2 * orders.now) return null;
    if (!isFree(biggest)) return null;
    const others = {
      now: orders.now - biggest.orders.now,
      before: orders.before && orders.before - biggest.orders.before,
    };
    return {
      rule: 'biggest-store',
      share: share(biggest.orders.now, orders.now),
      others,
      stores: [reference(biggest)],
    };
  },
];
/** 5 points, and 3 standard errors. */
function isOtherShare(now: Share, before: Share): boolean {
  if (now.percent === null || before.percent === null) return false;
  const [a, b] = [now.part / now.of, before.part / before.of];
  const error = Math.sqrt((a * (1 - a)) / now.of + (b * (1 - b)) / before.of);
  return Math.abs(a - b) >= 0.05 && Math.abs(a - b) >= 3 * error;
}

/** What stands out, by fixed rules: at most three, and a store is named in the first that it fits. They say what
 * happened and where, never why. */
export function findFindings(facts: FindingFacts): Finding[] {
  const findings: Finding[] = [];
  const named = new Set<string>();
  for (const rule of RULES) {
    if (findings.length === 3) break;
    const finding = rule(facts, ({ id }) => !named.has(id));
    if (!finding) continue;
    findings.push(finding);
    for (const { id } of finding.stores) named.add(id);
  }
  return findings;
}
