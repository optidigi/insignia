import type { CredentialUnavailableCause } from '@insignia/application';
import { STORE_STOPS, type StoreStop, type StoreStopStatus } from '@insignia/contracts';
import { type DurableCore, PurchaseStateError } from '@insignia/database';
import {
  describeErrorSite,
  type Observability,
  type RuntimeErrorClass,
  type RuntimeLogDetails,
  type WorkerFailureKind,
} from '@insignia/observability';
import {
  CatalogReadError,
  PublicationAdminError,
  ShopifyAdminUnavailableError,
  ShopifyOrderReadError,
  UninstallSubscriptionError,
} from '@insignia/shopify';

type Target = { shopId: string; installationGeneration: string };
/** A refresh claim holds at most 300 s: contention met this long later is stuck. */
const CONTENTION_PERSISTS_MS = 300_000;
/**
 * Tokens refresh hourly and retries come at most 15 minutes apart, so contention after this long
 * is new.
 */
const CONTENTION_FORGOTTEN_MS = 1_800_000;
/** The monitor's limit for a store that can't be reached. */
export const OUTAGE_PERSISTS_MS = 600_000;
/**
 * Longer than it takes the task to come back to a failed store, so that a lasting outage is still
 * an error. Enrollment visits one store every 30 seconds.
 */
const OUTAGE_FORGOTTEN_MS: { readonly [errorClass in RuntimeErrorClass]?: number } = {
  LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE: 1_800_000,
  PRODUCT_PRESENCE_UNAVAILABLE: 3 * 3_600_000,
  UNINSTALL_ENROLLMENT_UNAVAILABLE: 24 * 3_600_000,
};
type CredentialSource = {
  acquire(
    scope: Target,
  ): Promise<
    | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
    | { kind: 'inactive' | 'missing' | 'reauth_required' }
    | { kind: 'temporarily_unavailable'; cause?: CredentialUnavailableCause; providerStatus?: number }
  >;
  rejected?(input: Target & { credentialVersion: string }): Promise<unknown>;
};

/** A refused token (HTTP 401), not a missing permission. */
function adminTokenRejected(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'ShopifyOrderReadError') return (error as { status?: unknown }).status === 401;
  if (error.name === 'UninstallSubscriptionError')
    return (error as { providerCode?: unknown }).providerCode === 'HTTP_401';
  return false;
}

/** The failed job is not retried now; never throws, so the job keeps its own failure. */
export async function reportRejectedCredential(
  source: Pick<CredentialSource, 'rejected'>,
  scope: Target,
  credentialVersion: string | undefined,
  error: unknown,
): Promise<void> {
  if (credentialVersion === undefined || !source.rejected || !adminTokenRejected(error)) return;
  try {
    await source.rejected({
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      credentialVersion,
    });
  } catch {
    // Best effort: the next acquire still refreshes a stale token.
  }
}
type CredentialFailure =
  Extract<WorkerFailureKind, `credential.${string}`> extends `credential.${infer Kind}` ? Kind : never;

export class WorkerCredentialError extends Error {
  readonly kind: CredentialFailure;
  /** Shopify's answer to the refused refresh. */
  readonly status: number | undefined;
  constructor(kind: CredentialFailure, { status, ...options }: { cause?: unknown; status?: number | undefined } = {}) {
    super(`Offline credential unavailable: ${kind}`, options);
    this.kind = kind;
    this.status = status;
    this.name = 'WorkerCredentialError';
  }
}

export class WorkerTargetFailure extends Error {
  readonly target: Target;
  readonly final: boolean;
  /** Until this moment a temporary failure is only a warning. */
  readonly temporaryUntil: number | undefined;
  constructor(
    target: Target,
    cause: unknown,
    message = 'Background job failed for one installation',
    { final = false, temporaryUntil }: { final?: boolean; temporaryUntil?: number } = {},
  ) {
    super(message, { cause });
    this.target = { shopId: target.shopId, installationGeneration: target.installationGeneration };
    this.final = final;
    this.temporaryUntil = temporaryUntil;
    this.name = 'WorkerTargetFailure';
  }
}

/**
 * Unless `final`, purchase recovery makes the remaining attempts, so the last queue attempt hands
 * the receipt over instead of failing.
 */
export class PurchaseReceiptFailure extends WorkerTargetFailure {}

export function credentialFailure(
  acquired: Exclude<Awaited<ReturnType<CredentialSource['acquire']>>, { kind: 'usable' }>,
): WorkerCredentialError {
  return new WorkerCredentialError(
    acquired.kind === 'temporarily_unavailable' ? (acquired.cause ?? 'temporarily_unavailable') : acquired.kind,
    { status: acquired.kind === 'temporarily_unavailable' ? acquired.providerStatus : undefined },
  );
}

/** PostHog gave no answer. The job stays and is tried again; after 14 days the monitor mails about it, for stores and website visitors. */
export class AnalyticsUnavailableError extends Error {
  override readonly name = 'AnalyticsUnavailableError';
}

/** Shopify says that the store itself is out of use, and it goes on once the store is back. */
export function storeStop(error: unknown): StoreStop | undefined {
  if (
    !(error instanceof ShopifyOrderReadError) &&
    !(error instanceof CatalogReadError) &&
    !(error instanceof PublicationAdminError) &&
    !(error instanceof UninstallSubscriptionError) &&
    !(error instanceof WorkerCredentialError)
  )
    return undefined;
  // A refused refresh with 403 is about the app or our own address, never about one store.
  if (error instanceof WorkerCredentialError && error.status === 403) return undefined;
  return STORE_STOPS[error.status as StoreStopStatus];
}

/**
 * Throttled, a timeout, a network failure or a 5xx. Also a refused token (401): at an uninstall Shopify revokes it
 * just before we hear of it. A missing permission never is.
 */
function isTemporary(error: unknown): boolean {
  if (error instanceof ShopifyAdminUnavailableError) return true;
  if (error instanceof WorkerCredentialError)
    return ['refresh_network_or_timeout', 'refresh_rate_limited', 'refresh_server_failure'].includes(error.kind);
  if (error instanceof ShopifyOrderReadError)
    return (
      error.status === 401 ||
      error.kind === 'throttled' ||
      (error.kind === 'provider_order_error' && error.status === 500) ||
      (error.kind === 'provider_unavailable' && (error.status === undefined || error.status >= 500))
    );
  if (error instanceof PublicationAdminError)
    return ['unauthorized', 'throttled', 'not_dispatched', 'network_or_timeout', 'provider_unavailable'].includes(
      error.kind,
    );
  if (error instanceof UninstallSubscriptionError)
    return ['HTTP_401', 'THROTTLED', 'INTERNAL_SERVER_ERROR', 'HTTP_429', 'HTTP_5XX', 'TIMEOUT', 'NETWORK'].includes(
      error.providerCode ?? '',
    );
  if (error instanceof CatalogReadError) return error.status === 401;
  return false;
}

/** Readers reduce a refusal to `credential_unavailable`; this restores its cause. */
export async function withCredentialCause<T>(
  source: CredentialSource,
  run: (credentials: CredentialSource) => Promise<T>,
): Promise<T> {
  let refused: WorkerCredentialError | undefined;
  let used: { scope: Target; credentialVersion: string | undefined } | undefined;
  try {
    return await run({
      async acquire(scope) {
        const acquired = await source.acquire(scope);
        refused = acquired.kind === 'usable' ? undefined : credentialFailure(acquired);
        used = acquired.kind === 'usable' ? { scope, credentialVersion: acquired.credentialVersion } : undefined;
        return acquired;
      },
    });
  } catch (error) {
    if (refused) throw new WorkerCredentialError(refused.kind, { cause: error, status: refused.status });
    if (used) await reportRejectedCredential(source, used.scope, used.credentialVersion, error);
    throw error;
  }
}

function failureCodes(
  error: unknown,
): Pick<RuntimeLogDetails, 'failureKind' | 'providerCode' | 'httpStatus' | 'errorSite' | 'errorFunction'> {
  if (error instanceof WorkerCredentialError)
    return {
      failureKind: `credential.${error.kind}`,
      ...(storeStop(error) && error.status ? { httpStatus: error.status } : {}),
    };
  if (error instanceof Error && error.name === 'ShopifyOrderReadError' && 'kind' in error)
    return {
      failureKind: `order_read.${String(error.kind)}` as WorkerFailureKind,
      ...('status' in error && typeof error.status === 'number' ? { httpStatus: error.status } : {}),
    };
  if (error instanceof Error && error.name === 'PublicationAdminError' && 'kind' in error)
    return {
      failureKind: `product_fields.${String(error.kind)}` as WorkerFailureKind,
      ...('status' in error && typeof error.status === 'number' ? { httpStatus: error.status } : {}),
    };
  if (error instanceof PurchaseStateError)
    return { failureKind: `purchase_state.${error.code.toLowerCase()}` as WorkerFailureKind };
  if (error instanceof Error && error.name === 'UninstallSubscriptionError') {
    const { providerCode, status } = error as { providerCode?: RuntimeLogDetails['providerCode']; status?: number };
    return {
      failureKind: 'uninstall_subscription.unavailable',
      ...(providerCode ? { providerCode } : {}),
      ...(status ? { httpStatus: status } : {}),
    };
  }
  if (error instanceof Error && error.name === 'ShopifyAdminUnavailableError')
    return {
      failureKind: `shopify_admin.${(error as { reason?: string }).reason ?? 'unavailable'}` as WorkerFailureKind,
    };
  if (error instanceof Error && error.name === 'CatalogReadError') {
    const { kind, status } = error as { kind?: string; status?: number };
    return { failureKind: `catalog.${kind}` as WorkerFailureKind, ...(status ? { httpStatus: status } : {}) };
  }
  return { failureKind: 'unexpected.error', ...describeErrorSite(error) };
}

/** Never the error's message or the shop domain. */
export function describeWorkerFailure(
  error: unknown,
): Pick<
  RuntimeLogDetails,
  'shopId' | 'installationGeneration' | 'failureKind' | 'providerCode' | 'httpStatus' | 'errorSite' | 'errorFunction'
> {
  if (!(error instanceof WorkerTargetFailure)) return failureCodes(error);
  const { shopId, installationGeneration } = error.target;
  return { shopId, installationGeneration, ...failureCodes(error.cause) };
}

export function createWorkerFailureReporter(input: {
  core: { credentials: Pick<DurableCore['credentials'], 'metadata'> };
  logger: Pick<Observability['logger'], 'error' | 'warn'>;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const failing = new Map<string, { since: number; last: number }>();
  const keyOf = (what: string, { shopId, installationGeneration }: Target) =>
    JSON.stringify([what, shopId, installationGeneration]);
  const isNew = (what: string, { target }: WorkerTargetFailure, persistsMs: number, forgottenMs: number): boolean => {
    const key = keyOf(what, target);
    const at = now();
    const seen = failing.get(key);
    const since = seen && at - seen.last < forgottenMs ? seen.since : at;
    failing.set(key, { since, last: at });
    return at - since < persistsMs;
  };
  const retryExpected = (errorClass: RuntimeErrorClass, failure: unknown): boolean => {
    if (!(failure instanceof WorkerTargetFailure)) return failure instanceof AnalyticsUnavailableError;
    const { cause, final, temporaryUntil } = failure;
    // A blocked store can also mean a refused token or a missing scope.
    const stop = storeStop(cause);
    if (stop && stop !== 'STORE_BLOCKED') return true;
    // Tasks share a store's credential, so they share this memory too.
    if (cause instanceof WorkerCredentialError && (cause.kind === 'busy' || cause.kind === 'stale'))
      return isNew('credential', failure, CONTENTION_PERSISTS_MS, CONTENTION_FORGOTTEN_MS) && !final;
    if (final || !isTemporary(cause)) return false;
    if (temporaryUntil !== undefined) return now() < temporaryUntil;
    const forgottenMs = OUTAGE_FORGOTTEN_MS[errorClass];
    return forgottenMs !== undefined && isNew(errorClass, failure, OUTAGE_PERSISTS_MS, forgottenMs);
  };
  const report = async (errorClass: RuntimeErrorClass, failure?: unknown): Promise<void> => {
    let details: RuntimeLogDetails = { errorClass };
    try {
      if (failure instanceof WorkerTargetFailure) {
        const { shopId, installationGeneration } = failure.target;
        details = { ...details, ...describeWorkerFailure(failure) };
        const credential = await input.core.credentials.metadata({ shopId, installationGeneration }).catch(() => null);
        if (credential === undefined) details.credentialState = 'absent';
        else if (credential)
          details = {
            ...details,
            credentialVersion: credential.credential_version,
            credentialState: credential.state,
            credentialAccessExpired: credential.access_expires_at.getTime() <= now(),
          };
      }
    } catch {}
    try {
      const expected = retryExpected(errorClass, failure);
      const receiptRetries = failure instanceof PurchaseReceiptFailure && !failure.final;
      input.logger[expected || receiptRetries ? 'warn' : 'error']('queue_job_rejected', details);
    } catch {}
  };
  return Object.assign(report, {
    /** The next failure of this task at this store is a new one. */
    succeeded(errorClass: RuntimeErrorClass, target: Target) {
      failing.delete(keyOf(errorClass, target));
      failing.delete(keyOf('credential', target));
    },
  });
}
