/** A validated pair still has to be encrypted and generation-checked by the durable port. */
export type ExpiringOfflineTokenPair = {
  schemaVersion: 'm3-offline-credential-v1';
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  scopes: string | null;
};

export type CredentialClaim = {
  kind: 'claimed';
  shopDomain: string;
  claimId: string;
  credentialVersion: string;
  refreshToken: string;
  refreshExpiresAt: Date;
};

export type CredentialAcquire =
  /** `credentialVersion` names the stored pair the token belongs to, for `markAccessRejected`. */
  | { kind: 'usable'; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
  | CredentialClaim
  /** `expired`: this call found the stored refresh token expired and marked the credential. */
  | { kind: 'reauth_required'; expired?: boolean }
  | { kind: 'busy' | 'inactive' | 'missing' };

export interface OfflineCredentialLifecyclePort {
  /** Must reject stale/deactivated generations and persist both encrypted values atomically. */
  install(input: { shopId: string; installationGeneration: string; pair: ExpiringOfflineTokenPair }): Promise<void>;
  /** DB time decides safe validity and the bounded claim lease; no transaction spans transport I/O. */
  acquire(input: {
    shopId: string;
    installationGeneration: string;
    minimumRemainingMs: number;
    claimLeaseMs: number;
  }): Promise<CredentialAcquire>;
  /** Must CAS generation, version and claim; atomically store both new encrypted values. */
  replaceClaim(input: {
    shopId: string;
    installationGeneration: string;
    claimId: string;
    credentialVersion: string;
    pair: ExpiringOfflineTokenPair;
  }): Promise<'replaced' | 'stale' | 'inactive'>;
  /**
   * Ends the claim without a new pair. With `retryAfterMs` the claim is kept that long instead, as backoff, so
   * acquires are `busy` meanwhile and nothing calls Shopify again before it ends.
   */
  releaseClaim(input: {
    shopId: string;
    installationGeneration: string;
    claimId: string;
    credentialVersion: string;
    retryAfterMs?: number;
  }): Promise<void>;
  markReauthRequired(input: {
    shopId: string;
    installationGeneration: string;
    claimId: string;
    credentialVersion: string;
  }): Promise<'marked' | 'stale' | 'inactive'>;
  /**
   * Shopify refused this claim's refresh token with a terminal answer, documented or not (#790). Like
   * `markReauthRequired`, unless several shops reached such a refusal within a short window: then the refusal
   * is app-wide, not this credential's, and the claim is `held` (kept, refreshing again later, and exchangeable
   * by the next admin session) instead. Concurrent refusals must not each count zero others.
   */
  markRefusedReauthRequired(input: {
    shopId: string;
    installationGeneration: string;
    claimId: string;
    credentialVersion: string;
  }): Promise<'marked' | 'held' | 'stale' | 'inactive'>;
  /**
   * Shopify refused this version's unexpired access token (an Admin 401). Marks that access token expired so
   * the next acquire claims a refresh. Only an active pair of exactly this version whose access token has not
   * yet expired is marked, so each credential version is forced to refresh at most once.
   *
   * #912: a version that a forced refresh stored under an hour ago is not forced again: Shopify accepts the
   * refresh token but not the access tokens it issues. Like a refused refresh, the credential then becomes
   * `reauth_required`, or is `held` when the fleet guard finds the refusal app-wide.
   */
  markAccessRejected(input: {
    shopId: string;
    installationGeneration: string;
    credentialVersion: string;
  }): Promise<'marked' | 'reauth_required' | 'held' | 'stale' | 'inactive'>;
}

export interface OfflineRefreshTransport {
  refresh(input: { shopDomain: string; refreshToken: string }): Promise<ExpiringOfflineTokenPair>;
}

/** Why a credential became `reauth-required`: a fixed code, never a provider message. */
export type ReauthTransition = {
  /** `forced_refresh_rejected`: an Admin 401 on a version a forced refresh stored under an hour ago (#912). */
  failure:
    | 'refresh_terminal_invalid_refresh'
    | 'refresh_terminal_refused'
    | 'refresh_token_expired'
    | 'forced_refresh_rejected';
  /** Shopify's HTTP status for a refused refresh. */
  providerStatus?: number;
};

/**
 * Shopify accepted a refresh, so it retired the claimed refresh token, but its new pair was not stored (#936):
 * `claim_stale`, the claim was no longer this refresh's (another holder or an exchange took it over, or the
 * credential moved on); `store_failed`, storing it failed twice. The credential may then look like #790 (its
 * stored refresh token refused). Reported once, never with a token.
 */
export type CredentialUnpersistedEvent = {
  shopId: string;
  installationGeneration: string;
  stage: 'claim_stale' | 'store_failed';
};

export type RefreshWorkflowResult =
  | { kind: 'usable' | 'refreshed'; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
  /** `transition` is present only when this call moved the credential to `reauth-required`. */
  | { kind: 'reauth_required'; transition?: ReauthTransition }
  | { kind: 'busy' | 'inactive' | 'missing' | 'stale' }
  | { kind: 'retryable' | 'blocked'; failure: string }
  /**
   * The fleet guard held a terminal refusal instead of clearing the credential (#790): several shops were
   * refused at once, so the cause is app-wide. The credential refreshes again after the hold, and the next
   * admin session exchanges it as if it were `reauth-required`.
   */
  | { kind: 'blocked'; failure: 'refused_fleet'; providerStatus?: number };

export class InvalidOfflineCredentialError extends Error {
  constructor() {
    super('Invalid expiring offline credential pair');
    this.name = 'InvalidOfflineCredentialError';
  }
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function credential(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && !hasControlCharacters(value);
}

export function validateExpiringOfflineTokenPair(pair: ExpiringOfflineTokenPair, now: Date): void {
  if (!pair) throw new InvalidOfflineCredentialError();
  if (
    pair.schemaVersion !== 'm3-offline-credential-v1' ||
    !credential(pair.accessToken) ||
    !credential(pair.refreshToken) ||
    !(pair.accessExpiresAt instanceof Date) ||
    !(pair.refreshExpiresAt instanceof Date) ||
    !Number.isFinite(now.getTime()) ||
    !Number.isFinite(pair.accessExpiresAt.getTime()) ||
    !Number.isFinite(pair.refreshExpiresAt.getTime()) ||
    pair.accessExpiresAt <= now ||
    pair.refreshExpiresAt <= now ||
    (pair.scopes !== null &&
      (typeof pair.scopes !== 'string' || pair.scopes.length > 4096 || hasControlCharacters(pair.scopes)))
  ) {
    throw new InvalidOfflineCredentialError();
  }
}

function validGeneration(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value);
}

export async function installExpiringOfflineCredentials(
  credentials: OfflineCredentialLifecyclePort,
  input: { shopId: string; installationGeneration: string; pair: ExpiringOfflineTokenPair },
  now = new Date(),
): Promise<void> {
  if (!input.shopId || !validGeneration(input.installationGeneration)) throw new InvalidOfflineCredentialError();
  validateExpiringOfflineTokenPair(input.pair, now);
  await credentials.install(input);
}

function refreshFailureKind(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('kind' in error)) return null;
  const kind = error.kind;
  return typeof kind === 'string' ? kind : null;
}

function refreshFailureStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('status' in error)) return undefined;
  const status = error.status;
  return Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599
    ? (status as number)
    : undefined;
}

/**
 * After an answer that names no cause in this credential (`unexpected_status`, `malformed_response`), the claim
 * is kept this long rather than released, so an app-wide fault does not send every acquire, buyer requests
 * included, back to Shopify's token endpoint. An ordinary lease (at most 300 s), never a hold.
 */
export const REFRESH_BLOCKED_BACKOFF_MS = 60_000;

/** Shopify refused the refresh token itself, so no retry with it can succeed (#790). */
function terminalRefreshFailure(failure: string | null): ReauthTransition['failure'] | undefined {
  if (failure === 'terminal_invalid_refresh') return 'refresh_terminal_invalid_refresh';
  if (failure === 'terminal_refused') return 'refresh_terminal_refused';
  return undefined;
}

export async function refreshExpiringOfflineCredentials(
  credentials: OfflineCredentialLifecyclePort,
  transport: OfflineRefreshTransport,
  input: {
    shopId: string;
    installationGeneration: string;
    minimumRemainingMs: number;
    claimLeaseMs: number;
  },
  now: () => Date = () => new Date(),
  hooks: { onUnpersisted?: (event: CredentialUnpersistedEvent) => void } = {},
): Promise<RefreshWorkflowResult> {
  if (
    !input.shopId ||
    !validGeneration(input.installationGeneration) ||
    !Number.isInteger(input.minimumRemainingMs) ||
    input.minimumRemainingMs < 0 ||
    !Number.isInteger(input.claimLeaseMs) ||
    input.claimLeaseMs < 1000 ||
    input.claimLeaseMs > 30 * 60 * 1000
  ) {
    throw new TypeError('Invalid refresh target or lease');
  }
  const acquired = await credentials.acquire(input);
  if (acquired.kind === 'usable') return acquired;
  if (acquired.kind === 'reauth_required')
    return acquired.expired ? { kind: 'reauth_required', transition: { failure: 'refresh_token_expired' } } : acquired;
  if (acquired.kind !== 'claimed') return acquired;
  const claim = {
    shopId: input.shopId,
    installationGeneration: input.installationGeneration,
    claimId: acquired.claimId,
    credentialVersion: acquired.credentialVersion,
  };
  if (
    !credential(acquired.refreshToken) ||
    !Number.isFinite(acquired.refreshExpiresAt.getTime()) ||
    acquired.refreshExpiresAt <= now()
  ) {
    const marked = await credentials.markReauthRequired(claim);
    return marked === 'marked'
      ? { kind: 'reauth_required', transition: { failure: 'refresh_token_expired' } }
      : { kind: 'stale' };
  }

  let pair: ExpiringOfflineTokenPair;
  try {
    pair = await transport.refresh({ shopDomain: acquired.shopDomain, refreshToken: acquired.refreshToken });
    validateExpiringOfflineTokenPair(pair, now());
  } catch (error) {
    const failure = refreshFailureKind(error);
    const terminal = terminalRefreshFailure(failure);
    if (terminal) {
      const providerStatus = refreshFailureStatus(error);
      // Every refusal is fleet-guarded, the documented one too: Shopify answers `401 invalid_request` for an
      // unknown token as well, so a deploy with the wrong app credentials would get it for every shop.
      const marked = await credentials.markRefusedReauthRequired(claim);
      if (marked === 'held')
        return {
          kind: 'blocked',
          failure: 'refused_fleet',
          ...(providerStatus === undefined ? {} : { providerStatus }),
        };
      return marked === 'marked'
        ? {
            kind: 'reauth_required',
            transition: { failure: terminal, ...(providerStatus === undefined ? {} : { providerStatus }) },
          }
        : { kind: 'stale' };
    }
    if (failure === 'network_or_timeout' || failure === 'rate_limited' || failure === 'server_failure') {
      await credentials.releaseClaim(claim);
      return { kind: 'retryable', failure };
    }
    // `invalid_request` is the transport refusing to send the call at all (in the Shopify adapter: a stored shop
    // domain outside `*.myshopify.com`, which the shops table does not enforce, a refresh token it rejects, or an
    // invalid clock). A local fault that no immediate retry fixes, so it backs off like an unexplained answer.
    const blocked =
      error instanceof InvalidOfflineCredentialError
        ? 'malformed_response'
        : failure === 'malformed_response' || failure === 'unexpected_status' || failure === 'invalid_request'
          ? failure
          : null;
    if (blocked === null) {
      await credentials.releaseClaim(claim);
      throw error;
    }
    await credentials.releaseClaim({ ...claim, retryAfterMs: REFRESH_BLOCKED_BACKOFF_MS });
    return { kind: 'blocked', failure: blocked };
  }
  // Shopify has retired the claimed refresh token, so the new pair is the credential's only future: retry a failed
  // store once (a transient database error). The claim and version fence it, not the lease, so a slow store still
  // lands unless another holder took the claim over. A first attempt that committed before failing makes the retry
  // `stale`, reported like a lost claim.
  const unpersisted = (stage: CredentialUnpersistedEvent['stage']) => {
    try {
      hooks.onUnpersisted?.({ shopId: input.shopId, installationGeneration: input.installationGeneration, stage });
    } catch {
      // Reporting cannot change the refresh outcome.
    }
  };
  let replacement: Awaited<ReturnType<OfflineCredentialLifecyclePort['replaceClaim']>>;
  try {
    replacement = await credentials.replaceClaim({ ...claim, pair });
  } catch {
    try {
      replacement = await credentials.replaceClaim({ ...claim, pair });
    } catch (error) {
      unpersisted('store_failed');
      throw error;
    }
  }
  if (replacement === 'stale') unpersisted('claim_stale');
  if (replacement !== 'replaced') return { kind: 'stale' };
  return {
    kind: 'refreshed',
    accessToken: pair.accessToken,
    accessExpiresAt: pair.accessExpiresAt,
    // replaceClaim stores the replacement as the claimed version plus one.
    ...(/^[1-9][0-9]{0,18}$/.test(acquired.credentialVersion)
      ? { credentialVersion: (BigInt(acquired.credentialVersion) + 1n).toString() }
      : {}),
  };
}
