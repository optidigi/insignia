import type { Crashes } from '../data/types.ts';
import type { Settings } from './settings.ts';

const HOST = 'https://eu.posthog.com';
const MINUTE = 60_000;
type Issue = {
  id: string;
  name?: string | null;
  description?: string | null;
  first_seen: string;
  last_seen: string;
  aggregations?: { occurrences: number; users: number; volume_buckets?: { value: number }[] } | null;
};

/** Open crash groups of the last 30 days. PostHog is asked at most once a minute, also when it doesn't answer. */
export function createCrashReader(posthog: Settings['posthog'], send: typeof fetch = fetch, now = Date.now) {
  let last: { at: number; crashes: Promise<Crashes> } | undefined;
  async function read({ key, project }: NonNullable<Settings['posthog']>): Promise<Crashes> {
    try {
      const response = await send(`${HOST}/api/projects/${project}/error_tracking/query/issues/`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          status: 'active',
          dateRange: { date_from: '-30d' },
          orderBy: 'last_seen',
          filterTestAccounts: false,
          // One part per day.
          volumeResolution: 30,
          limit: 20,
        }),
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw new Error(`PostHog answered ${response.status}`);
      const { results } = (await response.json()) as { results: Issue[] };
      return {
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
    } catch (error) {
      const said = error instanceof Error ? error.message : 'unknown';
      console.error(JSON.stringify({ level: 40, event: 'dashboard_crashes_unavailable', said }));
      return { state: 'failed' };
    }
  }
  return async (): Promise<Crashes> => {
    if (!posthog) return { state: 'off' };
    if (!last || now() - last.at > MINUTE) last = { at: now(), crashes: read(posthog) };
    return last.crashes;
  };
}
