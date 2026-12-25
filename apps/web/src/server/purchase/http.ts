import { randomUUID } from 'node:crypto';
import {
  PurchaseAttachmentSchema,
  PurchaseListQuerySchema,
  PurchaseListViewSchema,
  PurchaseOriginalDownloadSchema,
  PurchasePrivateUrlSchema,
  PurchaseStatisticsSchema,
  PurchaseViewSchema,
} from '@insignia/contracts';
import type { AdminFailureDiagnostic } from '@insignia/observability';
import { AdminOnlineIdentityError } from '@insignia/shopify';
import { AdminRecoveryAuthorityError } from '../admin/auth.ts';
import type { AdminActor } from '../admin/contracts.js';
import {
  ADMIN_BUSY_RETRY_AFTER_SECONDS,
  mutationOrigin,
  readWithCurrentGrant,
  recordAdminFailure,
  shopifyBusy,
  validActor,
} from '../admin/http.ts';
import { artworkJsonBody } from '../artwork/body.ts';
import { canReadPrivacyRecords, canReadPurchaseRecords } from './access.ts';
import { unrecordedOrderCard } from './order-card.ts';
import type { PurchaseServices } from './service.ts';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
/** The purchase service's own message-classified unavailability; a 503, but not an unexpected failure. */
const CLASSIFIED_UNAVAILABLE: ReadonlySet<string> = new Set([
  'UNAVAILABLE',
  'SEARCH_UNAVAILABLE',
  'SEARCH_INCOMPLETE',
  'STORE_CALENDAR_UNAVAILABLE',
  'UNSUPPORTED_CURRENCY',
]);
export type PurchaseHttpServices = PurchaseServices & {
  /** Unexpected-failure (503) observation: route template, method and reduced error only. */
  recordAdminFailure?(failure: AdminFailureDiagnostic): void;
};
class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
export async function handlePurchaseRequest(
  request: Request,
  services: PurchaseHttpServices | undefined,
  route = '',
): Promise<Response> {
  const requestId = randomUUID();
  const respond = (data: unknown, status = 200, maximumBytes = 1048576) => {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > maximumBytes) throw new HttpError(503, 'RESPONSE_TOO_LARGE');
    return new Response(text, {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  };
  // Authentication failures are observed by the authenticator (admin_authentication), not recorded here.
  let authenticated = false;
  try {
    if (!services) throw new HttpError(503, 'UNAVAILABLE');
    if (!/^Bearer [^\s]{1,8192}$/.test(request.headers.get('Authorization') ?? ''))
      throw new HttpError(401, 'UNAUTHORIZED');
    // Order artwork reads and every order write are staff-sensitive: fresh online exchange.
    const sensitive =
      request.method !== 'GET' ||
      /^[^/]+\/artwork\//.test(route) ||
      route.startsWith('order-card/') ||
      route === 'privacy' ||
      route.startsWith('privacy/');
    let actor: AdminActor | null;
    try {
      actor = await services.authenticate(request, sensitive ? { fresh: true } : undefined);
    } catch (error) {
      if (!shopifyBusy(error)) throw error;
      const response = respond(
        { code: 'BUSY', message: 'Shopify is busy right now. Wait a few seconds and try again.', requestId },
        409,
      );
      response.headers.set('Retry-After', String(ADMIN_BUSY_RETRY_AFTER_SECONDS));
      return response;
    }
    authenticated = true;
    if (!validActor(actor, Date.now())) throw new HttpError(401, 'UNAUTHORIZED');
    if (!canReadPurchaseRecords(actor)) throw new HttpError(403, 'PERMISSION_REQUIRED');
    const url = new URL(request.url);
    if (url.searchParams.has('shop') && url.searchParams.get('shop') !== actor.shop)
      throw new HttpError(403, 'SHOP_MISMATCH');
    if (route === 'privacy' || route.startsWith('privacy/')) {
      if (!canReadPrivacyRecords(actor)) throw new HttpError(403, 'PERMISSION_REQUIRED');
      if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED');
      if (route === 'privacy') {
        const after = url.searchParams.get('after');
        if (after && !UUID.test(after)) throw new HttpError(400, 'INVALID_REQUEST');
        return respond(await services.privacyRequests(actor, after));
      }
      const [, inboxId, kind, purchaseId, setKind, setId, ...remaining] = route.split('/');
      if (!inboxId || !UUID.test(inboxId) || remaining.length) throw new HttpError(404, 'NOT_FOUND');
      let value: unknown;
      if (!kind && !purchaseId) value = await services.privacyRequest(actor, inboxId);
      else if (kind === 'orders' && purchaseId && UUID.test(purchaseId)) {
        if (!setKind && !setId) value = await services.privacyOrder(actor, inboxId, purchaseId);
        else if (setKind === 'sets' && setId && UUID.test(setId))
          value = await services.privacyOrder(actor, inboxId, purchaseId, setId);
        else throw new HttpError(404, 'NOT_FOUND');
      } else throw new HttpError(404, 'NOT_FOUND');
      if (!value) throw new HttpError(404, 'NOT_FOUND');
      return respond(value, 200, 4194304);
    }
    if (route === 'statistics') {
      if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED');
      if (url.searchParams.size) throw new HttpError(400, 'INVALID_REQUEST');
      return respond(PurchaseStatisticsSchema.parse(await services.statistics(actor)));
    }
    if (route.startsWith('order-card/')) {
      if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED');
      const orderId = route.slice('order-card/'.length);
      if (!/^[1-9][0-9]{0,19}$/.test(orderId)) throw new HttpError(404, 'NOT_FOUND');
      const locale = url.searchParams.get('locale');
      const card = await readWithCurrentGrant(request, services, actor, (current) =>
        services.orderCard(current, `gid://shopify/Order/${orderId}`, locale),
      );
      // Shopify doesn't return this order: another store's, or one too old to read that Insignia never recorded.
      return card ? respond(card) : respond(unrecordedOrderCard(false, locale), 404);
    }
    const [id, action, assetId, purpose, ...extra] = route.split('/');
    // Older pages don't ask for the order note or the pixels, and refuse a field they don't know.
    const pixels = url.searchParams.get('pixels') === '1';
    if (extra.length || (id && !UUID.test(id))) throw new HttpError(404, 'NOT_FOUND');
    if (request.method === 'GET') {
      if (!route) {
        const allowed = new Set(['before', 'limit', 'sort', 'q', 'artwork', 'createdFrom', 'createdBefore', 'shop']);
        if ([...url.searchParams.keys()].some((key) => !allowed.has(key) || url.searchParams.getAll(key).length !== 1))
          throw new HttpError(400, 'INVALID_REQUEST');
        const query = PurchaseListQuerySchema.safeParse({
          before: url.searchParams.get('before'),
          limit: Number(url.searchParams.get('limit') ?? '20'),
          ...Object.fromEntries(
            ['sort', 'q', 'artwork', 'createdFrom', 'createdBefore'].flatMap((key) =>
              url.searchParams.has(key) ? [[key, url.searchParams.get(key)]] : [],
            ),
          ),
        });
        if (!query.success) throw new HttpError(400, 'INVALID_REQUEST');
        // An order search reads order names from Shopify before it records them, so after a revoked
        // grant the list is repeated once for the same staff session (labels alone are optional).
        const list = await readWithCurrentGrant(request, services, actor, (current) => {
          if (!canReadPurchaseRecords(current)) throw new HttpError(403, 'PERMISSION_REQUIRED');
          return services.list(current, query.data);
        });
        return respond(PurchaseListViewSchema.parse(list));
      }
      if (id && !action) {
        const view = await services.get(actor, id, { note: url.searchParams.get('note') === '1', pixels });
        if (!view) throw new HttpError(404, 'NOT_FOUND');
        return respond(PurchaseViewSchema.parse(view));
      }
      if (
        id &&
        action === 'artwork' &&
        assetId &&
        UUID.test(assetId) &&
        ['download', 'preview'].includes(purpose ?? '')
      ) {
        // Pages from before this send neither a place nor the history mark.
        const [groupIndex, ...placementId] = url.searchParams.get('place')?.split(':') ?? [];
        if (groupIndex !== undefined && !/^\d{1,6}$/.test(groupIndex)) throw new HttpError(400, 'INVALID_REQUEST');
        const use = {
          ...(groupIndex !== undefined && {
            place: { groupIndex: Number(groupIndex), placementId: placementId.join(':') },
          }),
          history: url.searchParams.get('history') === '1',
        };
        const value =
          purpose === 'download'
            ? await services.download(actor, id, assetId, { name: url.searchParams.get('name') ?? undefined, ...use })
            : await services.preview(actor, id, assetId, { sheet: url.searchParams.get('sheet') === '1', ...use });
        if (purpose === 'download' && url.searchParams.get('metadata') === '1')
          return respond(PurchaseOriginalDownloadSchema.parse(value));
        return respond(
          PurchasePrivateUrlSchema.parse({
            url: value.url,
            expiresAt: value.expiresAt,
            ...('aspectRatio' in value ? { aspectRatio: value.aspectRatio } : {}),
          }),
        );
      }
      throw new HttpError(404, 'NOT_FOUND');
    }
    if (request.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED');
    if (!mutationOrigin(request, services.appOrigin)) throw new HttpError(403, 'ORIGIN_DENIED');
    if (actor.canUploadArtwork !== true) throw new HttpError(403, 'PERMISSION_REQUIRED');
    if (!id || assetId || purpose || action !== 'artwork') throw new HttpError(404, 'NOT_FOUND');
    const body = await artworkJsonBody(request);
    if (!body) throw new HttpError(400, 'INVALID_REQUEST');
    const parsed = PurchaseAttachmentSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
    await services.attach(actor, id, parsed.data);
    const view = await services.get(actor, id, { pixels });
    if (!view) throw new HttpError(404, 'NOT_FOUND');
    return respond(PurchaseViewSchema.parse(view));
  } catch (error) {
    if (error instanceof AdminOnlineIdentityError && error.stage === 'ONLINE_EXCHANGE_REFRESH_REQUIRED') {
      const response = respond({ code: 'UNAUTHORIZED', message: 'Fresh merchant identity required', requestId }, 401);
      response.headers.set('X-Shopify-Retry-Invalid-Session-Request', '1');
      return response;
    }
    if (error instanceof AdminRecoveryAuthorityError)
      return respond({ code: 'PERMISSION_REQUIRED', message: 'Purchase request requires review', requestId }, 403);
    const code =
      error instanceof HttpError
        ? error.code
        : typeof error === 'object' && error && 'code' in error
          ? String(error.code)
          : error instanceof Error
            ? error.message
            : 'UNAVAILABLE';
    const status =
      error instanceof HttpError
        ? error.status
        : ((
            {
              NOT_FOUND: 404,
              CONFLICT: 409,
              LOCKED: 409,
              EXPIRED: 410,
              INVALID: 400,
              MERCHANT_REQUIRED: 403,
              INVALID_ARTWORK_COMMAND: 400,
              ARTWORK_UNAVAILABLE: 410,
            } as Record<string, number>
          )[code] ?? 503);
    if (
      services &&
      authenticated &&
      status === 503 &&
      !(error instanceof HttpError) &&
      !CLASSIFIED_UNAVAILABLE.has(code)
    )
      recordAdminFailure(services, request, 'purchases', error);
    return respond(
      {
        code: status === 503 ? 'UNAVAILABLE' : code,
        message: status === 503 ? 'Purchase dependency unavailable' : 'Purchase request requires review',
        requestId,
      },
      status,
    );
  }
}
