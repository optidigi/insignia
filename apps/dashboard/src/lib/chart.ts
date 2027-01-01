import type { Period } from '../data/numbers.ts';

/** Round lines up to the first one that is at least `most`: three or four. */
export function scaleOf(most: number): { top: number; lines: number[] } {
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, most / 2)));
  const step = Math.max(1, [1, 2, 5, 10].map((one) => one * unit).find((one) => most / one <= 3) ?? unit * 10);
  const top = Math.ceil(most / step) * step;
  return { top, lines: Array.from({ length: Math.round(top / step) + 1 }, (_, at) => at * step) };
}

/** The days of a chart, ninety of them per week. The last week is whole, so the first one can be shorter. */
export function partsOf<Day>(days: readonly Day[], period: Period): Day[][] {
  const size = period === 90 ? 7 : 1;
  const parts: Day[][] = [];
  for (let end = days.length; end > 0; end -= size) parts.unshift(days.slice(Math.max(0, end - size), end));
  return parts;
}
