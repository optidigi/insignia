import { randomUUID } from 'node:crypto';
import type { AdminFailureDiagnostic } from '@insignia/observability';

// A registry symbol, so separately bundled server modules share one id per request.
const CORRELATION = Symbol.for('insignia.admin.correlationId');

/** One correlation id per admin request: every authentication line and the request's failure
 * record carry the same id, including a recovery re-authentication of that request. */
export function requestCorrelationId(request: Request): string {
  const holder = request as unknown as { [CORRELATION]?: string };
  const existing = holder[CORRELATION];
  if (existing) return existing;
  const correlationId = randomUUID();
  Object.defineProperty(holder, CORRELATION, { value: correlationId, enumerable: false });
  return correlationId;
}

const ROUTES: [
  RegExp,
  AdminFailureDiagnostic['adminRoute'] | ((method: string) => AdminFailureDiagnostic['adminRoute']),
][] = [
  [/^\/api\/admin\/products$/, 'catalog'],
  [
    /^\/api\/admin\/products\/[^/]+\/config$/,
    (method) => (method === 'GET' ? 'product-config' : 'product-config-command'),
  ],
  [/^\/api\/admin\/products\/[^/]+\/media(?:\/[^/]+)?$/, 'merchant-media'],
  [/^\/api\/admin\/purchases\/[^/]+\/artwork-link$/, 'artwork-link'],
  [/^\/api\/admin\/readiness$/, 'readiness'],
  [/^\/api\/admin\/billing$/, 'billing'],
  [/^\/api\/admin\/setup-status$/, 'setup-status'],
  [/^\/api\/admin\/included-products$/, 'included-products'],
  [/^\/api\/admin\/methods$/, 'methods'],
  [/^\/api\/admin\/methods\/[^/]+$/, 'method'],
  [/^\/api\/admin\/signing$/, 'signing'],
  [/^\/api\/admin\/preferences$/, 'preferences'],
  [/^\/api\/artwork(?:\/|$)/, 'merchant-artwork'],
  [/^\/api\/purchases\/v1(?:\/|$)/, 'purchases'],
];
/** The admin route template of a request, from its URL path only; undefined for any other path. */
export function adminRouteOf(request: Request): AdminFailureDiagnostic['adminRoute'] | undefined {
  let path: string;
  try {
    path = new URL(request.url).pathname;
  } catch {
    return undefined;
  }
  const route = ROUTES.find(([pattern]) => pattern.test(path))?.[1];
  return typeof route === 'function' ? route(request.method) : route;
}
