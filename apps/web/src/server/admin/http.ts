import { CommandDigestConflictError } from '@insignia/application';
import {
  currencyExponent,
  MAX_INCLUDED_PRODUCTS,
  MethodConfigurationSchema,
  parsePriceMinor,
} from '@insignia/contracts';
import {
  type AdminFailureDiagnostic,
  type ConfigTimingDiagnostic,
  describeAdminFailureCause,
  describeUnexpectedError,
  type OriginDenialDiagnostic,
} from '@insignia/observability';
import {
  AdminOnlineIdentityError,
  type CatalogProductIdentity,
  CatalogReadError,
  OrderPresentationReadError,
  PartnerSubscriptionError,
  PublicationAdminError,
  ShopifyAdminUnavailableError,
} from '@insignia/shopify';
import { type ConfigRejectionCode, EDIT_PERMISSION_REQUIRED, SETUP_CHANGED } from '../../shared/config-rejection.ts';
import { ConfigProductNotFoundError, PUBLICATION_REQUEST_DEADLINE_MS, resendOutcome } from '../merchant-config.ts';
import { logOriginDenial } from '../observability.ts';
import { isStopping, RESTART_WAIT_MS, runPublication } from '../publication-drain.ts';
import { SelectedEditPermissionError, SelectedSetupAuthorityError } from '../selected-product.ts';
import { selectedMediaUrlsValid } from '../selected-product-media-urls.ts';
import { AdminAuthenticationBusyError, type AdminAuthenticationOptions, AdminRecoveryAuthorityError } from './auth.ts';
import { configStage, timeConfigRequest } from './config-timing.ts';
import type {
  AdminActor,
  AdminServices,
  CatalogProduct,
  CommandOutcome,
  ConfigRejectionAction,
  ConfigurationFilter,
} from './contracts.js';
import { MethodAuthorizationError, MethodCurrencyConflictError } from './methods.ts';
import { publicationStage, timePublication } from './publication-timing.ts';
import { requestCorrelationId } from './request-context.ts';

export type AdminRoute =
  | { kind: 'list' }
  | { kind: 'config'; productId: string }
  | { kind: 'readiness' }
  | { kind: 'billing' }
  | { kind: 'setup-status' }
  | { kind: 'included-products' }
  | { kind: 'methods' }
  | { kind: 'method'; methodId: string }
  | { kind: 'signing' };
const PRODUCT_NUMBER = /^[1-9][0-9]{0,19}$/;
const isConfigurationFilter = (value: string | null): value is ConfigurationFilter | null =>
  value === null || value === 'configured' || value === 'draft' || value === 'published';
const PRODUCT_ID = /^gid:\/\/shopify\/Product\/[1-9][0-9]*$/;
const CONFIG_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VERSION = /^(0|[1-9][0-9]{0,18})$/;
const METHOD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const MAX_BODY = 256_000;

export function productGid(segment: string): string | null {
  return /^[1-9][0-9]*$/.test(segment) ? `gid://shopify/Product/${segment}` : null;
}

export function adminJson(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      Vary: 'Authorization, Origin',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Shopify answered with throttling or an outage; nothing about the request was wrong. Partner
 * subscription errors state transience for the buyer API (spec §8.3) only: admin routes keep their 503.
 */
export function shopifyBusy(error: unknown): boolean {
  return (
    error instanceof AdminAuthenticationBusyError ||
    error instanceof ShopifyAdminUnavailableError ||
    (error instanceof Error &&
      !(error instanceof PartnerSubscriptionError) &&
      (error as { transient?: unknown }).transient === true)
  );
}
/** Transient provider conditions are 409 BUSY with Retry-After, never a 5xx (spec §13.1). */
export function adminBusy(): Response {
  const response = adminJson(409, {
    code: 'BUSY',
    error: 'Shopify is busy right now. Wait a few seconds and try again.',
  });
  response.headers.set('Retry-After', String(ADMIN_BUSY_RETRY_AFTER_SECONDS));
  return response;
}
export const ADMIN_BUSY_RETRY_AFTER_SECONDS = 2;
function authenticationBusy(error: unknown): boolean {
  return (
    error instanceof AdminAuthenticationBusyError ||
    (error instanceof Error && (error as { authentication?: unknown }).authentication === true && shopifyBusy(error))
  );
}
/** BUSY only when nothing can have happened: authentication (before any effect) or a read.
 * A failed mutation may already have had an effect and keeps its ambiguous 503. This is a promise to the admin pages:
 * they send a request answered BUSY again by themselves and forget its idempotency key (admin-request.ts). */
export function busyWithoutEffect(request: Request, error: unknown): boolean {
  return authenticationBusy(error) || (request.method === 'GET' && shopifyBusy(error));
}

export function validActor(actor: AdminActor | null, now: number): actor is AdminActor {
  return (
    !!actor &&
    /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(actor.shop) &&
    /^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(actor.shopId) &&
    !!actor.installationId &&
    !!actor.staffId &&
    !!actor.sessionId &&
    Number.isFinite(actor.expiresAtMs) &&
    actor.expiresAtMs > now
  );
}

export type OriginDenialRecorder = (denial: OriginDenialDiagnostic) => void;
const OBSERVED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Describes a refused request by method, URL path and Origin host only: never its query, headers, cookies or body. */
export function originDenial(request: Request): OriginDenialDiagnostic | null {
  if (!OBSERVED_METHODS.has(request.method)) return null;
  let path: string | undefined;
  try {
    const pathname = new URL(request.url).pathname;
    if (/^\/[A-Za-z0-9._~/-]{0,255}$/.test(pathname)) path = pathname;
  } catch {
    // Path omitted.
  }
  const origin = request.headers.get('Origin');
  let originHost = 'none';
  if (origin !== null) {
    try {
      const host = new URL(origin).host;
      originHost = /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(host) ? host : 'invalid';
    } catch {
      originHost = 'invalid';
    }
  }
  return { httpMethod: request.method as OriginDenialDiagnostic['httpMethod'], ...(path ? { path } : {}), originHost };
}

/** Logs a 403 Origin denied at warn. Best effort: a failing recorder never changes the response. */
export function recordOriginDenial(request: Request, record: OriginDenialRecorder = logOriginDenial): void {
  try {
    const denial = originDenial(request);
    if (denial) record(denial);
  } catch {
    // Observation is best effort.
  }
}

export function mutationOrigin(
  request: Request,
  appOrigin: string,
  record: OriginDenialRecorder = logOriginDenial,
): boolean {
  let allowed = false;
  try {
    const configured = new URL(appOrigin);
    const requested = new URL(request.url);
    const forwardedHttps = configured.protocol === 'https:' && requested.protocol === 'http:';
    allowed =
      request.headers.get('Origin') === configured.origin &&
      requested.host === configured.host &&
      (requested.protocol === configured.protocol || forwardedHttps) &&
      request.headers.get('Sec-Fetch-Site') !== 'cross-site';
  } catch {
    allowed = false;
  }
  if (!allowed) recordOriginDenial(request, record);
  return allowed;
}

const validPlaces = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_INCLUDED_PRODUCTS;

async function bodyObject(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return null;
  const limit = /^[a-f0-9]{64}$/.test(request.headers.get('X-Insignia-Setup-Authority') ?? '') ? 1_048_576 : MAX_BODY;
  const contentLength = request.headers.get('Content-Length');
  if (contentLength && Number(contentLength) > limit) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** #713: an editor opts in to the create answer's draft, version and installation with this header. An editor
 * loaded before it parses the id-only answer strictly, so without the header create and its replays answer as
 * they always did. */
const CREATE_RESULT_HEADER = 'X-Insignia-Create-Result';
const CREATE_RESULT_VERSION = 'version';
/** #656: an editor opts in to the saved view in the save answer with this header, so Publish (and a plain save) needs
 * no editor read after the save. Without it, a save and its replays answer with the version alone, as before. */
const SAVE_RESULT_HEADER = 'X-Insignia-Save-Result';
const SAVE_RESULT_VIEW = 'view';

/** #656: the editor view after a committed save, read as GET reads it, from a product read started alongside the
 * save. The save has committed whatever happens here: a view that cannot be read, or that names another product,
 * is left out, and the editor reads it itself. */
async function viewAfterSave(
  services: AdminServices,
  actor: AdminActor,
  productId: string,
  product: Promise<CatalogProduct | null>,
): Promise<Awaited<ReturnType<AdminServices['configs']['read']>> | null> {
  try {
    const view = await services.configs.read(actor, productId, product);
    return view.product.id === productId ? view : null;
  } catch {
    return null;
  }
}

function outcome(
  services: AdminServices,
  action: ConfigRejectionAction,
  result: CommandOutcome,
  createResult = false,
): Response {
  switch (result.kind) {
    case 'created':
      return adminJson(201, createResult ? result : { kind: result.kind, configId: result.configId });
    case 'saved':
      return adminJson(200, result);
    case 'accepted':
    case 'resend':
      return adminJson(202, result);
    case 'conflict':
      return adminJson(409, result);
    case 'invalid':
      services.recordConfigRejection?.({ action, code: result.code });
      return adminJson(422, result);
  }
}

async function authenticateAdmin(
  request: Request,
  services: AdminServices,
  failureRoute: AdminFailureDiagnostic['adminRoute'],
  options?: AdminAuthenticationOptions,
): Promise<AdminActor | Response> {
  let actor: AdminActor | null;
  try {
    actor = await services.authenticate(request, options);
  } catch (error) {
    if (sessionRefreshRequired(error)) return sessionRefreshResponse();
    if (shopifyBusy(error)) return adminBusy();
    recordAdminFailure(services, request, failureRoute, error);
    return adminJson(503, { error: 'Authentication unavailable' });
  }
  if (!validActor(actor, Date.now())) {
    if (actor !== null) services.recordAuthenticationRejection?.('AUTHENTICATED_ACTOR_REJECTED');
    return adminJson(401, { error: 'Authentication required' });
  }
  return actor;
}

/** The online exchange needs a newer App Bridge session token: 401 with Shopify's retry signal. */
export function sessionRefreshRequired(error: unknown): boolean {
  return error instanceof AdminOnlineIdentityError && error.stage === 'ONLINE_EXCHANGE_REFRESH_REQUIRED';
}
export function sessionRefreshResponse(): Response {
  const response = adminJson(401, { error: 'Authentication required' });
  response.headers.set('X-Shopify-Retry-Invalid-Session-Request', '1');
  return response;
}

/** Shopify refused a read after authentication with 401: usually another request's online
 * exchange for the same staff session revoked the grant this request authenticated with (#480). */
export function onlineGrantRejected(error: unknown): boolean {
  return (
    (error instanceof CatalogReadError && error.kind === 'http_error' && error.status === 401) ||
    (error instanceof PublicationAdminError && error.kind === 'unauthorized') ||
    (error instanceof OrderPresentationReadError && error.status === 401)
  );
}

/** Runs an authenticated Shopify read. If Shopify refuses the request's online grant, the request
 * re-authenticates as editor recovery (`recoverFrom`): Shopify and the app recheck the same staff
 * session and installation, taking the newer grant another request exchanged, or one shared
 * exchange. Then only the read is repeated, once, for the same staff, session and installation.
 * A changed identity or lost read permission throws AdminRecoveryAuthorityError; a session token
 * too old to exchange throws ONLINE_EXCHANGE_REFRESH_REQUIRED (401, the client retries). */
export async function readWithCurrentGrant<T>(
  request: Request,
  services: Pick<AdminServices, 'authenticate'>,
  actor: AdminActor,
  read: (actor: AdminActor) => Promise<T>,
): Promise<T> {
  try {
    return await read(actor);
  } catch (error) {
    if (!onlineGrantRejected(error)) throw error;
  }
  const refreshed = await services.authenticate(request, { recoverFrom: actor });
  if (!refreshed) throw new AdminOnlineIdentityError('ONLINE_EXCHANGE_REFRESH_REQUIRED');
  if (
    !validActor(refreshed, Date.now()) ||
    (actor.canRead && !refreshed.canRead) ||
    (actor.canReadOrders && !refreshed.canReadOrders) ||
    refreshed.shop !== actor.shop ||
    refreshed.shopId !== actor.shopId ||
    refreshed.tenantShopId !== actor.tenantShopId ||
    refreshed.installationId !== actor.installationId ||
    refreshed.installationGeneration !== actor.installationGeneration ||
    refreshed.staffId !== actor.staffId ||
    refreshed.sessionId !== actor.sessionId
  )
    throw new AdminRecoveryAuthorityError();
  return read(refreshed);
}

async function readProductConfig(services: AdminServices, actor: AdminActor, productId: string): Promise<Response> {
  // #713: the view is built from this request's product read, which the service overlaps with its own reads
  // and reads no second time. A missing product still answers 404, and the service discards those reads.
  let view: Awaited<ReturnType<AdminServices['configs']['read']>>;
  const product = configStage('product-read', () => services.catalog.get(actor, productId));
  // The service awaits this promise itself; observing it here keeps a wrapper that drops it from leaving an
  // unhandled rejection. The promise handed on still rejects normally.
  product.catch(() => undefined);
  try {
    view = await services.configs.read(actor, productId, product);
  } catch (error) {
    if (error instanceof ConfigProductNotFoundError) return adminJson(404, { error: 'Product not found' });
    throw error;
  }
  if (view.product.id !== productId) return adminJson(503, { error: 'Product identity mismatch' });
  return adminJson(200, view);
}

/** A 422 from the configuration route: observable by reason code only, never by request content. */
function configRejected(
  services: AdminServices,
  action: ConfigRejectionAction,
  code: ConfigRejectionCode,
  body: Record<string, unknown>,
): Response {
  services.recordConfigRejection?.({ action, code });
  return adminJson(422, { ...body, code });
}

const FAILURE_ROUTES = {
  list: 'catalog',
  readiness: 'readiness',
  billing: 'billing',
  'setup-status': 'setup-status',
  'included-products': 'included-products',
  methods: 'methods',
  method: 'method',
  signing: 'signing',
} as const satisfies Record<Exclude<AdminRoute['kind'], 'config'>, AdminFailureDiagnostic['adminRoute']>;
const FAILURE_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Unexpected failures are recorded by route template, reduced error, bounded provider cause, internal
 * tenant id and the request's correlation id (shared with its authentication lines); recording never
 * changes the response. `httpStatus` marks a diagnosable 4xx answer, which is logged at warn. */
export function recordAdminFailure(
  services: Pick<AdminServices, 'recordAdminFailure'>,
  request: Request,
  adminRoute: AdminFailureDiagnostic['adminRoute'],
  error: unknown,
  context: { actor?: AdminActor | null; httpStatus?: number } = {},
): void {
  if (!services.recordAdminFailure || !FAILURE_METHODS.includes(request.method)) return;
  try {
    const tenant = context.actor?.tenantShopId;
    services.recordAdminFailure({
      adminRoute,
      httpMethod: request.method as AdminFailureDiagnostic['httpMethod'],
      ...describeUnexpectedError(error),
      ...describeAdminFailureCause(error),
      correlationId: requestCorrelationId(request),
      ...(tenant && TENANT_ID.test(tenant) ? { shopId: tenant } : {}),
      ...(context.httpStatus === undefined ? {} : { httpStatus: context.httpStatus }),
    });
  } catch {
    // Observation is best effort; the caller still receives the same 503.
  }
}

/** The timing outcome of a configuration request, from its response status alone. */
function configTimingOutcome(settled: { value: Response } | { error: unknown }): ConfigTimingDiagnostic['outcome'] {
  if ('error' in settled) return 'failure';
  const status = settled.value.status;
  if (status < 300) return 'success';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 422) return 'invalid';
  return status >= 500 ? 'failure' : 'refused';
}

/** Authenticated API boundary. A bare document route contains no private data. */
export async function handleAdminRequest(
  request: Request,
  services: AdminServices | undefined,
  route: AdminRoute,
): Promise<Response> {
  if (!services) return adminJson(503, { error: 'Admin service unavailable' });
  // A publish's steps may run until PUBLICATION_REQUEST_DEADLINE_MS after this moment (owner, 25 Nov 2026).
  const acceptedAtMs = Date.now();
  if (route.kind !== 'config' || !services.recordConfigTiming)
    return handleAuthenticatedAdminRequest(request, services, route, acceptedAtMs);
  // #713: one timing line per editor read, draft save or draft create; other commands are not reported here.
  let operation: ConfigTimingDiagnostic['operation'] | null = request.method === 'GET' ? 'read' : null;
  return timeConfigRequest(
    requestCorrelationId(request),
    () =>
      handleAuthenticatedAdminRequest(request, services, route, acceptedAtMs, (named) => {
        operation = named;
      }),
    (settled) => (operation ? { operation, outcome: configTimingOutcome(settled) } : null),
    services.recordConfigTiming,
  );
}

async function handleAuthenticatedAdminRequest(
  request: Request,
  services: AdminServices,
  route: AdminRoute,
  acceptedAtMs: number,
  nameConfigOperation: (operation: 'save' | 'create') => void = () => {},
): Promise<Response> {
  const url = new URL(request.url);
  const bearer = request.headers.get('Authorization') ?? '';
  if (!/^Bearer [^\s]{1,8192}$/.test(bearer)) {
    services.recordAuthenticationRejection?.(
      request.headers.has('Authorization') ? 'BEARER_MALFORMED' : 'BEARER_MISSING',
    );
    return adminJson(401, { error: 'Authentication required' });
  }
  const failureRoute =
    route.kind === 'config'
      ? request.method === 'GET'
        ? 'product-config'
        : 'product-config-command'
      : FAILURE_ROUTES[route.kind];
  // Signing (owner key setup and status) is staff-sensitive: it always uses a fresh online exchange.
  // Viewing billing is not: it reads the subscription with the app's Partner credential and needs
  // only read permission, like the catalog. Billing management happens in Shopify's own billing
  // page, and choosing the plan's products re-authenticates fresh below. A fresh exchange here also
  // revoked the online token every concurrent read of the same screen was using (#480, #482).
  // Decision (Dec 2026, owner-delegated, #781): this narrows #451, which listed the billing route
  // as staff-sensitive; the billing view takes the reused grant within the 5-minute reuse cap.
  const authenticated = await configStage('authentication', () =>
    authenticateAdmin(request, services, failureRoute, route.kind === 'signing' ? { fresh: true } : undefined),
  );
  if (authenticated instanceof Response) return authenticated;
  const actor = authenticated;
  if (url.searchParams.has('shop') && url.searchParams.get('shop') !== actor.shop)
    return adminJson(403, { error: 'Shop mismatch' });
  if (!actor.canRead) return adminJson(403, { error: 'Read permission required' });

  try {
    if (route.kind === 'methods' || route.kind === 'method') {
      if (!services.methods) return adminJson(503, { error: 'Method library unavailable' });
      if (route.kind === 'methods' && request.method === 'GET') {
        const methods = services.methods;
        const catalog = methods.catalog;
        if (url.searchParams.get('view') === 'catalog')
          return catalog
            ? adminJson(200, await readWithCurrentGrant(request, services, actor, (current) => catalog(current)))
            : adminJson(503, { error: 'Method catalog unavailable' });
        return adminJson(200, await readWithCurrentGrant(request, services, actor, (current) => methods.list(current)));
      }
      const item = route.kind === 'method';
      const methodId = item && METHOD_ID.test(route.methodId) ? route.methodId.toLowerCase() : null;
      if (methodId && request.method === 'GET' && url.searchParams.get('view') === 'live-prices') {
        const livePrices = services.methods.livePrices;
        return livePrices
          ? adminJson(
              200,
              await readWithCurrentGrant(request, services, actor, (current) => livePrices(current, methodId)),
            )
          : adminJson(503, { error: 'Method catalog unavailable' });
      }
      if ((item && !['PUT', 'DELETE'].includes(request.method)) || (!item && request.method !== 'POST'))
        return adminJson(405, { error: 'Method not allowed' });
      if (item && !methodId) return adminJson(404, { error: 'Method not found' });
      if (!actor.canEdit) return adminJson(403, { error: 'Edit permission required' });
      if (!mutationOrigin(request, services.appOrigin)) return adminJson(403, { error: 'Origin denied' });
      const key = request.headers.get('Idempotency-Key') ?? '';
      if (!KEY.test(key)) return adminJson(422, { error: 'Idempotency key required' });
      const body = await bodyObject(request);
      const methodAuthority = request.headers.get('X-Insignia-Method-Authority') ?? undefined;
      const methodCurrency = request.headers.get('X-Insignia-Method-Currency') ?? undefined;
      if (methodAuthority !== undefined && !/^[a-f0-9]{64}$/.test(methodAuthority))
        return adminJson(422, { error: 'Invalid Method authority' });
      if (body && 'configuration' in body && request.method !== 'DELETE') {
        if (
          methodAuthority === undefined ||
          methodCurrency === undefined ||
          currencyExponent(methodCurrency) === undefined
        )
          return adminJson(422, { error: 'Method authority and currency required' });
        if (!services.methods.saveConfiguration) return adminJson(503, { error: 'Method catalog unavailable' });
        const parsed = MethodConfigurationSchema.safeParse(body.configuration);
        if (
          !parsed.success ||
          (parsed.data.amount && parsePriceMinor(parsed.data.amount, methodCurrency) === null) ||
          Object.keys(body).sort().join(',') !== (item ? 'configuration,version' : 'configuration') ||
          (item &&
            (parsed.data.id !== route.methodId.toLowerCase() ||
              typeof body.version !== 'string' ||
              !/^[1-9][0-9]{0,17}$/.test(body.version)))
        )
          return adminJson(422, { error: 'Invalid method configuration' });
        const result = await services.methods.saveConfiguration(
          actor,
          parsed.data,
          item ? (body.version as string) : null,
          key,
          methodAuthority,
          methodCurrency,
        );
        return adminJson(result.kind === 'conflict' ? 409 : result.kind === 'created' ? 201 : 200, result);
      }
      const deleting = request.method === 'DELETE';
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      if (
        !body ||
        Object.keys(body).sort().join(',') !== (item ? (deleting ? 'version' : 'name,version') : 'name') ||
        (!deleting &&
          (!name ||
            name.length > 80 ||
            Array.from(name).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) ||
        (item && (typeof body.version !== 'string' || !/^[1-9][0-9]{0,17}$/.test(body.version)))
      )
        return adminJson(422, { error: 'Invalid method command' });
      const result = item
        ? deleting
          ? await services.methods.delete(actor, route.methodId, body.version as string, key, methodAuthority)
          : await services.methods.rename(actor, route.methodId, body.version as string, name, key)
        : await services.methods.create(actor, name, key);
      return adminJson(result.kind === 'conflict' ? 409 : result.kind === 'created' ? 201 : 200, result);
    }
    if (route.kind === 'billing') {
      if (request.method !== 'GET') return adminJson(405, { error: 'Method not allowed' });
      return services.billing
        ? adminJson(200, await services.billing(actor))
        : adminJson(503, { error: 'Billing status unavailable' });
    }
    if (route.kind === 'setup-status') {
      if (request.method !== 'GET' && request.method !== 'POST') return adminJson(405, { error: 'Method not allowed' });
      if (!services.setupStatus) return adminJson(503, { error: 'Setup status unavailable' });
      if (request.method === 'GET') return adminJson(200, await services.setupStatus(actor));
      if (!mutationOrigin(request, services.appOrigin)) return adminJson(403, { error: 'Origin denied' });
      if (!actor.canEdit) return adminJson(403, { error: 'Edit permission required' });
      const body = await bodyObject(request);
      if (!body || Object.keys(body).length !== 1 || body.action !== 'prepare')
        return adminJson(422, { error: 'Invalid command' });
      return adminJson(200, await services.setupStatus(actor, true));
    }
    if (route.kind === 'included-products') {
      if (request.method !== 'GET' && request.method !== 'POST') return adminJson(405, { error: 'Method not allowed' });
      const included = services.includedProducts;
      if (!included) return adminJson(503, { error: 'Included products unavailable' });
      const ownerRequired = () =>
        adminJson(403, { error: 'Store owner access required', code: 'STORE_OWNER_REQUIRED' });
      if (!actor.isAccountOwner || !actor.canEdit) return ownerRequired();
      if (request.method === 'GET') {
        const input = {
          places: Number(url.searchParams.get('places')),
          publishing: url.searchParams.get('publishing'),
          ids: url.searchParams.get('ids')?.split(',') ?? null,
          query: (url.searchParams.get('q') ?? '').trim(),
          cursor: url.searchParams.get('cursor'),
        };
        const numbers = [input.publishing, input.cursor, ...(input.ids ?? [])].filter((value) => value !== null);
        if (
          !validPlaces(input.places) ||
          input.query.length > 100 ||
          (input.ids && input.ids.length > 50) ||
          !numbers.every((value) => PRODUCT_NUMBER.test(value))
        )
          return adminJson(422, { error: 'Invalid search' });
        return adminJson(
          200,
          await readWithCurrentGrant(request, services, actor, (current) => included.list(current, input)),
        );
      }
      if (!mutationOrigin(request, services.appOrigin)) return adminJson(403, { error: 'Origin denied' });
      const body = await bodyObject(request);
      const { places, productIds, version } = body ?? {};
      if (
        !body ||
        Object.keys(body).length !== 3 ||
        !validPlaces(places) ||
        typeof version !== 'string' ||
        version.length > 64 ||
        !Array.isArray(productIds) ||
        !productIds.length ||
        productIds.length > places ||
        !productIds.every((id): id is string => typeof id === 'string' && PRODUCT_NUMBER.test(id)) ||
        new Set(productIds).size !== productIds.length
      )
        return adminJson(422, { error: 'Invalid choice' });
      const fresh = await authenticateAdmin(request, services, failureRoute, { fresh: true });
      if (fresh instanceof Response) return fresh;
      if (fresh.tenantShopId !== actor.tenantShopId || fresh.staffId !== actor.staffId || !fresh.isAccountOwner)
        return ownerRequired();
      const result = await included.choose(fresh, { places, productIds, version });
      if (result === 'denied') return adminJson(403, { error: 'Current plan and store owner access required' });
      return result === 'chosen' ? adminJson(200, { chosen: true }) : adminJson(409, { error: 'The choice changed' });
    }
    if (route.kind === 'signing') {
      if (!services.signingOwner) return adminJson(503, { error: 'Signing setup unavailable' });
      if (!actor.canEdit) return adminJson(403, { error: 'Edit permission required' });
      if (request.method === 'GET') return adminJson(200, await services.signingOwner.status(actor));
      if (request.method !== 'POST') return adminJson(405, { error: 'Method not allowed' });
      if (!mutationOrigin(request, services.appOrigin)) return adminJson(403, { error: 'Origin denied' });
      const body = await bodyObject(request);
      if (!body || Object.keys(body).length !== 1 || body.action !== 'setup')
        return adminJson(422, { error: 'Invalid command' });
      const result = await services.signingOwner.start(actor, bearer.slice(7));
      return adminJson(result.state === 'PENDING' ? 202 : 200, result);
    }
    if (request.method === 'GET') {
      if (route.kind === 'readiness')
        return services.inspectReadiness
          ? adminJson(200, await readWithCurrentGrant(request, services, actor, services.inspectReadiness))
          : adminJson(503, { error: 'Readiness service unavailable' });
      if (route.kind === 'list') {
        const query = (url.searchParams.get('q') ?? '').trim();
        const cursor = url.searchParams.get('cursor');
        const configuration = url.searchParams.get('configuration');
        const limit = Number(url.searchParams.get('limit') ?? '20');
        if (
          query.length > 100 ||
          (cursor && (configuration === null ? cursor.length > 512 : !PRODUCT_NUMBER.test(cursor))) ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 20 ||
          !isConfigurationFilter(configuration)
        )
          return adminJson(422, { error: 'Invalid search' });
        return adminJson(
          200,
          await readWithCurrentGrant(request, services, actor, (current) =>
            services.catalog.list(current, {
              query,
              cursor,
              limit,
              ...(configuration ? { configuration } : {}),
            }),
          ),
        );
      }
      if (!PRODUCT_ID.test(route.productId)) return adminJson(404, { error: 'Product not found' });
      return await readWithCurrentGrant(request, services, actor, (current) =>
        readProductConfig(services, current, route.productId),
      );
    }
    if (route.kind !== 'config' || !PRODUCT_ID.test(route.productId) || !['POST', 'PUT'].includes(request.method))
      return adminJson(405, { error: 'Method not allowed' });
    if (!mutationOrigin(request, services.appOrigin)) return adminJson(403, { error: 'Origin denied' });
    if (!actor.canEdit) return adminJson(403, { error: 'Edit permission required', code: EDIT_PERMISSION_REQUIRED });
    const key = request.headers.get('Idempotency-Key') ?? '';
    if (!KEY.test(key))
      return configRejected(services, 'command', 'IDEMPOTENCY_KEY_REQUIRED', { error: 'Idempotency key required' });
    const body = await bodyObject(request);
    if (!body || 'shop' in body || 'shopId' in body || 'staffId' in body)
      return configRejected(services, 'command', 'INVALID_COMMAND', { error: 'Invalid command' });
    if (request.method === 'POST' && body.action === 'prepare' && Object.keys(body).length === 1) {
      const until = (await services.configs.preparingUntil?.(actor, route.productId)) ?? null;
      return adminJson(200, until ? { storePreparingUntil: until } : {});
    }
    const creating = request.method === 'POST' && body.action === 'create' && Object.keys(body).length === 1;
    const saving = request.method === 'PUT' && body.action === 'save';
    const removing =
      request.method === 'POST' &&
      body.action === 'remove' &&
      typeof body.draftVersion === 'string' &&
      VERSION.test(body.draftVersion) &&
      Object.keys(body).length === 2;
    // A pure read before any effect of the command, so only it is repeated after a revoked grant. Draft save, create
    // and remove need only the product's identity and the shop currency: one light read, handed to the command so it
    // reads neither again (#713). Every other command keeps the full product read.
    let identity: CatalogProductIdentity | undefined;
    let source: CatalogProduct | undefined;
    if (creating || saving || removing) {
      if (!removing) nameConfigOperation(creating ? 'create' : 'save');
      identity = await configStage('product-read', () =>
        readWithCurrentGrant(request, services, actor, (current) =>
          services.catalog.identity(current, route.productId),
        ),
      );
      if (identity.product?.id !== route.productId) return adminJson(404, { error: 'Product not found' });
      if (identity.product.isGiftCard && !removing)
        return configRejected(services, creating ? 'create' : 'save', 'GIFT_CARD_UNSUPPORTED', {
          error: 'Gift cards cannot be customized',
          noEffect: true,
        });
    } else {
      const read = await readWithCurrentGrant(request, services, actor, (current) =>
        services.catalog.get(current, route.productId),
      );
      if (!read || read.id !== route.productId) return adminJson(404, { error: 'Product not found' });
      source = read;
    }
    if (removing) {
      if (!services.configs.remove) return adminJson(503, { error: 'Removal unavailable' });
      const removal = { draftVersion: String(body.draftVersion), idempotencyKey: key };
      const result = await services.configs.remove(actor, route.productId, removal, identity);
      if (result === 'removed') return adminJson(200, { removed: true });
      return result === 'changed'
        ? adminJson(409, { error: 'The setup changed', code: SETUP_CHANGED })
        : adminJson(409, { error: 'Customization is live or still being published' });
    }
    if (request.method === 'POST' && body.action === 'reconcile') {
      const authority = request.headers.get('X-Insignia-Setup-Authority') ?? '';
      if (
        Object.keys(body).sort().join(',') !== 'action,operationKey,stage' ||
        (body.stage !== 'create' && body.stage !== 'save' && body.stage !== 'publish') ||
        typeof body.operationKey !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.operationKey) ||
        key !== `${body.operationKey}:reconcile` ||
        !/^[a-f0-9]{64}$/.test(authority)
      )
        return configRejected(services, 'reconcile', 'INVALID_RECONCILIATION_IDENTITY', {
          error: 'Invalid reconciliation identity',
        });
      return services.configs.reconcile
        ? adminJson(
            200,
            await services.configs.reconcile(actor, route.productId, {
              stage: body.stage,
              operationKey: body.operationKey,
              authority,
            }),
          )
        : adminJson(503, { error: 'Reconciliation unavailable' });
    }
    if (creating)
      return outcome(
        services,
        'create',
        await services.configs.create(
          actor,
          route.productId,
          key,
          request.headers.get('X-Insignia-Setup-Authority') ?? undefined,
          identity,
        ),
        request.headers.get(CREATE_RESULT_HEADER) === CREATE_RESULT_VERSION,
      );
    if (
      request.method === 'POST' &&
      (body.action === 'publish' || body.action === 'take-off') &&
      typeof body.configId === 'string' &&
      CONFIG_ID.test(body.configId) &&
      typeof body.draftVersion === 'string' &&
      VERSION.test(body.draftVersion) &&
      Object.keys(body).length === 3
    ) {
      const configId = body.configId;
      const draftVersion = body.draftVersion;
      const takeOff = body.action === 'take-off';
      const publish = async (): Promise<Response | CommandOutcome> => {
        // Publishing is staff-sensitive: confirm the same staff with a fresh online exchange. A request
        // that starts with a valid session token may then finish its steps on that online grant after
        // the token expires, until PUBLICATION_REQUEST_DEADLINE_MS after it was accepted (owner, 25 Nov 2026).
        const authenticating = publicationStage('authentication', () =>
          authenticateAdmin(request, services, failureRoute, {
            fresh: true,
            authorityUntilMs: acceptedAtMs + PUBLICATION_REQUEST_DEADLINE_MS,
          }),
        );
        // #656 O3: the publish reads that have no effect run alongside that exchange instead of after it (the
        // route actor may edit: checked above). Publish decides with them only once the exchange has confirmed
        // the staff member. A refused request stops them and answers once they settle, so none outlives it.
        // A take-off reads neither the plan nor preview images.
        const readAhead = takeOff
          ? undefined
          : services.configs.readAhead?.(actor, route.productId, { configId, draftVersion, idempotencyKey: key });
        const refused = async (response: Response) => {
          readAhead?.abort();
          await readAhead?.settled;
          return response;
        };
        let fresh: Awaited<typeof authenticating>;
        try {
          fresh = await authenticating;
        } catch (error) {
          readAhead?.abort();
          await readAhead?.settled;
          throw error;
        }
        if (fresh instanceof Response) return refused(fresh);
        if (fresh.shop !== actor.shop || fresh.staffId !== actor.staffId || fresh.tenantShopId !== actor.tenantShopId)
          return refused(adminJson(401, { error: 'Authentication required' }));
        if (!fresh.canEdit)
          return refused(adminJson(403, { error: 'Edit permission required', code: EDIT_PERMISSION_REQUIRED }));
        return services.configs.publish(fresh, route.productId, {
          configId,
          draftVersion,
          idempotencyKey: key,
          ...(takeOff ? { takeOff } : {}),
          // Publish reuses the route's own product read instead of reading it again (#656).
          ...(source ? { product: source } : {}),
          ...(readAhead ? { readAhead } : {}),
          ...(request.headers.has('X-Insignia-Setup-Authority')
            ? { authority: request.headers.get('X-Insignia-Setup-Authority')! }
            : {}),
        });
      };
      const timed = () =>
        timePublication(
          publish,
          (settled) =>
            'error' in settled
              ? { outcome: 'failure' }
              : settled.value instanceof Response
                ? { outcome: 'refused' }
                : settled.value.kind === 'accepted'
                  ? { outcome: 'accepted', state: settled.value.state }
                  : {
                      outcome:
                        settled.value.kind === 'resend' ||
                        settled.value.kind === 'conflict' ||
                        settled.value.kind === 'invalid'
                          ? settled.value.kind
                          : 'failure',
                    },
          services.recordPublicationTiming,
        );
      // #1161: a stopping web finishes the publishes it runs and starts no other.
      const result = await runPublication<Response | CommandOutcome>(timed, resendOutcome);
      if (result instanceof Response) return result;
      return outcome(
        services,
        'publish',
        result.kind === 'resend' && isStopping() ? { ...result, retryAfterMs: RESTART_WAIT_MS } : result,
      );
    }
    if (
      request.method === 'PUT' &&
      body.action === 'save' &&
      !selectedMediaUrlsValid(body.draft, services.appOrigin, route.productId)
    )
      return configRejected(services, 'save', 'MEDIA_URL_NOT_CANONICAL', {
        kind: 'invalid',
        noEffect: true,
        message: 'Reload owned preview media before saving. Delivery URLs cannot be stored in product configuration.',
      });
    if (
      request.method === 'PUT' &&
      body.action === 'save' &&
      typeof body.configId === 'string' &&
      CONFIG_ID.test(body.configId) &&
      typeof body.draftVersion === 'string' &&
      VERSION.test(body.draftVersion) &&
      body.draft &&
      typeof body.draft === 'object' &&
      !Array.isArray(body.draft) &&
      Object.keys(body).length === 4
    ) {
      // #656: the view's product read runs alongside the save; the rest of the view is read once it has committed.
      const product =
        request.headers.get(SAVE_RESULT_HEADER) === SAVE_RESULT_VIEW
          ? configStage('product-read', () => services.catalog.get(actor, route.productId))
          : null;
      product?.catch(() => undefined);
      const saved = await services.configs.save(
        actor,
        route.productId,
        {
          configId: body.configId,
          draftVersion: body.draftVersion,
          draft: body.draft,
          idempotencyKey: key,
          ...(request.headers.has('X-Insignia-Setup-Authority')
            ? { authority: request.headers.get('X-Insignia-Setup-Authority')! }
            : {}),
        },
        identity,
      );
      const view =
        product && saved.kind === 'saved' ? await viewAfterSave(services, actor, route.productId, product) : null;
      return outcome(services, 'save', view && saved.kind === 'saved' ? { ...saved, view } : saved);
    }
    return configRejected(services, 'command', 'INVALID_COMMAND', { error: 'Invalid command' });
  } catch (error) {
    if (error instanceof AdminRecoveryAuthorityError) {
      recordAdminFailure(services, request, failureRoute, error, { actor, httpStatus: 403 });
      return adminJson(403, { error: 'Current product read permission required' });
    }
    if (sessionRefreshRequired(error)) return sessionRefreshResponse();
    if (error instanceof SelectedSetupAuthorityError)
      return adminJson(403, {
        error: 'Current setup authority required',
        ...(error instanceof SelectedEditPermissionError ? { code: EDIT_PERMISSION_REQUIRED } : {}),
      });
    if (error instanceof MethodCurrencyConflictError) return adminJson(409, { error: error.message });
    if (error instanceof MethodAuthorizationError)
      return adminJson(403, { error: 'Current tenant installation required' });
    if (error instanceof CommandDigestConflictError)
      return adminJson(409, { kind: 'conflict', message: 'Command key was used for a different request' });
    if (busyWithoutEffect(request, error)) {
      recordAdminFailure(services, request, failureRoute, error, { actor, httpStatus: 409 });
      return adminBusy();
    }
    recordAdminFailure(services, request, failureRoute, error, { actor });
    return adminJson(503, { error: 'Admin service unavailable' });
  }
}
