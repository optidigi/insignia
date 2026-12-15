import { randomUUID } from 'node:crypto';
import {
  BuyerAcceptanceDeclinedError,
  BuyerRejectedError,
  type BuyerRejectionCode,
  type BuyerRejectionReason,
  CatalogContextUnavailable,
  EntitlementObservationUnavailableError,
  ShopDayChangedError,
} from '@insignia/application';
import {
  BUYER_CART_CAPACITY,
  BuyerAcceptanceSchema,
  BuyerCapabilitySchema,
  BuyerCartStateSchema,
  BuyerConfirmationSchema,
  BuyerDesignRestoreRequestSchema,
  BuyerDesignSchema,
  BuyerIdSchema,
  BuyerProposalRequestSchema,
  BuyerRenewalSchema,
  buyerCartCapacityViolation,
  parseBuyerResponse,
} from '@insignia/contracts';
import { BuyerStateError } from '@insignia/database';
import { type BuyerFailureDiagnostic, type BuyerTimingDiagnostic, createObservability } from '@insignia/observability';
import {
  CatalogReadError,
  ContextualPricingError,
  PartnerSubscriptionError,
  PrimaryMarketError,
  ShopContextError,
  ShopifyAdminUnavailableError,
  VariantAvailabilityError,
} from '@insignia/shopify';
import { buyerJsonBody } from './body.ts';
import {
  cacheStatus,
  proposalDiagnostics,
  proposalFailureStage,
  proposalStage,
  proposalTiming,
} from './diagnostics.ts';
import { registerBuyerHandoff } from './response-handoff.ts';
import { type BuyerServices, buyerResponseIssuanceGuard } from './service.ts';

const logger = createObservability().logger;

/**
 * Shopify's app proxy replaces every app 5xx with a bare 500 (no body or headers), so conditions a
 * buyer can act on, and transient ones a retry clears, must be 4xx. Only unexpected failures are 503.
 */
const REJECTIONS: Record<
  BuyerRejectionCode,
  { status: number; errorClass: BuyerFailureDiagnostic['errorClass']; message: string }
> = {
  REVIEW_REQUIRED: {
    status: 409,
    errorClass: 'ReviewRequired',
    message: 'Prices or selections changed. Review the complete customization again.',
  },
  UNSUPPORTED_MARKET: {
    status: 422,
    errorClass: 'UnsupportedMarket',
    message: 'Customization is not available for your country or currency.',
  },
  ARTWORK_EXPIRED: {
    status: 409,
    errorClass: 'ArtworkExpired',
    message: 'Your artwork is no longer available. Upload it again.',
  },
  POSITION_INVALID: {
    status: 422,
    errorClass: 'PositionInvalid',
    message: 'The artwork position is not allowed for this product. Adjust the position.',
  },
  PRODUCT_UNAVAILABLE: {
    status: 410,
    errorClass: 'ProductUnavailable',
    message: 'This product or option is no longer available.',
  },
  COUNTRY_REQUIRED: {
    status: 400,
    errorClass: 'CountryRequired',
    message: 'Your country is needed to customize this product.',
  },
  ENTITLEMENT_DENIED: {
    status: 403,
    errorClass: 'EntitlementDenied',
    message: 'Customization is not available in this store right now.',
  },
  CAPACITY_EXCEEDED: {
    status: 422,
    errorClass: 'CapacityExceeded',
    message: `Your cart has reached the customization limit of ${BUYER_CART_CAPACITY.variants} customized cart lines and ${BUYER_CART_CAPACITY.quantity.toLocaleString('en-US')} customized items. Remove items from your cart or lower quantities to continue.`,
  },
  /** Only an exhausted lifetime session quota (reason SESSION_QUOTA): no Retry-After, nothing helps until it expires. */
  RATE_LIMITED: {
    status: 429,
    errorClass: 'SessionQuotaExhausted',
    message: 'This customization session has reached its limit. Come back later to continue.',
  },
};
/** CAPACITY_EXCEEDED for over 200 cart lines in total: 32 / 10,000 is not what the buyer exceeded. */
const CART_LINES_MESSAGE =
  'Your cart has too many items to customize this design. Remove items from your cart to continue.';
const FAILED = 'Customization request could not be completed.';
/**
 * A provider read failure, and whether a later retry can complete it. Each error type owns that
 * knowledge: only throttling, Shopify 5xx and network/abort are transient, never 401/403 or a scope.
 */
function providerReadTransient(error: unknown): boolean | undefined {
  return error instanceof ShopifyAdminUnavailableError ||
    error instanceof ContextualPricingError ||
    error instanceof PartnerSubscriptionError ||
    error instanceof PrimaryMarketError ||
    error instanceof VariantAvailabilityError ||
    error instanceof ShopContextError ||
    error instanceof CatalogContextUnavailable ||
    error instanceof CatalogReadError
    ? error.transient
    : undefined;
}
/** Which provider read failed and its fixed kind, for diagnostics only; never in the response. */
function providerKind(error: unknown): BuyerFailureDiagnostic['providerKind'] {
  if (error instanceof VariantAvailabilityError) return `variant_availability.${error.kind}`;
  if (error instanceof ContextualPricingError) return `contextual_pricing.${error.kind}`;
  if (error instanceof PrimaryMarketError) return `primary_market.${error.kind}`;
  if (error instanceof ShopContextError) return `shop_context.${error.kind}`;
  if (error instanceof PartnerSubscriptionError) return `partner_subscription.${error.kind}`;
  if (error instanceof CatalogContextUnavailable) return `catalog_context.${error.reason}`;
  if (error instanceof CatalogReadError) return `catalog.${error.kind}`;
  if (error instanceof ShopifyAdminUnavailableError) return `shopify_admin.${error.reason ?? 'unavailable'}`;
  return undefined;
}
/** Release evidence failures by their fixed message; each keeps its own diagnostic class (#345). */
const RELEASE_FAILURES: Readonly<Record<string, BuyerFailureDiagnostic['errorClass']>> = {
  'Function artifact evidence invalid or mismatched': 'ReleaseEvidenceMismatch',
  'Function artifact expected build unavailable': 'ReleaseEvidenceMissing',
  'Trusted release source unavailable': 'ReleaseSourceUnavailable',
};
function classifyFailure(error: unknown): {
  status: number;
  code: string;
  message: string;
  /** Seconds until a retry can succeed: 409 BUSY, and 429 SESSION_RATE_LIMITED from the visitor window. */
  retryAfter?: string;
  /** Only BUSY: the identical request may be repeated after `retryAfter`. */
  retryable?: true;
  /** A rejection's public reason, such as a cart set owned by an earlier session (#340). */
  details?: { reason: BuyerRejectionReason };
  /** Absent for request/state errors that were never logged. */
  errorClass?: BuyerFailureDiagnostic['errorClass'];
} {
  if (error instanceof HttpError) return { status: error.status, code: error.code, message: FAILED };
  if (error instanceof BuyerStateError)
    return {
      status: { NOT_FOUND: 404, CONFLICT: 409, RATE_LIMITED: 429, SESSION_RATE_LIMITED: 429, INVALID: 422 }[error.code],
      code: error.code,
      message: FAILED,
      ...(error.retryAfterSeconds ? { retryAfter: String(error.retryAfterSeconds) } : {}),
    };
  if (error instanceof BuyerRejectedError)
    return {
      ...REJECTIONS[error.code],
      ...(error.reason === 'CART_LINES' ? { message: CART_LINES_MESSAGE } : {}),
      code: error.code,
      ...(error.reason ? { details: { reason: error.reason } } : {}),
    };
  // Shopify prices no node for a deleted variant; acceptance prices before it reads stock.
  if (error instanceof ContextualPricingError && error.kind === 'missing_variant')
    return { ...REJECTIONS.PRODUCT_UNAVAILABLE, code: 'PRODUCT_UNAVAILABLE' };
  const databaseCode = error && typeof error === 'object' && 'code' in error ? error.code : null;
  const provider = providerReadTransient(error);
  // Nothing was signed or stored; the same request (acceptance: the same idempotency key) can retry.
  const busy: BuyerFailureDiagnostic['errorClass'] | undefined =
    databaseCode === '55P03'
      ? 'DatabaseLockTimeout'
      : error instanceof ShopDayChangedError
        ? 'ShopDayChanged'
        : provider
          ? 'ProviderReadUnavailable'
          : error instanceof Error && error.name === 'ReleaseEvidenceExpiredError'
            ? 'ReleaseEvidenceExpired'
            : undefined;
  if (busy)
    return {
      status: 409,
      code: 'BUSY',
      message: 'Customization is busy. Try again in a moment.',
      retryAfter: provider ? '2' : '1',
      retryable: true,
      errorClass: busy,
    };
  return {
    status: 503,
    code: 'UNAVAILABLE',
    message: FAILED,
    errorClass:
      databaseCode === '57014' || (error instanceof Error && error.message === 'Query read timeout')
        ? 'DatabaseQueryTimeout'
        : databaseCode === '42501'
          ? 'DatabasePermissionDenied'
          : error instanceof TypeError
            ? 'TypeError'
            : provider === false
              ? 'ProviderReadUnavailable'
              : error instanceof Error && Object.hasOwn(RELEASE_FAILURES, error.message)
                ? RELEASE_FAILURES[error.message]
                : error instanceof EntitlementObservationUnavailableError
                  ? 'EntitlementObservationUnavailable'
                  : error instanceof Error && error.name === 'SignerUnavailableError'
                    ? 'SignerUnavailable'
                    : error instanceof Error && error.name === 'PublicConfigDriftError'
                      ? 'PublicConfigDrift'
                      : 'UnexpectedFailure',
  };
}

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
/** An over-capacity cart is buyer-actionable (422) when nothing else is wrong with the request. */
function invalidDesired(issues: Parameters<typeof buyerCartCapacityViolation>[0]): Error {
  const violation = buyerCartCapacityViolation(issues);
  return violation
    ? new BuyerRejectedError(
        'CAPACITY_EXCEEDED',
        'cart capacity',
        violation === 'CART_LINES' ? 'CART_LINES' : undefined,
      )
    : new HttpError(400, 'INVALID_REQUEST');
}
export function handleBuyerRequest(...args: Parameters<typeof handleRequest>): Promise<Response> {
  const [collection, id, action] = args[2].split('/');
  return (args[0].method === 'POST' &&
    (args[2] === 'quote-proposals' ||
      (collection === 'quote-proposals' && id && action === 'accept') ||
      // #962: renewal re-checks Market availability too, so its outcome is logged like acceptance's.
      (collection === 'quotes' && id && action === 'renew'))) ||
    (args[0].method === 'GET' && args[2] === 'config')
    ? proposalDiagnostics(() => handleRequest(...args))
    : handleRequest(...args);
}

async function handleRequest(
  request: Request,
  services: BuyerServices | undefined,
  route: string,
  /** Buyer-actionable 4xx log at info and BUSY at warn (concurrency pressure stays visible); 503s at error. */
  diagnostic: (value: BuyerFailureDiagnostic, level: 'info' | 'warn' | 'error') => void = (value, level) =>
    level === 'error' ? logger.error('buyer_request_failed', value) : logger[level]('buyer_request_rejected', value),
  timingDiagnostic: (value: BuyerTimingDiagnostic) => void = (value) =>
    logger.info('buyer_request_timing', { timing: value }),
): Promise<Response> {
  const requestId = randomUUID();
  let outcome: BuyerTimingDiagnostic['outcome'] = 'failure';
  let issuanceBody: unknown;
  let timing: BuyerTimingDiagnostic | undefined;
  const respond = (body: unknown, status = 200, headers?: Headers) =>
    Response.json(status < 400 ? parseBuyerResponse(route, body) : body, {
      status,
      headers: headers ?? { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  const emitTiming = () => {
    try {
      if (timing) timingDiagnostic(timing);
    } catch {
      /* Diagnostics cannot change settlement. */
    }
  };
  const finishTiming = (response: Response, deferDiagnostic = false) => {
    try {
      const completed = timing === undefined;
      timing ??= proposalTiming(
        requestId,
        route === 'quote-proposals'
          ? 'proposal'
          : route === 'config'
            ? 'config'
            : route.startsWith('quotes/')
              ? 'renewal'
              : 'acceptance',
        request.signal.aborted ? 'cancelled' : outcome,
      );
      if (timing) {
        // Diagnostic identity only; no command or buyer capability crosses here.
        const cache = cacheStatus();
        response.headers.set('X-Insignia-Request-Id', requestId);
        response.headers.set(
          'Server-Timing',
          `insignia;dur=${timing.totalMs};desc="${requestId}"${cache ? `, cache;desc="${cache}"` : ''}`,
        );
        if (completed) {
          // For a provisional response, wait for the middleware cutoff decision before logging the outcome.
          if (deferDiagnostic) setImmediate(emitTiming);
          else emitTiming();
        }
      }
    } catch {
      /* Diagnostics cannot change settlement. */
    }
  };
  const dispatch = async () => {
    if (!services) throw new HttpError(503, 'UNAVAILABLE');
    if (route === 'eligibility' && request.method === 'GET') return respond(await services.eligibility(request));
    if (route === 'config' && request.method === 'GET') {
      const config = await services.config(request);
      outcome = 'success';
      return respond(config);
    }
    const body = await buyerJsonBody(request);
    if (!body) throw new HttpError(400, 'INVALID_REQUEST');
    if (route === 'sessions' && request.method === 'POST') {
      if (Object.keys(body).length) throw new HttpError(400, 'INVALID_REQUEST');
      return respond(await services.session(request));
    }
    if (!BuyerCapabilitySchema.safeParse(body.capability).success) throw new HttpError(401, 'UNAUTHORIZED');
    const authority = await services.guest.verify(
      new Request(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability: body.capability }),
      }),
    );
    if (!authority || authority.kind !== 'guest' || !authority.ownerHash) throw new HttpError(401, 'UNAUTHORIZED');
    const scope = {
      shopId: authority.shopId,
      installationGeneration: authority.installationGeneration,
      ownerHash: authority.ownerHash,
    };
    if (!(await services.store.getSession(scope, services.clock()))) throw new HttpError(401, 'UNAUTHORIZED');
    const [collection, id, action] = route.split('/');
    if (id && !BuyerIdSchema.safeParse(id).success) throw new HttpError(400, 'INVALID_REQUEST');
    const issuance =
      request.method === 'POST' &&
      id &&
      ((collection === 'quote-proposals' && action === 'accept') || (collection === 'quotes' && action === 'renew'));
    if (!issuance) await services.store.admitRequest(scope, services.clock());
    if (request.method === 'POST' && route === 'quote-proposals') {
      const parsed = BuyerProposalRequestSchema.safeParse(body);
      if (!parsed.success) throw invalidDesired(parsed.error.issues);
      const proposal = await proposalStage('prepare', () => services.propose(scope, parsed.data));
      const response = await proposalStage('response-validation', () => respond(proposal));
      outcome = 'success';
      return response;
    }
    if (request.method === 'POST' && collection === 'quote-proposals' && id && action === 'accept') {
      const parsed = BuyerAcceptanceSchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
      const accepted = await proposalStage('prepare', () => services.accept(scope, id, parsed.data));
      issuanceBody = accepted;
      const response = await proposalStage('response-validation', () => respond(accepted));
      outcome = 'success';
      return response;
    }
    if (request.method === 'POST' && collection === 'quotes' && id && action === 'renew') {
      const parsed = BuyerRenewalSchema.safeParse(body);
      if (!parsed.success) throw invalidDesired(parsed.error.issues);
      const renewed = await proposalStage('prepare', () => services.renew(scope, id, parsed.data));
      issuanceBody = renewed;
      const response = await proposalStage('response-validation', () => respond(renewed));
      outcome = 'success';
      return response;
    }
    if (request.method === 'POST' && collection === 'designs' && id && action === 'restore') {
      if (!BuyerDesignRestoreRequestSchema.safeParse(body).success) throw new HttpError(400, 'INVALID_REQUEST');
      return respond(await services.restoreDesign(scope, id));
    }
    if (request.method === 'PUT' && collection === 'designs' && id && !action) {
      const parsed = BuyerDesignSchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
      return respond(await services.design(scope, id, parsed.data));
    }
    if (request.method === 'POST' && collection === 'cart-applications' && id && action === 'confirm') {
      const parsed = BuyerConfirmationSchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
      return respond(await services.confirm(scope, id, parsed.data));
    }
    if (request.method === 'POST' && route === 'cart-state') {
      const parsed = BuyerCartStateSchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
      return respond(await services.cartState(scope, parsed.data.lines));
    }
    throw new HttpError(404, 'NOT_FOUND');
  };
  const reject = (error: unknown, lateResponse?: Response) => {
    // The buyer has gone and the request ended with its own abort reason (a batched eligibility request that had
    // answered nothing): nothing failed and no one reads the response, so it is cancelled and not logged.
    const cancelled = request.signal.aborted && error !== undefined && error === request.signal.reason;
    outcome = cancelled ? 'cancelled' : 'failure';
    if (timing?.outcome === 'success') timing.outcome = outcome;
    const failure: ReturnType<typeof classifyFailure> = cancelled
      ? { status: 499, code: 'CANCELLED', message: FAILED }
      : classifyFailure(error);
    if (failure.errorClass) {
      // Whitelisted classes/stages only: no exception message/stack, body, URL,
      // capability or signed carriers enter diagnostics or the public response.
      try {
        const collection = route.split('/')[0] ?? 'request';
        const buyerStage = [
          'config',
          'sessions',
          'quote-proposals',
          'quotes',
          'designs',
          'cart-applications',
          'cart-state',
        ].includes(collection)
          ? (collection as BuyerFailureDiagnostic['buyerStage'])
          : 'request';
        const proposalStage =
          proposalFailureStage(error) ??
          (route === 'quote-proposals' && request.method === 'POST' ? 'request-setup' : undefined);
        const kind = providerKind(error);
        diagnostic(
          {
            correlationId: requestId,
            buyerStage,
            errorClass: failure.errorClass,
            ...(proposalStage === undefined ? {} : { proposalStage }),
            ...(kind === undefined ? {} : { providerKind: kind }),
            ...(error instanceof BuyerRejectedError && error.market
              ? {
                  refusalReason: error.market.reason,
                  ...(error.market.storefrontMarketId ? { storefrontMarketId: error.market.storefrontMarketId } : {}),
                  ...(error.market.primaryMarketId ? { primaryMarketId: error.market.primaryMarketId } : {}),
                }
              : {}),
          },
          failure.status >= 500 ? 'error' : failure.retryable ? 'warn' : 'info',
        );
      } catch {
        /* Diagnostics cannot change settlement. */
      }
    }
    const response = respond(
      {
        code: failure.code,
        ...(error instanceof BuyerAcceptanceDeclinedError ? { acceptanceOutcome: 'declined' as const } : {}),
        message: failure.message,
        ...(failure.details ? { details: failure.details } : {}),
        requestId,
        ...(failure.retryable ? { retryable: true } : {}),
      },
      failure.status,
      lateResponse?.headers,
    );
    if (failure.retryAfter) response.headers.set('Retry-After', failure.retryAfter);
    if (!lateResponse) finishTiming(response);
    return response;
  };
  try {
    const response = await dispatch();
    const assertIssuanceOpen = buyerResponseIssuanceGuard(issuanceBody);
    finishTiming(response, Boolean(assertIssuanceOpen));
    if (assertIssuanceOpen) {
      assertIssuanceOpen();
      registerBuyerHandoff(response, () => {
        try {
          assertIssuanceOpen();
          return response;
        } catch (error) {
          return reject(error, response);
        }
      });
    }
    return response;
  } catch (error) {
    return reject(error);
  }
}
