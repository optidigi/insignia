import type { Plan, PlanUse } from '../data/types.ts';
import { checkRows, isCount, keepAnswers, logUnavailable, type PostHog } from './posthog.ts';

/** One row per store. An event that arrives twice changes nothing. */
const question = (from: string, until: string) => `
  SELECT toString(properties.store) AS store,
    argMinIf(toString(properties['from']), timestamp, event = 'plan_changed') AS first,
    argMaxIf(toString(properties['to']), timestamp, event = 'plan_changed') AS last,
    countIf(event = 'publish_refused') AS refused
  FROM events
  WHERE timestamp >= toDateTime('${from} 00:00:00', 'UTC') AND timestamp < toDateTime('${until} 00:00:00', 'UTC')
    AND (event = 'plan_changed'
      OR (event = 'publish_refused' AND toString(properties.code) = 'FREE_PRODUCT_TAKEN'))
  GROUP BY store
  LIMIT 50000`;
type Row = [store: string, first: Plan | '' | null, last: Plan | '' | null, refused: number | null];
const isRow = (row: Row) => row.length === 4 && isCount(row[3]);

/** Which stores changed plan and which wanted more products, from one UTC day until another. */
export function createPlanUseReader(posthog: PostHog, now = Date.now) {
  async function read({ from, until }: { from: string; until: string }): Promise<PlanUse> {
    if (!posthog) return { state: 'off' };
    try {
      const query = { kind: 'HogQLQuery', query: question(from, until) };
      const { results } = (await posthog.ask('query/', { query })) as { results: Row[] };
      const rows = checkRows(results, isRow);
      return {
        state: 'read',
        moves: rows.flatMap(([analyticsId, first, last]) =>
          first && last && first !== last ? [{ analyticsId, from: first, to: last }] : [],
        ),
        wanted: rows.filter(([, , , refused]) => refused).map(([analyticsId]) => analyticsId),
      };
    } catch (error) {
      logUnavailable('dashboard_plan_use_unavailable', error);
      return { state: 'failed' };
    }
  }
  return keepAnswers(read, now);
}
