import type { Refusals } from '../data/types.ts';
import { checkRows, keepAnswers, logUnavailable, type PostHog } from './posthog.ts';

/** One row per store. An event that arrives twice changes nothing. */
const question = (from: string, until: string) => `
  SELECT toString(properties.store) AS store, groupUniqArray(toString(properties.code)) AS codes
  FROM events
  WHERE timestamp >= toDateTime('${from} 00:00:00', 'UTC') AND timestamp < toDateTime('${until} 00:00:00', 'UTC')
    AND event = 'publish_refused'
  GROUP BY store
  LIMIT 50000`;
type Row = [store: string, codes: string[]];
const isRow = (row: Row) => row.length === 2 && Array.isArray(row[1]);

/** What stopped stores from publishing, from one UTC day until another. */
export function createRefusalReader(posthog: PostHog, now = Date.now) {
  async function read({ from, until }: { from: string; until: string }): Promise<Refusals> {
    if (!posthog) return { state: 'off' };
    try {
      const results = await posthog.query<Row>('refusals', question(from, until));
      return {
        state: 'read',
        stores: checkRows(results, isRow).map(([analyticsId, codes]) => ({ analyticsId, codes })),
      };
    } catch (error) {
      logUnavailable('dashboard_refusals_unavailable', error);
      return { state: 'failed' };
    }
  }
  return keepAnswers(read, now);
}
