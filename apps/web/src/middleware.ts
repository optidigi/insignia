import { defineMiddleware } from 'astro/middleware';
import { requestStore } from './server/admin/request-context.ts';
import { ensureCustomerArtworkNotificationRuntime } from './server/customer-artwork/notification-runtime.ts';
import { logSystemFailure, recordSystemFailure } from './server/observability.ts';

export function applyBaselineHeaders(headers: Headers): void {
  if (!headers.has('Strict-Transport-Security')) headers.set('Strict-Transport-Security', 'max-age=31536000');
  if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
}

const SITE = 'insigniacustomizer.com';

export const onRequest = defineMiddleware(async ({ request, routePattern }, next) => {
  if ((request.headers.get('host') === SITE) !== routePattern.startsWith('/api/site/'))
    return new Response(null, { status: 404 });
  if (process.env.INSIGNIA_CUSTOMER_EMAIL_ENABLED === '1' && process.env.CUSTOMER_ARTWORK_EMAIL_PROFILE)
    void ensureCustomerArtworkNotificationRuntime();
  const response = await next().catch((error: unknown) => {
    recordSystemFailure(logSystemFailure, 'page', error, requestStore(request));
    throw error;
  });
  try {
    applyBaselineHeaders(response.headers);
  } catch {
    // Immutable headers (a fetched passthrough) keep their own policy.
  }
  return response;
});
