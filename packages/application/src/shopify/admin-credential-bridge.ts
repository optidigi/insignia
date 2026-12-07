import {
  type OfflineCredentialLifecyclePort,
  type OfflineRefreshTransport,
  refreshExpiringOfflineCredentials,
} from './offline-credentials.js';
import type { ProviderTenantScopePort } from './provider-scope.js';

const REFRESH_FAILURES = [
  'network_or_timeout',
  'rate_limited',
  'server_failure',
  'malformed_response',
  'unexpected_status',
  'invalid_request',
] as const;
/** Why a credential is temporarily unusable: a bounded code, never a provider message. */
export type CredentialUnavailableCause =
  | 'busy'
  | 'stale'
  | `refresh_${(typeof REFRESH_FAILURES)[number]}`
  | 'refresh_blocked';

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
}) {
  const claimLeaseMs = config.claimLeaseMs ?? 30_000;
  if (!Number.isSafeInteger(claimLeaseMs) || claimLeaseMs < 30_000 || claimLeaseMs > 300_000)
    throw new TypeError('Credential claim lease is invalid');
  const minimumRemainingMs = config.minimumRemainingMs ?? 30_000;
  // The credential store refuses more than 300 s (shop-credentials readUsable/acquire).
  if (!Number.isSafeInteger(minimumRemainingMs) || minimumRemainingMs < 30_000 || minimumRemainingMs > 300_000)
    throw new TypeError('Credential remaining validity is invalid');
  return {
    async acquire(input: {
      shopId: string;
      installationGeneration: string;
    }): Promise<
      | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date }
      | { kind: 'inactive' | 'missing' | 'reauth_required' }
      | { kind: 'temporarily_unavailable'; cause: CredentialUnavailableCause }
    > {
      const scope = await config.tenants.getActiveProviderScope(input);
      if (!scope || scope.shopId !== input.shopId || scope.installationGeneration !== input.installationGeneration)
        return { kind: 'inactive' };
      const acquired = await refreshExpiringOfflineCredentials(
        config.credentials,
        config.refresh,
        { ...input, minimumRemainingMs, claimLeaseMs },
        config.now,
      );
      if (acquired.kind === 'missing' || acquired.kind === 'inactive' || acquired.kind === 'reauth_required')
        return { kind: acquired.kind };
      if (acquired.kind !== 'usable' && acquired.kind !== 'refreshed') {
        const failure = 'failure' in acquired ? acquired.failure : null;
        return {
          kind: 'temporarily_unavailable',
          cause:
            acquired.kind === 'busy' || acquired.kind === 'stale'
              ? acquired.kind
              : failure !== null && (REFRESH_FAILURES as readonly string[]).includes(failure)
                ? (`refresh_${failure}` as CredentialUnavailableCause)
                : 'refresh_blocked',
        };
      }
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
      };
    },
  };
}
