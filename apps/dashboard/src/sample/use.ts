import { sharePlace } from '@insignia/application';
import type { StoreFacts, Switches } from '../data/dashboard.ts';
import { type DesignerUse, type Span, type StoreUse, sum, type UseSums } from '../data/numbers.ts';
import { FEATURES, type FeatureId, type FoundUse } from '../data/types.ts';
import { daysBetween, daysFrom } from '../lib/days.ts';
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

/** Every order had its design in the cart that day, and some designs weren't ordered. Around those, each store has as
 * many shoppers as its place in the list says, a little more every week. */
export function sampleUse(
  stores: readonly { id: string; from: string; until: string | null; orders: { [day: string]: number } }[],
  { before, from, until }: Span,
): DesignerUse {
  const end = Date.parse(until);
  const all = daysFrom(before, daysBetween(before, until)).map((day) => {
    const time = Date.parse(day);
    const busy = (WEEK[new Date(day).getUTCDay()] ?? 1) * Math.max(0.2, 1 - (end - time) / DAY / 200);
    return { day, at: (time / DAY) * 7, busy };
  });
  return {
    state: 'read',
    stores: stores.map((store, index): StoreUse => {
      const days = all.flatMap(({ day, at, busy }) => {
        if (day < store.from || (store.until && day > store.until)) return [];
        const wave = 1 + (((at + index * 3) % 5) - 2) / 12;
        const visits = Math.round((((index * 13) % 17) + 1) * busy * wave);
        const added = Math.ceil((store.orders[day] ?? 0) * 1.3) + Math.floor(visits * 0.06);
        return [{ day, opened: visits + Math.round(added / (0.2 + (index % 4) / 12)), added }];
      });
      const sums = (some: typeof days): UseSums => {
        const opened = sum(some.map((day) => day.opened));
        const added = sum(some.map((day) => day.added));
        const quantities = Math.round(added + (opened - added) * 0.4);
        return {
          opened,
          quantities,
          price: Math.round(added + (opened - added) * 0.17),
          left: quantities - added + Math.round((opened - quantities) * (0.4 + (index % 5) * 0.06)),
          // Not always rounded the same way, or many small stores together would show a growth that isn't there.
          failures: Object.fromEntries(
            FAILURES.map(([name, part]) => [name, Math.floor(opened * part + ((index * 7) % 10) / 10)]),
          ),
        };
      };
      return {
        analyticsId: store.id,
        added: Object.fromEntries(days.map(({ day, added }) => [day, added])),
        now: sums(days.filter(({ day }) => day >= from)),
        before: sums(days.filter(({ day }) => day < from)),
      };
    }),
  };
}

/** Most stores with a feature used it every few days. `givenOn`: the day that we gave it, when we did. */
export function sampleFeatureUse(
  stores: readonly StoreFacts[],
  { audiences, exceptions }: Switches,
  { from, until }: { from: string; until: string },
  givenOn: (storeId: string, feature: FeatureId) => string | null,
): FoundUse {
  const used = (feature: FeatureId) =>
    stores.flatMap(({ id: analyticsId, plan, statistics, uninstalledAt }) => {
      const place = sharePlace(feature, `use ${analyticsId}`);
      const own = exceptions.some(({ storeId, name }) => storeId === analyticsId && name === feature);
      const has =
        own || plan?.plan === 'pro' || (plan && sharePlace(feature, analyticsId) < Number(audiences[feature]));
      if (!has || !statistics || uninstalledAt || place % 5 < 2) return [];
      const [first, last, step] = [givenOn(analyticsId, feature) ?? from, 1 + (place % 6), 2 + (place % 4)];
      const days = daysFrom(from, daysBetween(from, until)).filter((day) => {
        const ago = daysBetween(day, until) - last;
        return day > first && ago >= 0 && ago % step === 0;
      });
      return days.length ? [{ analyticsId, days }] : [];
    });
  return { state: 'read', features: Object.fromEntries(FEATURES.map((feature) => [feature, used(feature)])) };
}
