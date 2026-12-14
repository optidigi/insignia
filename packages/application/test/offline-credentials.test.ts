import { describe, expect, test, vi } from 'vitest';
import {
  type ExpiringOfflineTokenPair,
  InvalidOfflineCredentialError,
  installExpiringOfflineCredentials,
  type OfflineCredentialLifecyclePort,
  REFRESH_BLOCKED_BACKOFF_MS,
  refreshExpiringOfflineCredentials,
} from '../src/shopify/offline-credentials.js';

const now = new Date('2026-09-29T12:00:00Z');
const pair = (access = 'access-new', refresh = 'refresh-new'): ExpiringOfflineTokenPair => ({
  schemaVersion: 'm3-offline-credential-v1',
  accessToken: access,
  refreshToken: refresh,
  accessExpiresAt: new Date(now.getTime() + 60_000),
  refreshExpiresAt: new Date(now.getTime() + 86_400_000),
  scopes: 'read_products',
});
const target = { shopId: 'shop-uuid', installationGeneration: '2', minimumRemainingMs: 30_000, claimLeaseMs: 10_000 };

function credentials(overrides: Partial<OfflineCredentialLifecyclePort> = {}): OfflineCredentialLifecyclePort {
  return {
    install: vi.fn(async () => {}),
    acquire: vi.fn<OfflineCredentialLifecyclePort['acquire']>(async () => ({
      kind: 'claimed',
      shopDomain: 'test.myshopify.com',
      claimId: 'claim-1',
      credentialVersion: '4',
      refreshToken: 'refresh-old',
      refreshExpiresAt: new Date(now.getTime() + 60_000),
    })),
    replaceClaim: vi.fn<OfflineCredentialLifecyclePort['replaceClaim']>(async () => 'replaced'),
    releaseClaim: vi.fn(async () => {}),
    markReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markReauthRequired']>(async () => 'marked'),
    markRefusedReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markRefusedReauthRequired']>(async () => 'marked'),
    markAccessRejected: vi.fn<OfflineCredentialLifecyclePort['markAccessRejected']>(async () => 'marked'),
    ...overrides,
  };
}

describe('expiring offline credential lifecycle', () => {
  test('validates complete pair before delegating atomic encrypted install', async () => {
    const port = credentials();
    await installExpiringOfflineCredentials(
      port,
      { shopId: target.shopId, installationGeneration: '2', pair: pair() },
      now,
    );
    expect(port.install).toHaveBeenCalledTimes(1);
    await expect(
      installExpiringOfflineCredentials(
        port,
        { shopId: target.shopId, installationGeneration: '1', pair: { ...pair(), refreshExpiresAt: now } },
        now,
      ),
    ).rejects.toBeInstanceOf(InvalidOfflineCredentialError);
    expect(port.install).toHaveBeenCalledTimes(1);
  });

  test('network response loss releases claim and next attempt reuses stored old refresh token', async () => {
    const port = credentials();
    const transport = {
      refresh: vi.fn().mockRejectedValueOnce({ kind: 'network_or_timeout' }).mockResolvedValueOnce(pair()),
    };
    expect(await refreshExpiringOfflineCredentials(port, transport, target, () => now)).toEqual({
      kind: 'retryable',
      failure: 'network_or_timeout',
    });
    expect(await refreshExpiringOfflineCredentials(port, transport, target, () => now)).toMatchObject({
      kind: 'refreshed',
      accessToken: 'access-new',
    });
    expect(transport.refresh).toHaveBeenNthCalledWith(1, {
      shopDomain: 'test.myshopify.com',
      refreshToken: 'refresh-old',
    });
    expect(transport.refresh).toHaveBeenNthCalledWith(2, {
      shopDomain: 'test.myshopify.com',
      refreshToken: 'refresh-old',
    });
    expect(port.replaceClaim).toHaveBeenCalledTimes(1);
    expect(port.replaceClaim).toHaveBeenCalledWith(
      expect.objectContaining({ credentialVersion: '4', claimId: 'claim-1', pair: pair() }),
    );
  });

  test('terminal refresh marks reauth; transient errors do not', async () => {
    const port = credentials();
    expect(
      await refreshExpiringOfflineCredentials(
        port,
        {
          refresh: async () => {
            throw { kind: 'terminal_invalid_refresh' };
          },
        },
        target,
        () => now,
      ),
    ).toEqual({ kind: 'reauth_required', transition: { failure: 'refresh_terminal_invalid_refresh' } });
    expect(port.markRefusedReauthRequired).toHaveBeenCalledTimes(1);
    expect(port.markReauthRequired).not.toHaveBeenCalled();
    expect(port.replaceClaim).not.toHaveBeenCalled();
  });

  test('#790: any refresh refusal Shopify answers for the token itself is terminal, with its status', async () => {
    for (const status of [400, 401, 403]) {
      const port = credentials();
      const result = await refreshExpiringOfflineCredentials(
        port,
        {
          refresh: async () => {
            throw { kind: 'terminal_refused', status };
          },
        },
        target,
        () => now,
      );
      expect(result).toEqual({
        kind: 'reauth_required',
        transition: { failure: 'refresh_terminal_refused', providerStatus: status },
      });
      // An undocumented refusal goes through the fleet guard, never the unconditional mark.
      expect(port.markRefusedReauthRequired).toHaveBeenCalledWith({
        shopId: target.shopId,
        installationGeneration: '2',
        claimId: 'claim-1',
        credentialVersion: '4',
      });
      expect(port.markReauthRequired).not.toHaveBeenCalled();
      expect(port.releaseClaim).not.toHaveBeenCalled();
    }
    // A refusal that is not about this credential (e.g. the app's own client credentials) keeps it.
    for (const kind of ['unexpected_status', 'rate_limited', 'server_failure', 'network_or_timeout']) {
      const port = credentials();
      const result = await refreshExpiringOfflineCredentials(
        port,
        {
          refresh: async () => {
            throw { kind, status: 401 };
          },
        },
        target,
        () => now,
      );
      expect(result.kind).not.toBe('reauth_required');
      expect(port.markReauthRequired).not.toHaveBeenCalled();
      expect(port.markRefusedReauthRequired).not.toHaveBeenCalled();
      expect(port.releaseClaim).toHaveBeenCalledTimes(1);
    }
  });

  test('#790: an answer naming no cause keeps the claim as a short backoff; a transient one releases it', async () => {
    // `invalid_request`: the Shopify transport refused to send the call (a stored shop domain it does not accept,
    // a refresh token it rejects, an invalid clock). Nothing reached Shopify and retrying at once cannot help.
    for (const error of [
      { kind: 'unexpected_status', status: 403 },
      { kind: 'malformed_response' },
      { kind: 'invalid_request' },
    ]) {
      const port = credentials();
      const result = await refreshExpiringOfflineCredentials(
        port,
        {
          refresh: async () => {
            throw error;
          },
        },
        target,
        () => now,
      );
      expect(result).toEqual({ kind: 'blocked', failure: error.kind });
      expect(REFRESH_BLOCKED_BACKOFF_MS).toBe(60_000);
      expect(port.releaseClaim).toHaveBeenCalledExactlyOnceWith({
        shopId: target.shopId,
        installationGeneration: '2',
        claimId: 'claim-1',
        credentialVersion: '4',
        retryAfterMs: REFRESH_BLOCKED_BACKOFF_MS,
      });
    }
    // A pair Shopify returned but that fails validation is malformed too.
    const invalid = credentials();
    expect(
      await refreshExpiringOfflineCredentials(
        invalid,
        { refresh: async () => ({ ...pair(), refreshToken: '' }) },
        target,
        () => now,
      ),
    ).toEqual({ kind: 'blocked', failure: 'malformed_response' });
    expect(invalid.releaseClaim).toHaveBeenCalledWith(expect.objectContaining({ retryAfterMs: 60_000 }));
    for (const kind of ['rate_limited', 'server_failure', 'network_or_timeout']) {
      const port = credentials();
      await refreshExpiringOfflineCredentials(
        port,
        {
          refresh: async () => {
            throw { kind };
          },
        },
        target,
        () => now,
      );
      expect(port.releaseClaim).toHaveBeenCalledExactlyOnceWith({
        shopId: target.shopId,
        installationGeneration: '2',
        claimId: 'claim-1',
        credentialVersion: '4',
      });
    }
  });

  test('#790: the documented refusal goes through the fleet guard too', async () => {
    const refused = {
      refresh: async () => {
        throw { kind: 'terminal_invalid_refresh', status: 401 };
      },
    };
    // Alone, it still marks the credential reauth-required.
    const alone = credentials();
    expect(await refreshExpiringOfflineCredentials(alone, refused, target, () => now)).toEqual({
      kind: 'reauth_required',
      transition: { failure: 'refresh_terminal_invalid_refresh', providerStatus: 401 },
    });
    expect(alone.markRefusedReauthRequired).toHaveBeenCalledTimes(1);
    expect(alone.markReauthRequired).not.toHaveBeenCalled();
    // Clustered (e.g. a deploy with the wrong app credentials: Shopify answers the same for an unknown token),
    // the guard holds it.
    const clustered = credentials({
      markRefusedReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markRefusedReauthRequired']>(async () => 'held'),
    });
    expect(await refreshExpiringOfflineCredentials(clustered, refused, target, () => now)).toEqual({
      kind: 'blocked',
      failure: 'refused_fleet',
      providerStatus: 401,
    });
    expect(clustered.markReauthRequired).not.toHaveBeenCalled();
    expect(clustered.releaseClaim).not.toHaveBeenCalled();
  });

  test('#790: an undocumented refusal the fleet guard holds is blocked, not reauth-required', async () => {
    const port = credentials({
      markRefusedReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markRefusedReauthRequired']>(async () => 'held'),
    });
    const result = await refreshExpiringOfflineCredentials(
      port,
      {
        refresh: async () => {
          throw { kind: 'terminal_refused', status: 400 };
        },
      },
      target,
      () => now,
    );
    expect(result).toEqual({ kind: 'blocked', failure: 'refused_fleet', providerStatus: 400 });
    expect(port.markReauthRequired).not.toHaveBeenCalled();
    // The held claim is kept (it lapses after the hold); releasing it would refresh again at once.
    expect(port.releaseClaim).not.toHaveBeenCalled();
    expect(port.replaceClaim).not.toHaveBeenCalled();
  });

  test('a transition is reported only by the call that made it', async () => {
    // Another holder already marked the claim: no transition to report.
    const lost = credentials({
      markRefusedReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markRefusedReauthRequired']>(
        async () => 'stale',
      ),
    });
    const refused = {
      refresh: async () => {
        throw { kind: 'terminal_refused', status: 400 };
      },
    };
    expect(await refreshExpiringOfflineCredentials(lost, refused, target, () => now)).toEqual({ kind: 'stale' });
    // Already reauth-required: reported as such, without a transition.
    const already = credentials({
      acquire: vi.fn<OfflineCredentialLifecyclePort['acquire']>(async () => ({ kind: 'reauth_required' })),
    });
    expect(await refreshExpiringOfflineCredentials(already, refused, target, () => now)).toEqual({
      kind: 'reauth_required',
    });
    // The store found the refresh token expired and marked it in this call.
    const expired = credentials({
      acquire: vi.fn<OfflineCredentialLifecyclePort['acquire']>(async () => ({
        kind: 'reauth_required',
        expired: true,
      })),
    });
    expect(await refreshExpiringOfflineCredentials(expired, refused, target, () => now)).toEqual({
      kind: 'reauth_required',
      transition: { failure: 'refresh_token_expired' },
    });
  });

  test('a refreshed result names the stored version, one above the claimed one', async () => {
    const port = credentials();
    expect(await refreshExpiringOfflineCredentials(port, { refresh: async () => pair() }, target, () => now)).toEqual({
      kind: 'refreshed',
      accessToken: 'access-new',
      accessExpiresAt: pair().accessExpiresAt,
      credentialVersion: '5',
    });
  });

  test('stale replacement cannot leak new access token or advance chain', async () => {
    const port = credentials({
      replaceClaim: vi.fn<OfflineCredentialLifecyclePort['replaceClaim']>(async () => 'stale'),
    });
    expect(await refreshExpiringOfflineCredentials(port, { refresh: async () => pair() }, target, () => now)).toEqual({
      kind: 'stale',
    });
  });

  test('#936: a transient failure storing an accepted refresh retries once, and the pair is stored', async () => {
    const replaceClaim = vi
      .fn<OfflineCredentialLifecyclePort['replaceClaim']>()
      .mockRejectedValueOnce(new Error('connection terminated'))
      .mockResolvedValueOnce('replaced');
    const port = credentials({ replaceClaim });
    const onUnpersisted = vi.fn();
    expect(
      await refreshExpiringOfflineCredentials(port, { refresh: async () => pair() }, target, () => now, {
        onUnpersisted,
      }),
    ).toMatchObject({ kind: 'refreshed', accessToken: 'access-new', credentialVersion: '5' });
    expect(replaceClaim).toHaveBeenCalledTimes(2);
    expect(replaceClaim).toHaveBeenNthCalledWith(2, replaceClaim.mock.calls[0]?.[0]);
    expect(onUnpersisted).not.toHaveBeenCalled();
    expect(port.releaseClaim).not.toHaveBeenCalled();
  });

  test('#936: an accepted refresh that still cannot be stored is reported once, without a token', async () => {
    const failure = new Error('connection terminated');
    const replaceClaim = vi.fn<OfflineCredentialLifecyclePort['replaceClaim']>(async () => {
      throw failure;
    });
    const onUnpersisted = vi.fn();
    await expect(
      refreshExpiringOfflineCredentials(
        credentials({ replaceClaim }),
        { refresh: async () => pair() },
        target,
        () => now,
        { onUnpersisted },
      ),
    ).rejects.toBe(failure);
    expect(replaceClaim).toHaveBeenCalledTimes(2);
    expect(onUnpersisted.mock.calls).toEqual([
      [{ shopId: 'shop-uuid', installationGeneration: '2', stage: 'store_failed' }],
    ]);

    // A claim another holder took over (or an exchange re-keyed) loses the accepted pair too.
    const stale = vi.fn();
    expect(
      await refreshExpiringOfflineCredentials(
        credentials({ replaceClaim: vi.fn<OfflineCredentialLifecyclePort['replaceClaim']>(async () => 'stale') }),
        { refresh: async () => pair() },
        target,
        () => now,
        { onUnpersisted: stale },
      ),
    ).toEqual({ kind: 'stale' });
    expect(stale.mock.calls).toEqual([[{ shopId: 'shop-uuid', installationGeneration: '2', stage: 'claim_stale' }]]);

    // An uninstalled shop needs no pair; a reporter that throws changes nothing.
    const inactive = vi.fn();
    expect(
      await refreshExpiringOfflineCredentials(
        credentials({ replaceClaim: vi.fn<OfflineCredentialLifecyclePort['replaceClaim']>(async () => 'inactive') }),
        { refresh: async () => pair() },
        target,
        () => now,
        { onUnpersisted: inactive },
      ),
    ).toEqual({ kind: 'stale' });
    expect(inactive).not.toHaveBeenCalled();
    expect(
      await refreshExpiringOfflineCredentials(
        credentials({ replaceClaim: vi.fn<OfflineCredentialLifecyclePort['replaceClaim']>(async () => 'stale') }),
        { refresh: async () => pair() },
        target,
        () => now,
        {
          onUnpersisted: () => {
            throw new Error('reporter failed');
          },
        },
      ),
    ).toEqual({ kind: 'stale' });
  });

  test('inactive generation and busy claim never reach transport', async () => {
    const transport = { refresh: vi.fn() };
    const inactive = credentials({
      acquire: vi.fn<OfflineCredentialLifecyclePort['acquire']>(async () => ({ kind: 'inactive' })),
    });
    expect(await refreshExpiringOfflineCredentials(inactive, transport, target, () => now)).toEqual({
      kind: 'inactive',
    });
    const busy = credentials({
      acquire: vi.fn<OfflineCredentialLifecyclePort['acquire']>(async () => ({ kind: 'busy' })),
    });
    expect(await refreshExpiringOfflineCredentials(busy, transport, target, () => now)).toEqual({ kind: 'busy' });
    expect(transport.refresh).not.toHaveBeenCalled();
  });
});
