import type { SiteVisitorsRepository, StoreAnalyticsRepository } from '@insignia/database';
import { posthogHost, type RuntimeEvent, type RuntimeLogDetails } from '@insignia/observability';
import { AnalyticsUnavailableError } from './failure-detail.js';

const PAGE = 100;
/** PostHog deletes at most this many persons per call; a store with more gets the rest a day later. */
const MAX_PERSONS = 1000;
/** For all calls of one pass together, so that a stopping worker never waits longer. */
const PASS_MS = 15_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const unavailable = (): never => {
  throw new AnalyticsUnavailableError('PostHog gave no answer');
};

type Input = { env: NodeJS.ProcessEnv; fetch?: typeof fetch };
function personsApi({ env, fetch: send = fetch }: Input, key: string | undefined, project: string | undefined) {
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
    }).catch(unavailable);
    if (response.status === 429 || response.status >= 500) return unavailable();
    if (!response.ok) throw new Error(`PostHog answered ${response.status}`);
    return response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) throw error;
      return unavailable();
    });
  };
}
type Api = ReturnType<typeof personsApi>;

/** Deletes an erased store's persons, with their events, from PostHog (specification §13.3). */
export function createAnalyticsDeletion(
  input: Input & {
    store: Pick<StoreAnalyticsRepository, 'claimDeletion' | 'rememberDeletedPerson' | 'settleDeletion'>;
  },
) {
  const { store } = input;
  async function personsOf(call: Api, analyticsId: string) {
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
  async function eventsLeft(call: Api, personUuid: string) {
    const page = (await call(`deletion_status/?status=pending&person_uuid=${personUuid}`)) as {
      results?: unknown[];
    } | null;
    if (!Array.isArray(page?.results)) throw new Error('PostHog answered without deletions');
    return page.results.length > 0;
  }
  return {
    async runOnce(): Promise<void> {
      const claimed = await store.claimDeletion();
      if (!claimed) return;
      const { analyticsId, personUuid } = claimed;
      const call = personsApi(input, input.env.POSTHOG_DELETION_KEY, input.env.POSTHOG_PROJECT_ID);
      const ids = await personsOf(call, analyticsId);
      const last = ids.at(-1);
      if (last) {
        // The last request is the newest, so the events of its persons are the last to go.
        await store.rememberDeletedPerson(analyticsId, last);
        await call('bulk_delete/', { method: 'POST', body: JSON.stringify({ ids, delete_events: true }) });
      }
      const left = last || (personUuid && (await eventsLeft(call, personUuid)));
      await store.settleDeletion(analyticsId, left ? 'deleting' : 'gone');
    },
  };
}

/** Deletes visitors of the marketing site who withdrew, or said yes 12 months ago, with their events and recordings. */
export function createVisitorDeletion(
  input: Input & {
    visitors: Pick<SiteVisitorsRepository, 'claimDeletions' | 'deleted' | 'forget'>;
    logger: { warn(event: RuntimeEvent, details: RuntimeLogDetails): void };
  },
) {
  const { env, visitors, logger } = input;
  return {
    async runOnce(): Promise<void> {
      await visitors.forget();
      const ids = await visitors.claimDeletions(PAGE);
      if (!ids.length) return;
      const call = personsApi(input, env.POSTHOG_SITE_KEY, env.POSTHOG_SITE_PROJECT_ID);
      const answer = (await call('bulk_delete/', {
        method: 'POST',
        body: JSON.stringify({ distinct_ids: ids, delete_events: true, delete_recordings: true }),
      })) as { deletion_errors?: unknown[]; persons_deleted?: number; persons_queued_for_deletion?: number } | null;
      const taken = Number(answer?.persons_deleted) + Number(answer?.persons_queued_for_deletion);
      // Without these it is unknown whether PostHog took the request.
      if (!Array.isArray(answer?.deletion_errors) || answer.deletion_errors.length || Number.isNaN(taken))
        throw new Error('PostHog did not delete every visitor');
      await visitors.deleted(ids);
      if (taken < ids.length) logger.warn('site_visitors_not_found', { count: ids.length - taken });
    },
  };
}
