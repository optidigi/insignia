import type { Crashes } from '../data/types.ts';
import type { View } from '../lib/view.ts';
import { HOST, logUnavailable, type PostHog } from './posthog.ts';

const MINUTE = 60_000;
type Issue = {
  id: string;
  name?: string | null;
  description?: string | null;
  first_seen: string;
  last_seen: string;
  aggregations?: { occurrences: number; users: number; volume_buckets?: { value: number }[] } | null;
};

function createViewReader(posthog: PostHog, view: View, now: () => number) {
  let known: Crashes = { state: 'off' };
  let last: { at: number; crashes: Promise<Crashes> } | undefined;
  async function read({ project, ask }: NonNullable<PostHog>): Promise<Crashes> {
    try {
      const { results } = (await ask('error_tracking/query/issues/', {
        status: 'active',
        dateRange: { date_from: '-30d' },
        orderBy: 'last_seen',
        filterTestAccounts: false,
        // `is_not` also finds what names no store, such as a crash of the server.
        filterGroup: [
          { key: 'is_test_store', type: 'event', operator: view === 'test' ? 'exact' : 'is_not', value: ['true'] },
        ],
        // One part per day.
        volumeResolution: 30,
        limit: 100,
      })) as { results: Issue[] };
      known = {
        state: 'read',
        groups: results.map(({ id, name, description, first_seen, last_seen, aggregations }) => ({
          id,
          title: name || 'Without a name',
          detail: description ?? '',
          times: aggregations?.occurrences ?? 0,
          // Each error of a store is sent as that store's own person.
          stores: aggregations?.users ?? 0,
          firstSeenAt: new Date(first_seen).toISOString(),
          lastSeenAt: new Date(last_seen).toISOString(),
          days: (aggregations?.volume_buckets ?? []).map(({ value }) => value),
          url: `${HOST}/project/${project}/error-tracking/${encodeURIComponent(id)}`,
        })),
      };
      return known;
    } catch (error) {
      logUnavailable('dashboard_crashes_unavailable', error);
      return { state: 'failed' };
    }
  }
  const crashes = async (): Promise<Crashes> => {
    if (!posthog) return { state: 'off' };
    if (!last || now() - last.at > MINUTE) last = { at: now(), crashes: read(posthog) };
    return last.crashes;
  };
  return {
    crashes,
    /** The last good answer, at once. A new one is asked for meanwhile. */
    knownCrashes(): Crashes {
      void crashes();
      return known;
    },
  };
}

/** Open errors of the last 30 days. PostHog is asked at most once a minute per view, also when it doesn't answer. */
export function createCrashReader(posthog: PostHog, now = Date.now) {
  const readers = { live: createViewReader(posthog, 'live', now), test: createViewReader(posthog, 'test', now) };
  return {
    crashes: (view: View) => readers[view].crashes(),
    knownCrashes: (view: View) => readers[view].knownCrashes(),
  };
}
