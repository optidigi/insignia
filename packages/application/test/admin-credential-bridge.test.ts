import { describe, expect, test, vi } from 'vitest';
import { createAdminReadCredentialSource } from '../src/shopify/admin-credential-bridge.js';
import type { OfflineCredentialLifecyclePort, OfflineRefreshTransport } from '../src/shopify/offline-credentials.js';

const input = { shopId: 'tenant-1', installationGeneration: '7' };
const scope = {
  ...input,
  shopDomain: 'fixture.myshopify.com',
  shopifyShopId: '456',
};
const unexpected = async (): Promise<never> => {
  throw new Error('Unexpected credential fixture boundary');
};
const refresh: OfflineRefreshTransport = { refresh: vi.fn(unexpected) };
const credentials = (acquire: OfflineCredentialLifecyclePort['acquire']): OfflineCredentialLifecyclePort => ({
  acquire,
  install: unexpected,
  replaceClaim: unexpected,
  releaseClaim: unexpected,
  markReauthRequired: unexpected,
});

describe('M3 Admin credential bridge', () => {
  test('passes a caller validity window through, within what the credential store accepts', async () => {
    const getActiveProviderScope = vi.fn(async () => scope);
    const acquire = vi.fn(async () => ({
      kind: 'usable' as const,
      accessToken: 'synthetic-token',
      accessExpiresAt: new Date('2026-10-01T00:00:00Z'),
    }));
    const source = createAdminReadCredentialSource({
      tenants: { getActiveProviderScope },
      credentials: credentials(acquire),
      refresh,
      minimumRemainingMs: 300_000,
      claimLeaseMs: 90_000,
    });
    await source.acquire(input);
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({ minimumRemainingMs: 300_000, claimLeaseMs: 90_000 }),
    );
    // The credential store refuses a window over 300 s, so the bridge refuses it up front.
    for (const minimumRemainingMs of [300_001, 310_000, 29_999])
      expect(() =>
        createAdminReadCredentialSource({
          tenants: { getActiveProviderScope },
          credentials: credentials(acquire),
          refresh,
          minimumRemainingMs,
        }),
      ).toThrow(TypeError);
  });
  test('joins the active M3 scope to its fenced usable token and rechecks before returning', async () => {
    const getActiveProviderScope = vi.fn(async () => scope);
    const acquire = vi.fn(async () => ({
      kind: 'usable' as const,
      accessToken: 'synthetic-token',
      accessExpiresAt: new Date('2026-10-01T00:00:00Z'),
    }));
    const source = createAdminReadCredentialSource({
      tenants: { getActiveProviderScope },
      credentials: credentials(acquire),
      refresh,
      now: () => new Date('2026-09-29T12:00:00Z'),
    });
    await expect(source.acquire(input)).resolves.toEqual({
      kind: 'usable',
      shopDomain: scope.shopDomain,
      accessToken: 'synthetic-token',
      accessExpiresAt: new Date('2026-10-01T00:00:00Z'),
    });
    expect(acquire).toHaveBeenCalledWith({ ...input, minimumRemainingMs: 30_000, claimLeaseMs: 30_000 });
    expect(getActiveProviderScope).toHaveBeenCalledTimes(2);
    expect(refresh.refresh).not.toHaveBeenCalled();
  });
  test('rejects missing or changed active scope without returning a credential', async () => {
    const acquire = vi.fn(async () => ({
      kind: 'usable' as const,
      accessToken: 'synthetic-token',
      accessExpiresAt: new Date('2026-10-01T00:00:00Z'),
    }));
    const source = createAdminReadCredentialSource({
      tenants: { getActiveProviderScope: vi.fn().mockResolvedValueOnce(scope).mockResolvedValueOnce(null) },
      credentials: credentials(acquire),
      refresh,
    });
    await expect(source.acquire(input)).resolves.toEqual({ kind: 'inactive' });
    expect(acquire).toHaveBeenCalledTimes(1);
    const missing = createAdminReadCredentialSource({
      tenants: { getActiveProviderScope: async () => null },
      credentials: credentials(acquire),
      refresh,
    });
    await expect(missing.acquire(input)).resolves.toEqual({ kind: 'inactive' });
    expect(acquire).toHaveBeenCalledTimes(1);
  });
  test('a temporarily unusable credential keeps why: a busy claim or the refresh failure kind', async () => {
    const getActiveProviderScope = vi.fn(async () => scope);
    const claimed = {
      kind: 'claimed' as const,
      shopDomain: scope.shopDomain,
      claimId: 'claim-1',
      credentialVersion: '1',
      refreshToken: 'synthetic-refresh',
      refreshExpiresAt: new Date('2027-01-01T00:00:00Z'),
    };
    const sourceFor = (acquired: Awaited<ReturnType<OfflineCredentialLifecyclePort['acquire']>>, error?: unknown) =>
      createAdminReadCredentialSource({
        tenants: { getActiveProviderScope },
        credentials: { ...credentials(async () => acquired), releaseClaim: async () => {} },
        refresh: {
          refresh: async () => {
            throw error;
          },
        },
        now: () => new Date('2026-12-01T20:30:00Z'),
      });
    await expect(sourceFor({ kind: 'busy' }).acquire(input)).resolves.toEqual({
      kind: 'temporarily_unavailable',
      cause: 'busy',
    });
    for (const [kind, cause] of [
      ['unexpected_status', 'refresh_unexpected_status'],
      ['network_or_timeout', 'refresh_network_or_timeout'],
      ['malformed_response', 'refresh_malformed_response'],
    ] as const)
      await expect(sourceFor(claimed, Object.assign(new Error('refused'), { kind })).acquire(input)).resolves.toEqual({
        kind: 'temporarily_unavailable',
        cause,
      });
  });
});
