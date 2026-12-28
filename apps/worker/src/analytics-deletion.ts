import type { StoreAnalyticsRepository } from '@insignia/database';
import { posthogHost } from '@insignia/observability';

const PAGE = 100;
/** PostHog deletes at most this many persons per call; a store with more gets the rest a day later. */
const MAX_PERSONS = 1000;
/** For all calls of one pass together, so that a stopping worker never waits longer. */
const PASS_MS = 15_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Deletes an erased store's persons, with their events, from PostHog (specification §13.3). PostHog deletes the persons
 * soon and their events days later. It takes one request per person, for the events that arrived before it, so the
 * job starts only when no event is on its way any more.
 */
export function createAnalyticsDeletion(input: {
  store: Pick<StoreAnalyticsRepository, 'claimDeletion' | 'settleDeletion'>;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}) {
  const { store, env } = input;
  const send = input.fetch ?? fetch;
  function api() {
    const { POSTHOG_DELETION_KEY: key, POSTHOG_PROJECT_ID: project } = env;
    if (!key || !project || !/^[1-9][0-9]*$/.test(project)) throw new Error('PostHog deletion is not configured');
    // PostHog takes events on another host than its API.
    const host = posthogHost(env).replace(/\.i\.posthog\.com$/, '.posthog.com');
    const signal = AbortSignal.timeout(PASS_MS);
    return async (path: string, init: RequestInit = {}): Promise<unknown> => {
      const response = await send(`${host}/api/projects/${project}/persons/${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal,
      });
      if (!response.ok) throw new Error(`PostHog answered ${response.status}`);
      return response.json();
    };
  }
  async function personsOf(call: ReturnType<typeof api>, analyticsId: string) {
    const filter = [{ type: 'person', key: 'store', operator: 'exact', value: analyticsId }];
    const ids: string[] = [];
    for (let offset = 0; offset < MAX_PERSONS; offset += PAGE) {
      const query = new URLSearchParams({
        properties: JSON.stringify(filter),
        limit: String(PAGE),
        offset: String(offset),
      });
      const page = (await call(`?${query}`)) as {
        results?: { uuid?: string; properties?: { store?: unknown } }[];
      } | null;
      if (!Array.isArray(page?.results)) throw new Error('PostHog answered without persons');
      for (const { uuid, properties } of page.results) {
        // A filter that PostHog ignored would otherwise delete other stores' persons.
        if (!uuid || !UUID.test(uuid) || properties?.store !== analyticsId)
          throw new Error('PostHog answered with another person');
        ids.push(uuid);
      }
      if (page.results.length < PAGE) break;
    }
    return ids;
  }
  /** PostHog names persons here, not stores: another store's deletion can delay the end of this job, never cause it. */
  async function eventsLeft(call: ReturnType<typeof api>) {
    const page = (await call('deletion_status/?status=pending&limit=1')) as { results?: unknown[] } | null;
    if (!Array.isArray(page?.results)) throw new Error('PostHog answered without deletions');
    return page.results.length > 0;
  }
  return {
    async runOnce(): Promise<void> {
      const analyticsId = await store.claimDeletion();
      if (!analyticsId) return;
      const call = api();
      const ids = await personsOf(call, analyticsId);
      if (ids.length)
        await call('bulk_delete/', { method: 'POST', body: JSON.stringify({ ids, delete_events: true }) });
      await store.settleDeletion(analyticsId, ids.length || (await eventsLeft(call)) ? 'deleting' : 'gone');
    },
  };
}
