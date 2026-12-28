import { BrowserUsageEventSchema } from '@insignia/contracts';
import type { UsageTracking } from '@insignia/observability';
import type { AdminServices } from './contracts.js';
import { bodyObject, mutationOrigin, validActor } from './http.ts';

const MAX_BYTES = 1024;

type Usage = Pick<UsageTracking, 'enabled' | 'track'>;

async function report(request: Request, services: AdminServices, usage: Usage): Promise<void> {
  if (!usage.enabled || !mutationOrigin(request, services.appOrigin)) return;
  const event = BrowserUsageEventSchema.safeParse(await bodyObject(request, MAX_BYTES));
  if (!event.success) return;
  const actor = await services.authenticate(request);
  if (!validActor(actor, Date.now())) return;
  usage.track({ shopId: actor.tenantShopId, staffId: actor.staffId }, event.data.name, event.data.properties);
}

/**
 * One usage event from an admin page. The answer is always 204: the page can do nothing with a refusal, and the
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
