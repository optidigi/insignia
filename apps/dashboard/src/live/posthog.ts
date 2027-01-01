import type { Settings } from './settings.ts';

export const HOST = 'https://eu.posthog.com';

/** Asks PostHog something about our project. Null without a key; the question fails when it isn't answered in time. */
export function createPostHog(settings: Settings['posthog'], send: typeof fetch = fetch) {
  if (!settings) return null;
  const { key, project } = settings;
  return {
    project,
    async ask(path: string, question: object): Promise<unknown> {
      const response = await send(`${HOST}/api/projects/${project}/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(question),
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw new Error(`PostHog answered ${response.status}`);
      return response.json();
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
/** What PostHog shows of our website: recordings, where visitors press, and one visitor by the number in the cookie. */
export const websiteUrls = (project: string) => ({
  recordings: `${HOST}/project/${project}/replay/home`,
  heatmap: `${HOST}/project/${project}/heatmaps`,
  person: (id: string) => `${HOST}/project/${project}/person/${encodeURIComponent(id)}`,
});
const KEPT = 5 * 60_000;
/** Asks once per period of UTC days, and keeps each answer for some minutes, also a failure. */
export function keepAnswers<Days extends { from: string; until: string }, Answer>(
  read: (days: Days) => Promise<Answer>,
  now: () => number,
) {
  const kept = new Map<string, { at: number; answer: Promise<Answer> }>();
  return (days: Days): Promise<Answer> => {
    for (const [key, { at }] of kept) if (now() - at > KEPT) kept.delete(key);
    const key = JSON.stringify(days);
    const found = kept.get(key) ?? { at: now(), answer: read(days) };
    kept.set(key, found);
    return found.answer;
  };
}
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
