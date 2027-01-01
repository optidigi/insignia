import { LIST_PRICES } from '@insignia/contracts';
import { addDays, daysBetween, daysFrom, utcDay } from '../lib/days.ts';
import type { StoreFilter } from './filter.ts';
import { type Span, sum } from './numbers.ts';
import type { Plan, PlanChange, StoreRef } from './types.ts';

/** In cents per 30 days, which add up exactly. */
const cents = (amount: string) => Math.round(100 * Number(amount));
const PRICES: Record<Plan, number> = {
  none: 0,
  free: 0,
  standard: cents(LIST_PRICES.standard),
  pro: cents(LIST_PRICES.pro),
};
export const priceOf = (plan: Plan) => PRICES[plan] / 100;

/** Fewer days make no chart. */
export const MIN_DAYS = 7;

export const CAUSES = ['started', 'up', 'down', 'stopped'] as const;
export type Cause = (typeof CAUSES)[number];
/** In USD per 30 days. `filter`: with this filter it can't be known. */
export type IncomeHistory =
  | { state: 'filter' }
  | {
      state: 'read';
      /** The first day that is counted, when that is in the period, or with all time. Then `before` is null. */
      since: string | null;
      /** When the period began. */
      before: number | null;
      /** As it was at the end of each day, and today as it is now. */
      days: { day: string; total: number }[];
      /** `stores`: how many. `named`: those that aren't erased. */
      causes: { cause: Cause; stores: number; named: StoreRef[]; amount: number }[];
    };

function causeOf({ from, fromPaid, toPaid }: PlanChange, amount: number): Cause | null {
  // Where counting began.
  if (from === null) return null;
  if (fromPaid !== toPaid) return toPaid ? 'started' : 'stopped';
  return amount > 0 ? 'up' : amount < 0 ? 'down' : null;
}

/** Until now, as the income itself, so its period has a part of a day more than that of the other numbers.
 * `countedSince`: the first day of `changes`, also of the other view. */
export function countIncomeHistory(
  changes: readonly PlanChange[],
  {
    filter,
    span,
    stores,
    countedSince,
  }: {
    filter: StoreFilter;
    span: Span;
    /** That fit the filter. */
    stores: ReadonlyMap<string, StoreRef>;
    countedSince: string;
  },
): IncomeHistory {
  // The other filters ask for what a store is now, or for what an erased one can't tell.
  const { stores: names, ...others } = filter;
  if (Object.values(others).some(Boolean)) return { state: 'filter' };
  const rows = changes
    .filter(({ storeId }) => !names || (storeId !== null && stores.has(storeId)))
    .map((change) => {
      const amount = (change.toPaid ? PRICES[change.to] : 0) - (change.fromPaid ? PRICES[change.from ?? 'none'] : 0);
      return { storeId: change.storeId, day: utcDay(new Date(change.at)), amount, cause: causeOf(change, amount) };
    });
  const totalOf = (some: typeof rows) => sum(some.map(({ amount }) => amount)) / 100;
  const first = countedSince > span.from ? countedSince : span.from;
  const complete = span.before < span.from && countedSince < span.from;
  return {
    state: 'read',
    since: complete ? null : first,
    before: complete ? totalOf(rows.filter(({ day }) => day < span.from)) : null,
    days: daysFrom(first, daysBetween(first, addDays(span.until, 1))).map((day) => ({
      day,
      total: totalOf(rows.filter((row) => row.day <= day)),
    })),
    causes: CAUSES.map((cause) => {
      const some = rows.filter((row) => row.cause === cause && row.day >= span.from);
      const ids = new Set(some.flatMap(({ storeId }) => storeId ?? []));
      return {
        cause,
        stores: ids.size + some.filter(({ storeId }) => storeId === null).length,
        named: [...ids].flatMap((id) => stores.get(id) ?? []),
        amount: totalOf(some),
      };
    }),
  };
}
