import type { Period } from '../data/numbers.ts';

/** The days of a chart, ninety of them per week. The last week is whole, so the first one can be shorter. */
export function partsOf<Day>(days: readonly Day[], period: Period): Day[][] {
  const size = period === 90 ? 7 : 1;
  const parts: Day[][] = [];
  for (let end = days.length; end > 0; end -= size) parts.unshift(days.slice(Math.max(0, end - size), end));
  return parts;
}
