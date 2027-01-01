import { addDays } from '../lib/days.ts';
import type { Settings } from './settings.ts';

export const HOST = 'https://eu.posthog.com';
/** Our own limit on how far back we ask: PostHog keeps events at least this long on every plan, and the website's visitors
 * are deleted 12 months after their yes. */
const KEPT_DAYS = 365;
/** The first day to ask about, of what is counted since `first`. */
export const askedSince = (first: string, today: string) => {
  const kept = addDays(today, -KEPT_DAYS);
  return kept > first ? kept : first;
};

/** Asks PostHog something about our project. Null without a key; the question fails when it isn't answered in time. */
export function createPostHog(settings: Settings['posthog'], send: typeof fetch = fetch) {
  if (!settings) return null;
  const { key, project } = settings;
  async function ask(path: string, question: object): Promise<unknown> {
    const response = await send(`${HOST}/api/projects/${project}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(question),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`PostHog answered ${response.status}`);
    return response.json();
  }
  return {
    project,
    ask,
    /** PostHog's own log of queries shows the name. */
    async query<Row>(name: string, query: string): Promise<Row[]> {
      const question = { name: `dashboard_${name}`, query: { kind: 'HogQLQuery', query } };
      const { results } = (await ask('query/', question)) as { results: Row[] };
      return results;
    },
  };
}

/** The last 30 days of a store's events on PostHog's Activity page, which reads its query from the address. */
export function storeEventsUrl(project: string, analyticsId: string): string {
  const query = {
    kind: 'DataTableNode',
    full: true,
    source: {
      kind: 'EventsQuery',
      select: ['*', 'event', 'person', 'timestamp'],
      orderBy: ['timestamp DESC'],
      after: '-30d',
      properties: [{ type: 'event', key: 'store', operator: 'exact', value: [analyticsId] }],
    },
  };
  return `${HOST}/project/${project}/activity/explore#q=${encodeURIComponent(JSON.stringify(query))}`;
}
/** What PostHog shows of our website: recordings, where visitors press, and one visitor by number. */
export const websiteUrls = (project: string) => ({
  recordings: `${HOST}/project/${project}/replay/home`,
  heatmap: `${HOST}/project/${project}/heatmaps`,
  person: (id: string) => `${HOST}/project/${project}/person/${encodeURIComponent(id)}`,
});
const KEPT = 5 * 60_000;
const FAILURE_KEPT = 60_000;
type Kept = { state: string; allowed?: { state: string } };
const failed = ({ state, allowed }: Kept) => state === 'failed' || allowed?.state === 'failed';
/** Asks once per period of UTC days, and keeps each answer for some minutes, but a failure only for one. */
export function keepAnswers<Days extends { from: string; until: string }, Answer extends Kept>(
  read: (days: Days) => Promise<Answer>,
  now: () => number,
) {
  const kept = new Map<string, { until: number; answer: Promise<Answer> }>();
  return (days: Days): Promise<Answer> => {
    for (const [key, { until }] of kept) if (now() > until) kept.delete(key);
    const key = JSON.stringify(days);
    const found = kept.get(key);
    if (found) return found.answer;
    const answer = read(days).then((given) => {
      if (failed(given)) asked.until = now() + FAILURE_KEPT;
      return given;
    });
    const asked = { until: now() + KEPT, answer };
    kept.set(key, asked);
    return answer;
  };
}
/** A question per period, with `off` without a key and `failed` without an answer. `name`: in both logs. */
export const createReader = <Days extends { from: string; until: string }, Row, Found extends object>(
  posthog: PostHog,
  now: () => number,
  name: string,
  question: (days: Days) => string,
  found: (rows: Row[]) => Found,
) =>
  keepAnswers(async (days: Days): Promise<({ state: 'read' } & Found) | { state: 'off' | 'failed' }> => {
    if (!posthog) return { state: 'off' };
    try {
      return { state: 'read', ...found(await posthog.query<Row>(name, question(days))) };
    } catch (error) {
      logUnavailable(`dashboard_${name}_unavailable`, error);
      return { state: 'failed' };
    }
  }, now);
/** What isn't a number must never be shown as 0. */
export const isCount = (value: unknown) => value === null || typeof value === 'number';
export function checkRows<Row>(rows: Row[], isRow: (row: Row) => boolean): Row[] {
  if (!rows.every(isRow)) throw new Error('PostHog answered with other rows');
  return rows;
}
export type PostHog = ReturnType<typeof createPostHog>;
export function logUnavailable(event: string, error: unknown) {
  const said = error instanceof Error ? error.message : 'unknown';
  console.error(JSON.stringify({ level: 40, event, said }));
}
