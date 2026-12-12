import type { CredentialUnavailableCause } from '@insignia/application';
import { type DurableCore, PurchaseStateError } from '@insignia/database';
import {
  describeUnexpectedError,
  type Observability,
  type RuntimeErrorClass,
  type RuntimeLogDetails,
  type WorkerFailureKind,
} from '@insignia/observability';

type Target = { shopId: string; installationGeneration: string };
/** A refresh claim holds 30 s (at most 300 s): contention still met this long later is stuck, not in progress. */
const CONTENTION_PERSISTS_MS = 300_000;
/** Contention this long after the last is new: tokens refresh hourly, and retries come at most 15 minutes apart. */
const CONTENTION_FORGOTTEN_MS = 1_800_000;
type CredentialSource = {
  acquire(
    scope: Target,
  ): Promise<
    | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date }
    | { kind: 'inactive' | 'missing' | 'reauth_required' }
    | { kind: 'temporarily_unavailable'; cause?: CredentialUnavailableCause }
  >;
};
type CredentialFailure =
  Extract<WorkerFailureKind, `credential.${string}`> extends `credential.${infer Kind}` ? Kind : never;

/** The shop's offline credential could not be used; `kind` is a fixed code. */
export class WorkerCredentialError extends Error {
  readonly kind: CredentialFailure;
  constructor(kind: CredentialFailure, options?: { cause?: unknown }) {
    super(`Offline credential unavailable: ${kind}`, options);
    this.kind = kind;
    this.name = 'WorkerCredentialError';
  }
}

/** A background job failed for one installation; the cause keeps its own fixed codes. */
export class WorkerTargetFailure extends Error {
  readonly target: Target;
  /** Nothing retries this job again. */
  readonly final: boolean;
  constructor(target: Target, cause: unknown, message = 'Background job failed for one installation', final = false) {
    super(message, { cause });
    this.target = { shopId: target.shopId, installationGeneration: target.installationGeneration };
    this.final = final;
    this.name = 'WorkerTargetFailure';
  }
}

/**
 * A purchase receipt's failed attempt (#794). Unless `final`, the receipt has attempts left and the
 * purchase recovery pass makes them, so the last queue attempt hands the receipt over instead of failing
 * its job. A job that fails for another reason does not exhaust the receipt either (#903).
 */
export class PurchaseReceiptFailure extends WorkerTargetFailure {}

export function credentialFailure(
  acquired: Exclude<Awaited<ReturnType<CredentialSource['acquire']>>, { kind: 'usable' }>,
): WorkerCredentialError {
  return new WorkerCredentialError(
    acquired.kind === 'temporarily_unavailable' ? (acquired.cause ?? 'temporarily_unavailable') : acquired.kind,
  );
}

/**
 * Runs a Shopify read with a credential source that remembers why it refused. Readers reduce a
 * refused credential to their own `credential_unavailable`; the refusal's cause replaces it here.
 */
export async function withCredentialCause<T>(
  source: CredentialSource,
  run: (credentials: CredentialSource) => Promise<T>,
): Promise<T> {
  let refused: WorkerCredentialError | undefined;
  try {
    return await run({
      async acquire(scope) {
        const acquired = await source.acquire(scope);
        refused = acquired.kind === 'usable' ? undefined : credentialFailure(acquired);
        return acquired;
      },
    });
  } catch (error) {
    if (refused) throw new WorkerCredentialError(refused.kind, { cause: error });
    throw error;
  }
}

function failureCodes(error: unknown): Pick<RuntimeLogDetails, 'failureKind' | 'providerCode' | 'errorSite'> {
  if (error instanceof WorkerCredentialError) return { failureKind: `credential.${error.kind}` };
  if (error instanceof Error && error.name === 'ShopifyOrderReadError' && 'kind' in error)
    return { failureKind: `order_read.${String(error.kind)}` as WorkerFailureKind };
  if (error instanceof PurchaseStateError)
    return { failureKind: `purchase_state.${error.code.toLowerCase()}` as WorkerFailureKind };
  if (error instanceof Error && error.name === 'UninstallSubscriptionError') {
    const providerCode = (error as { providerCode?: RuntimeLogDetails['providerCode'] }).providerCode;
    return { failureKind: 'uninstall_subscription.unavailable', ...(providerCode ? { providerCode } : {}) };
  }
  const { errorSite } = describeUnexpectedError(error);
  return { failureKind: 'unexpected.error', ...(errorSite ? { errorSite } : {}) };
}

/**
 * The fixed codes of a failed job: for one installation also its internal shop id (never its domain).
 * Never the error's message.
 */
export function describeWorkerFailure(
  error: unknown,
): Pick<RuntimeLogDetails, 'shopId' | 'installationGeneration' | 'failureKind' | 'providerCode' | 'errorSite'> {
  if (!(error instanceof WorkerTargetFailure)) return failureCodes(error);
  const { shopId, installationGeneration } = error.target;
  return { shopId, installationGeneration, ...failureCodes(error.cause) };
}

/**
 * One `queue_job_rejected` line per failed job. A failure for one installation names the internal
 * shop id (never its domain), the failure's fixed codes and the stored credential's version and state.
 * The line is an error, except a warning while a later attempt is expected to resolve it: a purchase
 * receipt has attempts left (#903; its last attempt is an error), or the job met another holder of the
 * shop's credential refresh (`busy`, `stale`), it will run again, and the installation's contention has
 * not persisted. Reporting never throws.
 */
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
