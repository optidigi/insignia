import { sharePlace } from '@insignia/application';
import type { StoreFacts, Switches } from '../data/dashboard.ts';
import type { DesignerUse, Span, StoreUse } from '../data/numbers.ts';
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

/** Each store has as many shoppers on a day as its place in the list says, a little more every week. */
export function sampleUse(
  stores: readonly { id: string; from: number; until: number }[],
  { before, from, until }: Span,
): DesignerUse {
  const all = daysFrom(before, daysBetween(before, until));
  const end = Date.parse(until);
  return {
    state: 'read',
    stores: stores.map((store, index): StoreUse => {
      const days = all.flatMap((day) => {
        const time = Date.parse(day);
        if (time < store.from || time > store.until) return [];
        const growth = 1 - (end - time) / DAY / 200;
        const wave = 1 + ((((time / DAY) * 7 + index * 3) % 5) - 2) / 12;
        const opened = Math.round((((index * 13) % 17) + 1) * (WEEK[new Date(day).getUTCDay()] ?? 1) * growth * wave);
        return [{ day, opened, added: Math.floor(opened * (0.12 + (index % 4) / 12)) }];
      });
      const recent = days.filter(({ day }) => day >= from);
      const opened = recent.reduce((sum, day) => sum + day.opened, 0);
      const added = recent.reduce((sum, day) => sum + day.added, 0);
      return {
        analyticsId: store.id,
        added: Object.fromEntries(days.map(({ day, added }) => [day, added])),
        opened,
        quantities: Math.round(added + (opened - added) * 0.4),
        price: Math.round(added + (opened - added) * 0.17),
        failures: Object.fromEntries(FAILURES.map(([name, part]) => [name, Math.round(opened * part)])),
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
