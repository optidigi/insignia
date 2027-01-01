import { BrowserErrorReportSchema, BrowserUsageEventSchema, listedName } from '@insignia/contracts';
import { browserErrorReport, type UsageTracking } from '@insignia/observability';
import type { AdminServices } from './contracts.js';
import { bodyObject, mutationOrigin, validActor } from './http.ts';
import { adminSourcePlace } from './source-place.ts';

const MAX_BYTES = 1024;

type Usage = Pick<UsageTracking, 'enabled' | 'track' | 'refused' | 'reportError'>;

async function report(request: Request, services: AdminServices, usage: Usage): Promise<void> {
  if (!usage.enabled || !mutationOrigin(request, services.appOrigin)) return;
  const body = await bodyObject(request, MAX_BYTES);
  const event = BrowserUsageEventSchema.safeParse(body);
  const crash = BrowserErrorReportSchema.safeParse(body);
  const refused = event.success ? undefined : listedName(BrowserUsageEventSchema, body);
  if (!event.success && !crash.success && !refused) return;
  const actor = await services.authenticate(request);
  if (!validActor(actor, Date.now())) return;
  if (refused) usage.refused(refused);
  if (crash.success) {
    const { error } = crash.data;
    const store = { shopId: actor.tenantShopId };
    // A source map can be over a megabyte.
    usage.reportError(browserErrorReport('admin', error, store), async () =>
      browserErrorReport('admin', error, store, await adminSourcePlace(error)),
    );
  }
  if (event.success)
    usage.track({ shopId: actor.tenantShopId, staffId: actor.staffId }, event.data.name, event.data.properties);
}

/**
 * One usage event or crash from an admin page. The answer is always 204: the page can do nothing with a refusal, and the
 * browser would print it in the merchant's console.
 */
export async function handleUsageEvent(
  request: Request,
  services: AdminServices | undefined,
  usage: Usage,
): Promise<Response> {
  try {
    if (services) await report(request, services, usage);
  } catch {}
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-store' } });
}
