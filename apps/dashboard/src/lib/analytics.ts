import type { Analytics, Early, Parts } from '../data/analytics.ts';
import type { Finding } from '../data/findings.ts';
import type { Share } from '../data/numbers.ts';
import type { StoreRef } from '../data/types.ts';
import { fullDay } from './days.ts';
import { failureNames } from './designer-words.ts';
import { count, signed } from './format.ts';
import type { Order, StoresView } from './stores.ts';
import { problemWords } from './words.ts';

const text = (value: number) => value.toLocaleString('en-GB');
export const wasText = (before: number) => `was ${text(before)}`;
export const dollars = (value: number) => `$${Math.round(value).toLocaleString('en-US')}`;
export const dollarsAndCents = (value: number) =>
  `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const partText = ({ part, of, percent }: Share) =>
  percent === null ? `${text(part)} of ${text(of)}` : `${percent}%`;
const has = (stores: readonly unknown[]) => `${count(stores.length, 'store')} ${stores.length === 1 ? 'has' : 'have'}`;

export function paysText({ paying, unknown }: Analytics['income']): string {
  const pay = paying.part === 1 ? 'pays' : 'pay';
  if (unknown.length) return `${text(paying.part)} ${pay} · ${count(unknown.length, 'plan')} not known`;
  return paying.part ? `${count(paying.part, 'store')} ${pay}, at list price` : 'no store pays yet';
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
  /** The number that explains it. */
  show: StoresView['show'];
};
/** A finding in words. `alone`: it is about the only store there is, so it needs no name. */
export function findingWords(finding: Finding, alone: boolean): FindingWords {
  switch (finding.rule) {
    case 'stopped-selling': {
      const { stores } = finding;
      const one = stores.length === 1;
      return {
        icon: 'down',
        tone: 'bad',
        says: `${alone ? 'This store' : count(stores.length, 'store')} sold before and ${one ? 'sells' : 'sell'} nothing now`,
        names: stores.map(({ before, cause, ...store }) => ({
          store,
          note: [wasText(before), cause && problemWords[cause].title(null, 1)].filter(Boolean).join(' · '),
        })),
        stores,
        order: '-change',
        show: 'selling',
      };
    }
    case 'orders-changed': {
      const { change, stores, spread, orders } = finding;
      const up = change > 0;
      const most = {
        1: 'Most of it is one store',
        2: 'Two stores make up most of it',
        3: 'Three stores make up most of it',
      };
      const who = spread
        ? `, spread over ${count(spread.length, 'store')}`
        : stores.length
          ? `. ${most[stores.length as 1]}`
          : '';
      return {
        icon: up ? 'up' : 'down',
        tone: up ? 'good' : 'wait',
        says: `Orders are ${up ? 'up' : 'down'} ${text(Math.abs(change))}${who}`,
        ...(!spread &&
          stores.length > 0 && {
            short: `Orders are ${up ? 'up' : 'down'} ${text(Math.abs(change))}, most at ${count(stores.length, 'store')}`,
          }),
        names: stores.map(({ change: own, ...store }) => ({ store, note: signed(own) })),
        about: `${text(orders.now)}, ${wasText(orders.before)}`,
        stores: spread ?? stores,
        order: up ? 'change' : '-change',
        show: 'orders',
      };
    }
    case 'more-failures': {
      const { failure, times, at, stores } = finding;
      return {
        icon: 'file',
        tone: 'wait',
        says: `${failureNames[failure]} came up ${count(times.now, 'time')}, ${wasText(times.before)}`,
        names: stores.map(({ times: own, ...store }) => ({ store, note: count(own, 'time') })),
        about: `At ${count(at.length, 'store')}`,
        stores: at,
        order: 'orders',
        show: 'cart',
      };
    }
    case 'last-step': {
      const { step, share, was, stores } = finding;
      return {
        icon: 'image',
        says: `Shoppers leave most often at ${step}: ${partText(share)}${was ? `, was ${partText(was)}` : ''}`,
        short: `Left most often at ${step}: ${partText(share)}`,
        names: stores.map(({ share: own, ...store }) => ({ store, note: partText(own) })),
        about: `${text(share.part)} of the ${text(share.of)} we know of`,
        stores,
        order: 'orders',
        show: 'cart',
      };
    }
    case 'selling-less': {
      const { stores } = finding;
      return {
        icon: 'down',
        tone: 'wait',
        says: `${count(stores.length, 'store')} ${stores.length === 1 ? 'sells' : 'sell'} half of before or less`,
        names: stores.map(({ orders, ...store }) => ({
          store,
          note: `${text(orders.now)}, ${wasText(orders.before)}`,
        })),
        stores,
        order: '-change',
        show: 'orders',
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
        show: 'new',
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
        show: 'income',
      };
    }
    case 'biggest-store': {
      const { share, others, stores } = finding;
      return {
        icon: 'store',
        says: `One store makes ${partText(share)} of all orders`,
        names: stores.map((store) => ({
          store,
          note: `${text(share.part)}; all others ${text(others.now)}, ${wasText(others.before)}`,
        })),
        stores,
        order: 'orders',
        show: 'orders',
      };
    }
  }
}

const missingNames = { shoppers: 'what shoppers do', plans: 'which Free stores wanted a second product' };
/** What the findings can't be about. */
export const missingText = ({ missing }: Pick<Analytics, 'missing'>): string =>
  missing.length ? `PostHog didn’t tell us ${missing.map((part) => missingNames[part]).join(' and ')}.` : '';
/** After "Nothing stands out". */
export function nothingText({ missing, cart }: Pick<Analytics, 'missing' | 'cart'>): string {
  if (missing.length) return missingText({ missing });
  return cart.state === 'read' && cart.since
    ? `Shoppers are counted since ${fullDay(cart.since)}, so there is nothing to compare them with yet.`
    : '';
}

const earlyNames: Record<keyof Parts, string> = {
  shoppers: 'Where shoppers stop',
  failures: 'What gets in their way',
  newStores: 'How far new stores are',
  firstOrder: 'How fast the first order comes',
  kept: 'How many keep selling',
  staying: 'How many stores stay',
  biggest: 'What hangs on a few stores',
  moves: 'Who changes plan',
};
export const earlyText = ({ part, needs, of, has: now }: Early & { part: keyof Parts }) => ({
  name: earlyNames[part],
  needs: `From ${needs === 1 ? '1 new store' : `${needs} ${of}`}. Now ${text(now)}.`,
});
