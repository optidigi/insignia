import type { Plan, PlanUse } from '../data/types.ts';
import { checkRows, keepAnswers, logUnavailable, type PostHog } from './posthog.ts';

/** One row per store. An event that arrives twice changes nothing. */
const question = (from: string, until: string) => `
  SELECT toString(properties.store) AS store,
    argMinIf(toString(properties['from']), timestamp, event = 'plan_changed') AS first,
    argMaxIf(toString(properties['to']), timestamp, event = 'plan_changed') AS last,
    groupUniqArrayIf(toString(properties.code), event = 'publish_refused') AS refused
  FROM events
  WHERE timestamp >= toDateTime('${from} 00:00:00', 'UTC') AND timestamp < toDateTime('${until} 00:00:00', 'UTC')
    AND event IN ('plan_changed', 'publish_refused')
  GROUP BY store
  LIMIT 50000`;
type Row = [store: string, first: Plan | '' | null, last: Plan | '' | null, refused: string[]];
const isRow = (row: Row) => row.length === 4 && Array.isArray(row[3]);

/** Which stores changed plan and what stopped them from publishing, from one UTC day until another. */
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
        refused: rows.flatMap(([analyticsId, , , codes]) => (codes.length ? [{ analyticsId, codes }] : [])),
      };
    } catch (error) {
      logUnavailable('dashboard_plan_use_unavailable', error);
      return { state: 'failed' };
    }
  }
  return keepAnswers(read, now);
}
