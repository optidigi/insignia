import type { FeatureStart } from '@insignia/application';
import { addDays, daysBetween, utcDay } from '../lib/days.ts';

/** So many days next to each other say enough. */
export const ENOUGH = 28;
/** How far back orders are read, in whole UTC days (`StoreFacts.orders`). */
const ORDERS_KEPT = 180;

export type Gift = {
  start: FeatureStart;
  /** Of this installation. */
  installedAt: string;
  orders: { [day: string]: number };
};
/** The orders of one store before and since it was given a feature, over as many whole UTC days. */
export type Helped = {
  /** The UTC day it was given. That day is in neither number. */
  given: string;
  /** How many days each number is about. */
  days: number;
  /** Null when it can't be known, or wouldn't be fair (`tooNew`). */
  before: number | null;
  since: number | null;
  /** Installed less than `days` before it was given. */
  tooNew: boolean;
  /** The first day on which there are `ENOUGH` days to compare. */
  enoughOn: string;
  /** Paused in between, for the last time until then. */
  resumedAt: string | null;
};

export function countHelp({ start, installedAt, orders }: Gift, now: Date): Helped {
  const today = utcDay(now);
  const given = utcDay(new Date(start.since));
  const first = addDays(given, 1);
  const days = Math.min(ENOUGH, daysBetween(first, today));
  const sum = (from: string, until: string) =>
    Object.entries(orders).reduce((total, [day, count]) => total + (day >= from && day < until ? count : 0), 0);
  const known = (from: string) => days > 0 && from >= addDays(today, -ORDERS_KEPT);
  const tooNew = daysBetween(utcDay(new Date(installedAt)), given) < days;
  const from = addDays(given, -days);
  return {
    given,
    days,
    before: known(from) && !tooNew ? sum(from, given) : null,
    since: known(first) ? sum(first, addDays(first, days)) : null,
    tooNew,
    enoughOn: addDays(first, ENOUGH),
    resumedAt: start.resumedAt,
  };
}
