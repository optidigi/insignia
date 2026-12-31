import type { CountedUse, FeatureId, FoundUse } from '../data/types.ts';
import { keepAnswers, logUnavailable, type PostHog } from './posthog.ts';

/** What shows that a store used a feature. One order's sheet or artwork is on every plan. */
const USED: Record<FeatureId, string> = {
  'm5.logo-later': `event = 'order_recorded' AND toString(properties.artwork_to_follow) = 'true'
        AND toString(properties.test_order) = 'false'`,
  'm5.copy-setup': `event = 'setup_copied' AND toInt(properties.copied) > 0`,
  'm5.production-tools': `event IN ('production_sheet_downloaded', 'artwork_zip_downloaded') AND toInt(properties.orders) > 1`,
};
const used = Object.entries(USED);

/** A day is a UTC day, whatever time zone the project has. An event that arrives twice changes nothing. What a store did
 * while it was a test store isn't a real store's use. */
const question = (from: string, until: string) => `
  SELECT multiIf(${used.map(([feature, when]) => `${when}, '${feature}'`).join(', ')}, '') AS feature,
    toString(properties.store) AS store,
    arraySort(groupUniqArray(toString(toDate(toTimeZone(timestamp, 'UTC'))))) AS days
  FROM events
  WHERE timestamp >= toDateTime('${from} 00:00:00', 'UTC') AND timestamp < toDateTime('${until} 00:00:00', 'UTC')
    AND toString(properties.is_test_store) = 'false'
    AND (${used.map(([, when]) => `(${when})`).join(' OR ')})
  GROUP BY feature, store
  LIMIT 50000`;
type Row = [feature: FeatureId, store: string, days: string[]];

/** Which stores used which features, from one UTC day until another. */
export function createFeatureUseReader(posthog: PostHog, now = Date.now) {
  async function read({ from, until }: { from: string; until: string }): Promise<FoundUse> {
    if (!posthog) return { state: 'off' };
    try {
      const query = { kind: 'HogQLQuery', query: question(from, until) };
      const { results } = (await posthog.ask('query/', { query })) as { results: Row[] };
      const features = Map.groupBy(results, ([feature]) => feature);
      const counted = ([, analyticsId, days]: Row): CountedUse => ({ analyticsId, days });
      return {
        state: 'read',
        features: Object.fromEntries([...features].map(([feature, rows]) => [feature, rows.map(counted)])),
      };
    } catch (error) {
      logUnavailable('dashboard_feature_use_unavailable', error);
      return { state: 'failed' };
    }
  }
  return keepAnswers(read, now);
}
