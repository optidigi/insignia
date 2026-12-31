import type { DesignerFailure, DesignerUse, Span, UseSums } from '../data/numbers.ts';
import { failureNames } from '../lib/designer-words.ts';
import { checkRows, isCount, keepAnswers, logUnavailable, type PostHog } from './posthog.ts';

const FAILURES = Object.keys(failureNames) as DesignerFailure[];
const SUMS = ['opened', 'reached_quantities', 'reached_review', 'left', ...FAILURES];
const PERIODS = ['>=', '<'];

/** One row per store. The same event can arrive twice, always with the same `uuid`. Its time is noon of its UTC day. */
const question = ({ before, from, until }: Span) => `
  SELECT store, groupArray(tuple(day, added)),
    ${PERIODS.map((side) => SUMS.map((name) => `sumIf(total_${name}, day ${side} '${from}')`).join(', ')).join(',\n    ')}
  FROM (
    SELECT uuid, any(properties.store) AS store, any(toString(toDate(timestamp))) AS day,
      any(toInt(properties.added_to_cart)) AS added,
      ${SUMS.map((name) => `any(toInt(properties['${name}'])) AS total_${name}`).join(', ')}
    FROM events
    WHERE event = 'designer_day_counted'
      AND timestamp >= toDateTime('${before} 00:00:00') AND timestamp < toDateTime('${until} 00:00:00')
    GROUP BY uuid
  )
  GROUP BY store
  LIMIT 50000`;
type Row = [store: string, days: [string, number | null][], ...sums: (number | null)[]];
const isRow = ([, days, ...sums]: Row) =>
  sums.length === PERIODS.length * SUMS.length && sums.every(isCount) && days.every(([, added]) => isCount(added));

const readSums = ([opened, quantities, price, left, ...failures]: (number | null)[]): UseSums => ({
  opened: opened ?? 0,
  quantities: quantities ?? 0,
  price: price ?? 0,
  left: left ?? 0,
  failures: Object.fromEntries(FAILURES.map((name, at) => [name, failures[at] ?? 0])),
});

/** The use of the Designer per store. */
export function createDesignerReader(posthog: PostHog, now = Date.now) {
  async function read(span: Span): Promise<DesignerUse> {
    if (!posthog) return { state: 'off' };
    try {
      const query = { kind: 'HogQLQuery', query: question(span) };
      const { results } = (await posthog.ask('query/', { query })) as { results: Row[] };
      return {
        state: 'read',
        stores: checkRows(results, isRow).map(([analyticsId, days, ...sums]) => ({
          analyticsId,
          added: Object.fromEntries(days.map(([day, added]) => [day, added ?? 0])),
          now: readSums(sums.slice(0, SUMS.length)),
          before: readSums(sums.slice(SUMS.length)),
        })),
      };
    } catch (error) {
      logUnavailable('dashboard_designer_use_unavailable', error);
      return { state: 'failed' };
    }
  }
  return keepAnswers(read, now);
}
