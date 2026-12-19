import {
  type CredentialUnpersistedEvent,
  type OfflineCredentialLifecyclePort,
  type OfflineRefreshTransport,
  type ReauthTransition,
  type RefreshWorkflowResult,
  refreshExpiringOfflineCredentials,
} from './offline-credentials.js';
import type { ProviderTenantScopePort } from './provider-scope.js';
import { CREDENTIAL_MARGIN_MS } from './usable-credential.js';

const REFRESH_FAILURES = [
  'network_or_timeout',
  'rate_limited',
  'server_failure',
  'malformed_response',
  'unexpected_status',
  'invalid_request',
  'refused_fleet',
] as const;
/** Why a credential is temporarily unusable: a bounded code, never a provider message. */
export type CredentialUnavailableCause =
  'busy' | 'stale' | `refresh_${(typeof REFRESH_FAILURES)[number]}` | 'refresh_blocked';

/** A credential became `reauth-required`; reported once, by the call that moved it. Never carries a token. */
export type CredentialReauthEvent = { shopId: string; installationGeneration: string } & ReauthTransition;

/**
 * The fleet guard held a terminal refresh refusal instead of clearing the credential (#790): several shops
 * were refused at once. Reported by each call that held. Never carries a token or Shopify's body.
 * `forced_refresh_rejected_fleet`: the refusal was an Admin 401 on a version a forced refresh stored under an
 * hour ago (#912).
 */
export type CredentialRefusalHeldEvent = {
  shopId: string;
  installationGeneration: string;
  failure: 'refresh_refused_fleet' | 'forced_refresh_rejected_fleet';
  providerStatus?: number;
};

/** Outcome of reporting an Admin 401 for an unexpired access token. */
export type CredentialRejectionOutcome =
  /** The forced refresh stored a new version; the caller retries on its next normal attempt. */
  | 'refreshed'
  | 'reauth_required'
  /** Nothing was forced: another worker already did for this version, or it is no longer the active one. */
  | 'unchanged'
  | 'inactive'
  /** The forced refresh could not finish now; a later acquire refreshes the (now expired) token. */
  | 'temporarily_unavailable';

/** Structural credential source for the Shopify Admin read transport, using M3's fenced lifecycle. */
export function createAdminReadCredentialSource(config: {
  tenants: ProviderTenantScopePort;
  credentials: OfflineCredentialLifecyclePort;
  refresh: OfflineRefreshTransport;
  now?: () => Date;
  /** Refresh when the access token has less than this left; a caller holding it longer passes more. */
  minimumRemainingMs?: number;
  /** How long a refresh claim holds; it must outlast the refresh request and storing its result. */
  claimLeaseMs?: number;
  /** Called once when an acquire or forced refresh moves the credential to `reauth-required`. Never throws. */
  onReauthRequired?: (event: CredentialReauthEvent) => void;
  /** Called once by each refresh the fleet guard held. Never throws. */
  onRefusalHeld?: (event: CredentialRefusalHeldEvent) => void;
  /** Called once by each refresh Shopify accepted whose new pair was not stored (#936). Never throws. */
  onRefreshUnpersisted?: (event: CredentialUnpersistedEvent) => void;
}) {
  const claimLeaseMs = config.claimLeaseMs ?? 30_000;
  if (!Number.isSafeInteger(claimLeaseMs) || claimLeaseMs < 30_000 || claimLeaseMs > 300_000)
    throw new TypeError('Credential claim lease is invalid');
  const minimumRemainingMs = config.minimumRemainingMs ?? CREDENTIAL_MARGIN_MS;
  // The credential store refuses more than 300 s (shop-credentials readUsable/acquire).
  if (
    !Number.isSafeInteger(minimumRemainingMs) ||
    minimumRemainingMs < CREDENTIAL_MARGIN_MS ||
    minimumRemainingMs > 300_000
  )
    throw new TypeError('Credential remaining validity is invalid');
  const report = (run: () => void) => {
    try {
      run();
    } catch {
      // Reporting cannot change the credential outcome.
    }
  };
  const refresh = async (input: { shopId: string; installationGeneration: string }) => {
    const result = await refreshExpiringOfflineCredentials(
      config.credentials,
      config.refresh,
      { ...input, minimumRemainingMs, claimLeaseMs },
      config.now,
      { onUnpersisted: config.onRefreshUnpersisted },
    );
    report(() => {
      if (result.kind === 'reauth_required' && result.transition)
        config.onReauthRequired?.({ ...input, ...result.transition });
      if (result.kind === 'blocked' && result.failure === 'refused_fleet')
        config.onRefusalHeld?.({
          ...input,
          failure: 'refresh_refused_fleet',
          ...('providerStatus' in result && result.providerStatus !== undefined
            ? { providerStatus: result.providerStatus }
            : {}),
        });
    });
    return result;
  };
  const unavailableCause = (acquired: RefreshWorkflowResult): CredentialUnavailableCause => {
    const failure = 'failure' in acquired ? acquired.failure : null;
    return acquired.kind === 'busy' || acquired.kind === 'stale'
      ? acquired.kind
      : failure !== null && (REFRESH_FAILURES as readonly string[]).includes(failure)
        ? (`refresh_${failure}` as CredentialUnavailableCause)
        : 'refresh_blocked';
  };
  return {
    /**
     * Shopify answered 401 to an Admin request made with this credential version's unexpired access token.
     * Marks that token stale and refreshes once through the claim machinery; the caller does not retry now
     * but on its next normal attempt. At most one forced refresh per credential version: a second report
     * for the same version (a concurrent worker, or a repeat) changes nothing. A terminal refusal of the
     * refresh moves the credential to `reauth-required`, which the next admin session exchanges again.
     * A 401 on a version a forced refresh stored under an hour ago forces nothing (#912): the credential
     * becomes `reauth-required` (or is held by the fleet guard), reported once like a refused refresh.
     */
    async rejected(input: {
      shopId: string;
      installationGeneration: string;
      credentialVersion: string;
    }): Promise<CredentialRejectionOutcome> {
      const marked = await config.credentials.markAccessRejected(input);
      const identity = { shopId: input.shopId, installationGeneration: input.installationGeneration };
      if (marked === 'inactive') return 'inactive';
      if (marked === 'reauth_required') {
        report(() => config.onReauthRequired?.({ ...identity, failure: 'forced_refresh_rejected' }));
        return 'reauth_required';
      }
      if (marked === 'held') {
        report(() => config.onRefusalHeld?.({ ...identity, failure: 'forced_refresh_rejected_fleet' }));
        return 'temporarily_unavailable';
      }
      if (marked !== 'marked') return 'unchanged';
      const result = await refresh(identity);
      if (result.kind === 'refreshed' || result.kind === 'reauth_required' || result.kind === 'inactive')
        return result.kind;
      // `usable` cannot follow a marked token unless another holder refreshed first; either way it is new.
      if (result.kind === 'usable') return 'refreshed';
      return 'temporarily_unavailable';
    },
    async acquire(input: {
      shopId: string;
      installationGeneration: string;
    }): Promise<
      | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
      | { kind: 'inactive' | 'missing' | 'reauth_required' }
      | { kind: 'temporarily_unavailable'; cause: CredentialUnavailableCause }
    > {
      const scope = await config.tenants.getActiveProviderScope(input);
      if (!scope || scope.shopId !== input.shopId || scope.installationGeneration !== input.installationGeneration)
        return { kind: 'inactive' };
      const acquired = await refresh(input);
      if (acquired.kind === 'missing' || acquired.kind === 'inactive' || acquired.kind === 'reauth_required')
        return { kind: acquired.kind };
      if (acquired.kind !== 'usable' && acquired.kind !== 'refreshed')
        return { kind: 'temporarily_unavailable', cause: unavailableCause(acquired) };
      const current = await config.tenants.getActiveProviderScope(input);
      if (
        !current ||
        current.shopId !== scope.shopId ||
        current.installationGeneration !== scope.installationGeneration ||
        current.shopDomain !== scope.shopDomain ||
        current.shopifyShopId !== scope.shopifyShopId
      )
        return { kind: 'inactive' };
      return {
        kind: 'usable',
        shopDomain: current.shopDomain,
        accessToken: acquired.accessToken,
        accessExpiresAt: acquired.accessExpiresAt,
        ...(acquired.credentialVersion === undefined ? {} : { credentialVersion: acquired.credentialVersion }),
      };
    },
  };
}
