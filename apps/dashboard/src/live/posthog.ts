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
export type PostHog = ReturnType<typeof createPostHog>;
export function logUnavailable(event: string, error: unknown) {
  const said = error instanceof Error ? error.message : 'unknown';
  console.error(JSON.stringify({ level: 40, event, said }));
}
