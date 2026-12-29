import type { DesignerUse, StoreUse } from '../data/analytics.ts';
import { daysFrom } from '../lib/days.ts';
import { DAY } from '../lib/format.ts';

/** Quieter in the weekend. */
const WEEK = [0.6, 1, 0.95, 1.05, 1.15, 1.1, 0.7];
const FAILURES = [
  ['refused_file_too_large', 0.02],
  ['refused_unsupported_file_type', 0.013],
  ['error_upload_failed', 0.004],
  ['error_cart_rejected_stock', 0.003],
  ['error_crashed', 0.002],
  ['error_processing_timeout', 0.001],
] as const;

/** Each store has as many shoppers on a day as its place in the list says, a little more every week. */
export function sampleUse(
  stores: readonly { id: string; from: number; until: number }[],
  { from, until }: { from: string; until: string },
): DesignerUse {
  const all = daysFrom(from, Math.round((Date.parse(until) - Date.parse(from)) / DAY));
  const now = Date.parse(until);
  return {
    state: 'read',
    stores: stores.map((store, index): StoreUse => {
      const days = all.flatMap((day) => {
        const time = Date.parse(day);
        if (time < store.from || time > store.until) return [];
        const growth = 1 - (now - time) / DAY / 200;
        const wave = 1 + ((((time / DAY) * 7 + index * 3) % 5) - 2) / 12;
        const opened = Math.round((((index * 13) % 17) + 1) * (WEEK[new Date(day).getUTCDay()] ?? 1) * growth * wave);
        return [{ day, opened, added: Math.floor(opened * (0.12 + (index % 4) / 12)) }];
      });
      const opened = days.reduce((sum, day) => sum + day.opened, 0);
      const added = days.reduce((sum, day) => sum + day.added, 0);
      return {
        analyticsId: store.id,
        days,
        quantities: Math.round(added + (opened - added) * 0.4),
        price: Math.round(added + (opened - added) * 0.17),
        failures: Object.fromEntries(FAILURES.map(([name, part]) => [name, Math.round(opened * part)])),
      };
    }),
  };
}
