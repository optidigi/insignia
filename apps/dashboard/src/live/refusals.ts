import { checkRows, createReader, type PostHog } from './posthog.ts';

/** One row per store. An event that arrives twice changes nothing. */
const question = ({ from, until }: { from: string; until: string }) => `
  SELECT toString(properties.store) AS store, groupUniqArray(toString(properties.code)) AS codes
  FROM events
  WHERE timestamp >= toDateTime('${from} 00:00:00', 'UTC') AND timestamp < toDateTime('${until} 00:00:00', 'UTC')
    AND event = 'publish_refused'
  GROUP BY store
  LIMIT 50000`;
type Row = [store: string, codes: string[]];
const isRow = (row: Row) => row.length === 2 && Array.isArray(row[1]);

/** What stopped stores from publishing, from one UTC day until another. */
export const createRefusalReader = (posthog: PostHog, now = Date.now) =>
  createReader(posthog, now, 'refusals', question, (rows: Row[]) => ({
    stores: checkRows(rows, isRow).map(([analyticsId, codes]) => ({ analyticsId, codes })),
  }));
