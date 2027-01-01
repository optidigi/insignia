import { createDashboardFacts, createSwitchboard, reportPoolClientErrors } from '@insignia/database';
import type { APIContext } from 'astro';
import { Pool } from 'pg';
import { createDashboard } from '../data/dashboard.ts';
import { environmentOf } from '../lib/environment.ts';
import type { View } from '../lib/view.ts';
import { createCrashReader } from './crashes.ts';
import { createDesignerReader } from './designer.ts';
import { createDoor } from './door.ts';
import { createFeatureUseReader } from './feature-use.ts';
import { createPostHog, storeEventsUrl } from './posthog.ts';
import { createRefusalReader } from './refusals.ts';
import { readSettings } from './settings.ts';
import { createLiveSource } from './source.ts';
import { createWebsiteReader } from './website.ts';

const log = (event: string, facts: Record<string, unknown>) =>
  console.error(JSON.stringify({ level: 40, event, ...facts }));
const say = (status: number, text: string) =>
  new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

function open() {
  const settings = readSettings(process.env);
  if (Array.isArray(settings)) {
    log('dashboard_not_set_up', { missing: settings });
    return null;
  }
  const pool = reportPoolClientErrors(
    new Pool({ connectionString: settings.database, max: 4, connectionTimeoutMillis: 4000, query_timeout: 6000 }),
    (error) => log('dashboard_database_connection_lost', { code: (error as { code?: unknown })?.code ?? null }),
  );
  const posthog = createPostHog(settings.posthog);
  const crashReader = createCrashReader(posthog);
  // Asks now, so that the menu has its number on the first page too.
  for (const view of ['live', 'test'] as const) crashReader.knownCrashes(view);
  return {
    environment: environmentOf(settings.origin),
    door: createDoor(settings),
    source: createLiveSource({
      facts: createDashboardFacts(pool),
      board: createSwitchboard(pool),
      ...crashReader,
      designerUse: createDesignerReader(posthog),
      featureUse: createFeatureUseReader(posthog),
      refusals: createRefusalReader(posthog),
      website: createWebsiteReader(posthog, createPostHog(settings.sitePosthog)),
      eventsUrl: (analyticsId) => posthog && storeEventsUrl(posthog.project, analyticsId),
      monitor: settings.monitor,
      release: { commit: __COMMIT__, migrations: __MIGRATIONS__ },
    }),
  };
}
const opened = open();

/** Who asks, and the facts for one request. Everything but `/live`, which says nothing, needs a login. */
export async function enter(
  { request, url }: APIContext,
  view: View,
): Promise<Omit<App.Locals, 'view' | 'inView'> | Response> {
  if (url.pathname === '/live') return Response.json({ status: 'live' });
  if (!opened) return say(503, 'The dashboard is not set up.');
  const visitor = await opened.door(request);
  if ('refused' in visitor) {
    log('dashboard_refused', { why: visitor.refused });
    return say(403, 'No access. Open the dashboard at its own address and sign in again.');
  }
  return { data: createDashboard(opened.source, view), operator: visitor.operator, environment: opened.environment };
}
