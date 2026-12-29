import type { CredentialUnavailableCause } from '@insignia/application';
import { type DurableCore, PurchaseStateError } from '@insignia/database';
import {
  describeErrorSite,
  type Observability,
  type RuntimeErrorClass,
  type RuntimeLogDetails,
  type WorkerFailureKind,
} from '@insignia/observability';

type Target = { shopId: string; installationGeneration: string };
/** A refresh claim holds at most 300 s: contention met this long later is stuck. */
const CONTENTION_PERSISTS_MS = 300_000;
/**
 * Tokens refresh hourly and retries come at most 15 minutes apart, so contention after this long
 * is new.
 */
const CONTENTION_FORGOTTEN_MS = 1_800_000;
type CredentialSource = {
  acquire(
    scope: Target,
  ): Promise<
    | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
    | { kind: 'inactive' | 'missing' | 'reauth_required' }
    | { kind: 'temporarily_unavailable'; cause?: CredentialUnavailableCause }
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
  constructor(kind: CredentialFailure, options?: { cause?: unknown }) {
    super(`Offline credential unavailable: ${kind}`, options);
    this.kind = kind;
    this.name = 'WorkerCredentialError';
  }
}

export class WorkerTargetFailure extends Error {
  readonly target: Target;
  readonly final: boolean;
  constructor(target: Target, cause: unknown, message = 'Background job failed for one installation', final = false) {
    super(message, { cause });
    this.target = { shopId: target.shopId, installationGeneration: target.installationGeneration };
    this.final = final;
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
  );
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
    if (refused) throw new WorkerCredentialError(refused.kind, { cause: error });
    if (used) await reportRejectedCredential(source, used.scope, used.credentialVersion, error);
    throw error;
  }
}

function failureCodes(
  error: unknown,
): Pick<RuntimeLogDetails, 'failureKind' | 'providerCode' | 'httpStatus' | 'errorSite' | 'errorFunction'> {
  if (error instanceof WorkerCredentialError) return { failureKind: `credential.${error.kind}` };
  if (error instanceof Error && error.name === 'ShopifyOrderReadError' && 'kind' in error)
    return {
      failureKind: `order_read.${String(error.kind)}` as WorkerFailureKind,
      ...('status' in error && typeof error.status === 'number' ? { httpStatus: error.status } : {}),
    };
  if (error instanceof Error && error.name === 'PublicationAdminError' && 'kind' in error)
    return { failureKind: `product_fields.${String(error.kind)}` as WorkerFailureKind };
  if (error instanceof PurchaseStateError)
    return { failureKind: `purchase_state.${error.code.toLowerCase()}` as WorkerFailureKind };
  if (error instanceof Error && error.name === 'UninstallSubscriptionError') {
    const providerCode = (error as { providerCode?: RuntimeLogDetails['providerCode'] }).providerCode;
    return { failureKind: 'uninstall_subscription.unavailable', ...(providerCode ? { providerCode } : {}) };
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
  const contention = new Map<string, { since: number; last: number }>();
  const retryExpected = (failure: unknown): boolean => {
    if (!(failure instanceof WorkerTargetFailure) || !(failure.cause instanceof WorkerCredentialError)) return false;
    if (failure.cause.kind !== 'busy' && failure.cause.kind !== 'stale') return false;
    const installation = JSON.stringify([failure.target.shopId, failure.target.installationGeneration]);
    const at = now();
    const seen = contention.get(installation);
    const since = seen && at - seen.last < CONTENTION_FORGOTTEN_MS ? seen.since : at;
    contention.set(installation, { since, last: at });
    return !failure.final && at - since < CONTENTION_PERSISTS_MS;
  };
  return async (errorClass: RuntimeErrorClass, failure?: unknown): Promise<void> => {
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
      const contended = retryExpected(failure);
      const receiptRetries = failure instanceof PurchaseReceiptFailure && !failure.final;
      input.logger[contended || receiptRetries ? 'warn' : 'error']('queue_job_rejected', details);
    } catch {}
  };
}
