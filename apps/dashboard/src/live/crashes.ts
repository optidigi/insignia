import type { FoundCrashes } from '../data/dashboard.ts';
import type { View } from '../lib/view.ts';
import { checkRows, HOST, isCount, logUnavailable, type PostHog } from './posthog.ts';

const MINUTE = 60_000;
type Issue = {
  id: string;
  name?: string | null;
  description?: string | null;
  first_seen: string;
  last_seen: string;
  aggregations?: { occurrences: number; users: number; volume_buckets?: { value: number }[] } | null;
};

/** `issue_id` follows errors that were merged in PostHog. */
const STORES = `
  SELECT toString(issue_id) AS issue, properties.store AS store
  FROM events
  WHERE event = '$exception' AND timestamp >= now() - INTERVAL 30 DAY AND properties.store IS NOT NULL
  GROUP BY issue, store
  ORDER BY max(timestamp) DESC
  LIMIT 10000`;
async function readStores(posthog: NonNullable<PostHog>): Promise<Map<string, string[]>> {
  const stores = new Map<string, string[]>();
  try {
    const results = await posthog.query<[issue: string, store: string]>('crash_stores', STORES);
    for (const [issue, store] of results) stores.set(issue, [...(stores.get(issue) ?? []), store]);
  } catch (error) {
    logUnavailable('dashboard_crash_stores_unavailable', error);
  }
  return stores;
}

/** What the app held back, because it sends the same error of a store once an hour. */
const repeats = (view: View) => `
  SELECT toString(issue_id) AS issue, sum(toInt(properties.repeats)) AS repeats
  FROM events
  WHERE event = '$exception' AND timestamp >= now() - INTERVAL 30 DAY AND toInt(properties.repeats) > 0
    AND ifNull(toString(properties.is_test_store), '') ${view === 'test' ? '=' : '!='} 'true'
  GROUP BY issue
  LIMIT 10000`;
async function readRepeats(posthog: NonNullable<PostHog>, view: View): Promise<Map<string, number>> {
  try {
    const rows = await posthog.query<[issue: string, repeats: number]>('crash_repeats', repeats(view));
    return new Map(checkRows(rows, ([, repeats]) => isCount(repeats)));
  } catch (error) {
    logUnavailable('dashboard_crash_repeats_unavailable', error);
    return new Map();
  }
}

function createViewReader(posthog: PostHog, view: View, now: () => number) {
  let known: FoundCrashes = { state: 'off' };
  let last: { at: number; crashes: Promise<FoundCrashes> } | undefined;
  async function read(posthog: NonNullable<PostHog>): Promise<FoundCrashes> {
    const { project, ask } = posthog;
    const stores = readStores(posthog);
    const heldBack = readRepeats(posthog, view);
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
      const analyticsIds = await stores;
      const repeated = await heldBack;
      known = {
        state: 'read',
        groups: results.map(({ id, name, description, first_seen, last_seen, aggregations }) => ({
          id,
          title: name || 'Without a name',
          detail: description ?? '',
          times: (aggregations?.occurrences ?? 0) + (repeated.get(id) ?? 0),
          // Each error of a store is sent as that store's own person.
          stores: aggregations?.users ?? 0,
          firstSeenAt: new Date(first_seen).toISOString(),
          lastSeenAt: new Date(last_seen).toISOString(),
          days: (aggregations?.volume_buckets ?? []).map(({ value }) => value),
          url: `${HOST}/project/${project}/error-tracking/${encodeURIComponent(id)}`,
          analyticsIds: analyticsIds.get(id) ?? [],
        })),
      };
      return known;
    } catch (error) {
      logUnavailable('dashboard_crashes_unavailable', error);
      known = { state: 'failed' };
      return known;
    }
  }
  const crashes = async (): Promise<FoundCrashes> => {
    if (!posthog) return { state: 'off' };
    if (!last || now() - last.at > MINUTE) last = { at: now(), crashes: read(posthog) };
    return last.crashes;
  };
  return {
    crashes,
    /** The last answer, at once. A new one is asked for meanwhile. */
    knownCrashes(): FoundCrashes {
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
