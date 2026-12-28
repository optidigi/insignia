import { randomUUID } from 'node:crypto';
import type { AdminFailureDiagnostic } from '@insignia/observability';

// A registry symbol, so separately bundled server modules share one id per request.
const CORRELATION = Symbol.for('insignia.admin.correlationId');

export function requestCorrelationId(request: Request): string {
  const holder = request as unknown as { [CORRELATION]?: string };
  const existing = holder[CORRELATION];
  if (existing) return existing;
  const correlationId = randomUUID();
  Object.defineProperty(holder, CORRELATION, { value: correlationId, enumerable: false });
  return correlationId;
}

const STORE = Symbol.for('insignia.admin.store');
/** The store of a verified session token, for the report of an error before or after the rest is known. */
export function rememberStore(request: Request, shopDomain: string): void {
  if (!requestStore(request)) Object.defineProperty(request, STORE, { value: { shopDomain }, enumerable: false });
}
export const requestStore = (request: Request) => (request as unknown as { [STORE]?: { shopDomain: string } })[STORE];

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const tenantOf = (actor: { tenantShopId: string } | null | undefined): { shopId?: string } =>
  actor && TENANT_ID.test(actor.tenantShopId) ? { shopId: actor.tenantShopId } : {};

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
