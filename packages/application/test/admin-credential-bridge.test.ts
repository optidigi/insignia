import { describe, expect, test, vi } from 'vitest';
import { createAdminReadCredentialSource } from '../src/shopify/admin-credential-bridge.js';
import type { OfflineCredentialLifecyclePort, OfflineRefreshTransport } from '../src/shopify/offline-credentials.js';

const input = { shopId: 'tenant-1', installationGeneration: '7' };
const scope = {
  ...input,
  shopDomain: 'fixture.myshopify.com',
  externalInstallationId: null,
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
  markRefusedReauthRequired: unexpected,
  markAccessRejected: unexpected,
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
    await expect(sourceFor(claimed, { kind: 'unexpected_status', status: 402 }).acquire(input)).resolves.toEqual({
      kind: 'temporarily_unavailable',
      cause: 'refresh_unexpected_status',
      providerStatus: 402,
    });
  });

  describe('#790: an Admin 401 on an unexpired access token', () => {
    const claimed = {
      kind: 'claimed' as const,
      shopDomain: scope.shopDomain,
      claimId: 'claim-1',
      credentialVersion: '3',
      refreshToken: 'synthetic-refresh',
      refreshExpiresAt: new Date('2027-01-01T00:00:00Z'),
    };
    const rejectedVersion = { ...input, credentialVersion: '3' };
    const fixture = (
      refreshResult: () => Promise<unknown>,
      marked: Awaited<ReturnType<OfflineCredentialLifecyclePort['markAccessRejected']>> = 'marked',
      refused: 'marked' | 'held' = 'marked',
    ) => {
      const port = {
        ...credentials(vi.fn(async () => claimed)),
        markAccessRejected: vi.fn<OfflineCredentialLifecyclePort['markAccessRejected']>(async () => marked),
        markReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markReauthRequired']>(async () => 'marked'),
        markRefusedReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markRefusedReauthRequired']>(
          async () => refused,
        ),
        releaseClaim: vi.fn(async () => {}),
        replaceClaim: vi.fn<OfflineCredentialLifecyclePort['replaceClaim']>(async () => 'replaced'),
      };
      const transport = { refresh: vi.fn(refreshResult) } as unknown as OfflineRefreshTransport & {
        refresh: ReturnType<typeof vi.fn>;
      };
      const events: unknown[] = [];
      const held: unknown[] = [];
      const source = createAdminReadCredentialSource({
        tenants: { getActiveProviderScope: async () => scope },
        credentials: port,
        refresh: transport,
        now: () => new Date('2026-12-01T20:30:00Z'),
        onReauthRequired: (event) => events.push(event),
        onRefusalHeld: (event) => held.push(event),
      });
      return { port, transport, events, held, source };
    };
    const pair = async () => ({
      schemaVersion: 'm3-offline-credential-v1' as const,
      accessToken: 'synthetic-new-access',
      refreshToken: 'synthetic-new-refresh',
      accessExpiresAt: new Date('2026-12-01T21:30:00Z'),
      refreshExpiresAt: new Date('2027-03-01T00:00:00Z'),
      scopes: 'read_orders',
    });

    test('marks that version stale and refreshes it once; the caller retries later', async () => {
      const { port, transport, events, source } = fixture(pair);
      await expect(source.rejected(rejectedVersion)).resolves.toBe('refreshed');
      expect(port.markAccessRejected).toHaveBeenCalledWith(rejectedVersion);
      expect(transport.refresh).toHaveBeenCalledTimes(1);
      expect(port.replaceClaim).toHaveBeenCalledWith(expect.objectContaining({ credentialVersion: '3' }));
      expect(events).toEqual([]);
    });

    test('a version already forced (or replaced) is not refreshed again', async () => {
      const { port, transport, source } = fixture(pair, 'stale');
      await expect(source.rejected(rejectedVersion)).resolves.toBe('unchanged');
      expect(port.acquire).not.toHaveBeenCalled();
      expect(transport.refresh).not.toHaveBeenCalled();
      const inactive = fixture(pair, 'inactive');
      await expect(inactive.source.rejected(rejectedVersion)).resolves.toBe('inactive');
      expect(inactive.transport.refresh).not.toHaveBeenCalled();
    });

    test('#912: a version a forced refresh stored recently is not refreshed again; its reauth is reported once', async () => {
      const { port, transport, events, held, source } = fixture(pair, 'reauth_required');
      await expect(source.rejected(rejectedVersion)).resolves.toBe('reauth_required');
      expect(port.acquire).not.toHaveBeenCalled();
      expect(transport.refresh).not.toHaveBeenCalled();
      expect(events).toEqual([{ ...input, failure: 'forced_refresh_rejected' }]);
      expect(held).toEqual([]);
    });

    test('#912: when the fleet guard holds the bound instead, it is reported once as held', async () => {
      const { port, transport, events, held, source } = fixture(pair, 'held');
      await expect(source.rejected(rejectedVersion)).resolves.toBe('temporarily_unavailable');
      expect(port.acquire).not.toHaveBeenCalled();
      expect(transport.refresh).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(held).toEqual([{ ...input, failure: 'forced_refresh_rejected_fleet' }]);
    });

    test('a terminal refusal of the forced refresh moves it to reauth-required and reports it once', async () => {
      const { port, events, source } = fixture(async () => {
        throw Object.assign(new Error('refused'), { kind: 'terminal_refused', status: 400 });
      });
      await expect(source.rejected(rejectedVersion)).resolves.toBe('reauth_required');
      expect(port.markRefusedReauthRequired).toHaveBeenCalledTimes(1);
      expect(port.releaseClaim).not.toHaveBeenCalled();
      expect(events).toEqual([{ ...input, failure: 'refresh_terminal_refused', providerStatus: 400 }]);
      expect(JSON.stringify(events)).not.toContain('synthetic');
    });

    test('an undocumented refusal the fleet guard holds is reported once as held, not as reauth', async () => {
      const { port, events, held, source } = fixture(
        async () => {
          throw Object.assign(new Error('refused'), { kind: 'terminal_refused', status: 401 });
        },
        'marked',
        'held',
      );
      await expect(source.rejected(rejectedVersion)).resolves.toBe('temporarily_unavailable');
      await expect(source.acquire(input)).resolves.toEqual({
        kind: 'temporarily_unavailable',
        cause: 'refresh_refused_fleet',
      });
      expect(port.markReauthRequired).not.toHaveBeenCalled();
      expect(port.releaseClaim).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(held).toEqual([
        { ...input, failure: 'refresh_refused_fleet', providerStatus: 401 },
        { ...input, failure: 'refresh_refused_fleet', providerStatus: 401 },
      ]);
      expect(JSON.stringify(held)).not.toContain('synthetic');
    });

    test('a transient failure of the forced refresh releases the claim and keeps the credential', async () => {
      const { port, events, source } = fixture(async () => {
        throw Object.assign(new Error('busy'), { kind: 'rate_limited', status: 429 });
      });
      await expect(source.rejected(rejectedVersion)).resolves.toBe('temporarily_unavailable');
      expect(port.releaseClaim).toHaveBeenCalledTimes(1);
      expect(port.markReauthRequired).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    });

    test('a throwing reporter cannot change the outcome', async () => {
      const port = {
        ...credentials(vi.fn(async () => claimed)),
        markRefusedReauthRequired: vi.fn<OfflineCredentialLifecyclePort['markRefusedReauthRequired']>(
          async () => 'marked',
        ),
      };
      const source = createAdminReadCredentialSource({
        tenants: { getActiveProviderScope: async () => scope },
        credentials: port,
        refresh: {
          refresh: async () => {
            throw Object.assign(new Error('refused'), { kind: 'terminal_invalid_refresh', status: 401 });
          },
        },
        now: () => new Date('2026-12-01T20:30:00Z'),
        onReauthRequired: () => {
          throw new Error('logger down');
        },
      });
      await expect(source.acquire(input)).resolves.toEqual({ kind: 'reauth_required' });
    });
  });
});
