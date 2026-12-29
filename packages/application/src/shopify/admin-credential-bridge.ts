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
/** A bounded code, never a provider message. */
export type CredentialUnavailableCause =
  'busy' | 'stale' | `refresh_${(typeof REFRESH_FAILURES)[number]}` | 'refresh_blocked';

/** Reported once, by the call that moved the credential. Never carries a token. */
export type CredentialReauthEvent = { shopId: string; installationGeneration: string } & ReauthTransition;

/** The fleet guard kept a refused credential because several shops were refused at once. Never carries a token
 * or Shopify's body. */
export type CredentialRefusalHeldEvent = {
  shopId: string;
  installationGeneration: string;
  failure: 'refresh_refused_fleet' | 'forced_refresh_rejected_fleet';
  providerStatus?: number;
};

export type CredentialRejectionOutcome =
  | 'refreshed'
  | 'reauth_required'
  /** Another worker already forced this version, or it is no longer the active one. */
  | 'unchanged'
  | 'inactive'
  | 'temporarily_unavailable';

export function createAdminReadCredentialSource(config: {
  tenants: ProviderTenantScopePort;
  credentials: OfflineCredentialLifecyclePort;
  refresh: OfflineRefreshTransport;
  now?: () => Date;
  /** A caller that holds the token longer passes more. */
  minimumRemainingMs?: number;
  /** Must outlast the refresh request and storing its result. */
  claimLeaseMs?: number;
  onReauthRequired?: (event: CredentialReauthEvent) => void;
  onRefusalHeld?: (event: CredentialRefusalHeldEvent) => void;
  onRefreshUnpersisted?: (event: CredentialUnpersistedEvent) => void;
}) {
  const claimLeaseMs = config.claimLeaseMs ?? 30_000;
  if (!Number.isSafeInteger(claimLeaseMs) || claimLeaseMs < 30_000 || claimLeaseMs > 300_000)
    throw new TypeError('Credential claim lease is invalid');
  const minimumRemainingMs = config.minimumRemainingMs ?? CREDENTIAL_MARGIN_MS;
  // The credential store refuses a margin over 300 s.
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
    /** An Admin 401 on an unexpired token forces at most one refresh per credential version; the caller retries on
     * its next normal attempt. */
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
      // `usable` can only mean another holder refreshed first, so the token is new too.
      if (result.kind === 'usable') return 'refreshed';
      return 'temporarily_unavailable';
    },
    async acquire(input: {
      shopId: string;
      installationGeneration: string;
    }): Promise<
      | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
      | { kind: 'inactive' | 'missing' | 'reauth_required' }
      | { kind: 'temporarily_unavailable'; cause: CredentialUnavailableCause; providerStatus?: number }
    > {
      const scope = await config.tenants.getActiveProviderScope(input);
      if (!scope || scope.shopId !== input.shopId || scope.installationGeneration !== input.installationGeneration)
        return { kind: 'inactive' };
      const acquired = await refresh(input);
      if (acquired.kind === 'missing' || acquired.kind === 'inactive' || acquired.kind === 'reauth_required')
        return { kind: acquired.kind };
      if (acquired.kind !== 'usable' && acquired.kind !== 'refreshed')
        return {
          kind: 'temporarily_unavailable',
          cause: unavailableCause(acquired),
          ...(acquired.kind === 'blocked' &&
          acquired.failure === 'unexpected_status' &&
          acquired.providerStatus !== undefined
            ? { providerStatus: acquired.providerStatus }
            : {}),
        };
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
