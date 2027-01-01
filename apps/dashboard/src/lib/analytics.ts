import type { UninstallReason } from '@insignia/contracts';
import type { Analytics, Early, Need, Parts } from '../data/analytics.ts';
import type { Finding } from '../data/findings.ts';
import type { Period, Share } from '../data/numbers.ts';
import type { StoreRef } from '../data/types.ts';
import { fullDay } from './days.ts';
import { failureNames } from './designer-words.ts';
import { count, signed } from './format.ts';
import type { Order, StoresView } from './stores.ts';
import { problemWords } from './words.ts';

const text = (value: number) => value.toLocaleString('en-GB');
/** Nothing without a period before. */
export const wasText = (before: number | null) => (before === null ? '' : `was ${text(before)}`);
/** After "No new stores" and the like. */
export const inPeriod = (period: Period) => (period === 'all' ? '' : ` in these ${period} days`);
export const dollars = (value: number) => `$${Math.round(value).toLocaleString('en-US')}`;
export const partText = ({ part, of, percent }: Share) =>
  percent === null ? `${text(part)} of ${text(of)}` : `${percent}%`;
const has = (stores: readonly unknown[]) => `${count(stores.length, 'store')} ${stores.length === 1 ? 'has' : 'have'}`;

/** Under the income: what it was, or as long as that isn't known, what the number leaves out. */
export function incomeNote({ paying, unknown, history }: Analytics['income']): string {
  const pay = `${count(paying.part, 'store')} ${paying.part === 1 ? 'pays' : 'pay'}`;
  if (history.state === 'read' && history.before !== null) return `was ${dollars(history.before)} · ${pay}`;
  return unknown.length ? `${pay}, ${unknown.length} unknown` : `${pay}, list price`;
}

export type FindingWords = {
  icon: 'up' | 'down' | 'file' | 'image' | 'clock' | 'store' | 'plan';
  tone?: 'good' | 'wait' | 'bad';
  says: string;
  /** The same on one line of a phone, when `says` is too long for that. */
  short?: string;
  names: { store: StoreRef; note: string }[];
  /** Instead of names. */
  about?: string;
  /** All of whom it is about. */
  stores: readonly StoreRef[];
  order: Order;
  /** Where Analytics explains it. */
  at: Pick<Partial<StoresView>, 'part' | 'show'>;
};
/** A finding in words. `alone`: it is about the only store there is, so it needs no name. */
export function findingWords(finding: Finding, alone: boolean): FindingWords {
  switch (finding.rule) {
    case 'stopped-selling': {
      const { stores } = finding;
      return {
        icon: 'down',
        tone: 'bad',
        says: `${alone ? 'This store' : count(stores.length, 'store')} stopped selling`,
        names: stores.map(({ before, cause, ...store }) => ({
          store,
          note: [wasText(before), cause && problemWords[cause].title(null, 1)].filter(Boolean).join(' · '),
        })),
        stores,
        order: '-change',
        at: { show: 'selling' },
      };
    }
    case 'orders-changed': {
      const { change, stores, spread, orders } = finding;
      const up = change > 0;
      const who = spread
        ? `, at ${count(spread.length, 'store')}`
        : stores.length
          ? `, most at ${count(stores.length, 'store')}`
          : '';
      return {
        icon: up ? 'up' : 'down',
        tone: up ? 'good' : 'wait',
        says: `${text(Math.abs(change))} ${up ? 'more' : 'fewer'} orders${who}`,
        names: stores.map(({ change: own, ...store }) => ({ store, note: signed(own) })),
        about: `${text(orders.now)}, ${wasText(orders.before)}`,
        stores: spread ?? stores,
        order: up ? 'change' : '-change',
        at: { show: 'orders' },
      };
    }
    case 'more-failures': {
      const { failure, times, at, stores } = finding;
      return {
        icon: 'file',
        tone: 'wait',
        says: `${failureNames[failure]}: ${count(times.now, 'time')}, ${wasText(times.before)}`,
        names: stores.map(({ times: own, ...store }) => ({ store, note: count(own, 'time') })),
        about: `At ${count(at.length, 'store')}`,
        stores: at,
        order: 'orders',
        at: { part: 'shoppers' },
      };
    }
    case 'last-step': {
      const { step, share, was, stores } = finding;
      return {
        icon: 'image',
        says: `Shoppers leave most at ${step}: ${partText(share)}${was ? `, was ${partText(was)}` : ''}`,
        short: `Shoppers leave most at ${step}: ${partText(share)}`,
        names: stores.map(({ share: own, ...store }) => ({ store, note: partText(own) })),
        about: `${text(share.part)} of ${text(share.of)} times`,
        stores,
        order: 'orders',
        at: { part: 'shoppers' },
      };
    }
    case 'selling-less': {
      const { stores } = finding;
      return {
        icon: 'down',
        tone: 'wait',
        says: `${count(stores.length, 'store')} ${stores.length === 1 ? 'sells' : 'sell'} half as much as before, or less`,
        names: stores.map(({ orders, ...store }) => ({
          store,
          note: `${text(orders.now)}, ${wasText(orders.before)}`,
        })),
        stores,
        order: '-change',
        at: { show: 'orders' },
      };
    }
    case 'nothing-live': {
      const { stores } = finding;
      return {
        icon: 'clock',
        tone: 'wait',
        says: alone ? 'Nothing is live after 14 days' : `${has(stores)} nothing live after 14 days`,
        names: stores.map(({ days, ...store }) => ({ store, note: count(days, 'day') })),
        about: `Installed ${count(stores[0]?.days ?? 0, 'day')} ago`,
        stores,
        order: 'installed',
        at: { part: 'growth' },
      };
    }
    case 'second-product': {
      const { stores } = finding;
      return {
        icon: 'plan',
        says: alone
          ? 'This Free store wanted a second product'
          : `${count(stores.length, 'Free store')} wanted a second product`,
        names: stores.map((store) => ({ store, note: '' })),
        stores,
        order: 'plan',
        at: { part: 'growth' },
      };
    }
    case 'biggest-store': {
      const { share, others, stores } = finding;
      return {
        icon: 'store',
        says: `1 store has ${partText(share)} of all orders`,
        names: stores.map((store) => ({
          store,
          note: [`${text(share.part)}; all others ${text(others.now)}`, wasText(others.before)]
            .filter(Boolean)
            .join(', '),
        })),
        stores,
        order: 'orders',
        at: { show: 'orders' },
      };
    }
  }
}

const missingNames = { shoppers: 'shoppers', refusals: 'Free stores that wanted a second product' };
/** What the findings can't be about. */
export const missingText = ({ missing }: Pick<Analytics, 'missing'>): string =>
  missing.length ? `PostHog doesn’t answer. Missing: ${missing.map((part) => missingNames[part]).join(', ')}.` : '';
/** After "Nothing stands out". */
export function nothingText({ missing, cart }: Pick<Analytics, 'missing' | 'cart'>): string {
  if (missing.length) return missingText({ missing });
  return cart.state === 'read' && cart.since ? `Shoppers counted since ${fullDay(cart.since)}.` : '';
}

const reasonNames: Record<UninstallReason, string> = {
  features: 'Misses a feature',
  too_expensive: 'Too expensive',
  not_using: 'Not using it now',
  closing_or_pausing: 'Store is closing',
  testing_apps: 'Trying several apps',
  not_working: 'Doesn’t work in the store',
  support: 'Unhappy with our help',
  other: 'Other',
};
export const reasonName = (reason: UninstallReason | null) => (reason ? reasonNames[reason] : 'Reason not known');

const earlyNames: Record<keyof Parts, string> = {
  shoppers: 'Where shoppers stop',
  failures: 'Problems for shoppers',
  newStores: 'New stores',
  refused: 'What stops publishing',
  firstOrder: 'Days to the first order',
  kept: 'Stores that keep selling',
  staying: 'Stores that stay',
  biggest: 'Biggest stores',
  liveProducts: 'Live products per store',
  left: 'Why stores left',
};
/** What is counted, for one and for more. */
const needNames: Record<Need, [one: string, many: string]> = {
  openings: ['Designer opening', 'Designer openings'],
  'new stores': ['new store', 'new stores'],
  'removed stores': ['removed store', 'removed stores'],
  'stores installed over 30 days ago': ['store installed 30+ days ago', 'stores installed 30+ days ago'],
  'stores that sold before': ['store that sold before', 'stores that sold before'],
  'stores of one month, 90 days later': [
    'store installed in the same month, 90+ days ago',
    'stores installed in the same month, 90+ days ago',
  ],
  'stores that sell': ['store that sells', 'stores that sell'],
  stores: ['store', 'stores'],
  orders: ['order', 'orders'],
};
export const earlyText = ({ part, needs, of, has: now }: Early & { part: keyof Parts }) => ({
  name: earlyNames[part],
  needs: `${count(now, ...needNames[of])}${needs > 1 ? ` · shown from ${needs}` : ''}`,
});
