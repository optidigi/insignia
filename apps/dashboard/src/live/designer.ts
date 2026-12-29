import type { DesignerFailure, DesignerUse } from '../data/analytics.ts';
import { failureNames } from '../lib/analytics-words.ts';
import { logUnavailable, type PostHog } from './posthog.ts';

const KEPT = 5 * 60_000;
const FAILURES = Object.keys(failureNames) as DesignerFailure[];
const SUMS = ['reached_quantities', 'reached_review', ...FAILURES];

/** One row per store. The same event can arrive twice, always with the same `uuid`. Its time is noon of its UTC day. */
const question = (from: string, until: string) => `
  SELECT store, groupArray(tuple(day, opened, added)), ${SUMS.map((name) => `sum(${name})`).join(', ')}
  FROM (
    SELECT uuid, any(properties.store) AS store, any(toString(toDate(timestamp))) AS day,
      any(toInt(properties.opened)) AS opened, any(toInt(properties.added_to_cart)) AS added,
      ${SUMS.map((name) => `any(toInt(properties.${name})) AS ${name}`).join(', ')}
    FROM events
    WHERE event = 'designer_day_counted'
      AND timestamp >= toDateTime('${from} 00:00:00') AND timestamp < toDateTime('${until} 00:00:00')
    GROUP BY uuid
  )
  GROUP BY store
  LIMIT 50000`;
type Row = [store: string, days: [string, number | null, number | null][], ...sums: (number | null)[]];

/** The use of the Designer per store, from one day until another. Each answer is kept for some minutes, also a failure. */
export function createDesignerReader(posthog: PostHog, now = Date.now) {
  const kept = new Map<string, { at: number; use: Promise<DesignerUse> }>();
  async function read(from: string, until: string): Promise<DesignerUse> {
    if (!posthog) return { state: 'off' };
    try {
      const query = { kind: 'HogQLQuery', query: question(from, until) };
      const { results } = (await posthog.ask('query/', { query }, 10_000)) as { results: Row[] };
      return {
        state: 'read',
        stores: results.map(([analyticsId, days, quantities, price, ...failures]) => ({
          analyticsId,
          days: days.map(([day, opened, added]) => ({ day, opened: opened ?? 0, added: added ?? 0 })),
          quantities: quantities ?? 0,
          price: price ?? 0,
          failures: Object.fromEntries(FAILURES.map((name, at) => [name, failures[at] ?? 0])),
        })),
      };
    } catch (error) {
      logUnavailable('dashboard_designer_use_unavailable', error);
      return { state: 'failed' };
    }
  }
  return ({ from, until }: { from: string; until: string }): Promise<DesignerUse> => {
    for (const [key, { at }] of kept) if (now() - at > KEPT) kept.delete(key);
    const key = `${from} ${until}`;
    const found = kept.get(key) ?? { at: now(), use: read(from, until) };
    kept.set(key, found);
    return found.use;
  };
}
