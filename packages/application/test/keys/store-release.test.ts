import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildPublicConfig } from '../../src/keys/public-config.js';
import { assertQuoteIssuanceReady } from '../../src/keys/readiness.js';
import type { StoreRelease } from '../../src/keys/store-release.js';

const installationId = 'gid://shopify/AppInstallation/9';
const scope = {
  shopId: 'shop-a',
  installationGeneration: '7',
  authorizationGeneration: '11111111-1111-4111-8111-111111111111',
  authorizationEpoch: 0,
};
const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const desired = buildPublicConfig({
  scope,
  keys: [{ id: 7, publicKey, state: 'active', firstDay: 100, lastDay: 104 }],
});
const release: StoreRelease = {
  shopId: scope.shopId,
  installationGeneration: scope.installationGeneration,
  observedAt: '2026-09-30T10:00:00.000Z',
  transform: 'present',
  validation: 'present',
  installation: { id: installationId, missingScopes: [] },
};
const ready = {
  scope,
  selectedKeyId: 7,
  acceptedDay: 102,
  desired,
  observed: { value: desired.value, observedAt: new Date('2026-09-30T10:00:00Z') },
  now: new Date('2026-09-30T10:00:30Z'),
  maxObservationAgeMs: 30_000,
  release,
  externalInstallationId: installationId,
  effectiveRevision: true,
};

describe('what a store must show before a price is signed', () => {
  it('signs for a store that shows this release', () => {
    expect(() => assertQuoteIssuanceReady(ready)).not.toThrow();
  });
  it.each([
    ['another store', { shopId: 'shop-b' }, 'installation'],
    ['an earlier installation', { installationGeneration: '6' }, 'installation'],
    ['another app', { installation: null }, 'installation'],
    ['a missing scope', { installation: { id: installationId, missingScopes: ['read_orders'] } }, 'scopes'],
    ['a Function that does not block', { transform: 'non_blocking' }, 'functions_not_blocking'],
    ['a missing Function', { transform: 'missing' }, 'functions'],
    ['a Function twice', { validation: 'duplicate' }, 'functions'],
    ['a disabled Function', { validation: 'drift' }, 'functions'],
    ['a Function of another build', { validation: 'unknown' }, 'functions'],
  ] as const)('refuses %s', (_name, change, reason) => {
    expect(() => assertQuoteIssuanceReady({ ...ready, release: { ...release, ...change } })).toThrow(
      `Store does not match this release: ${reason}`,
    );
  });
  it.each(['gid://shopify/AppInstallation/8', null])('refuses when the stored installation is %s', (stored) => {
    expect(() => assertQuoteIssuanceReady({ ...ready, externalInstallationId: stored })).toThrow('installation');
  });
  it('refuses a look at the store or its public config that is older than 30 seconds, or from the future', () => {
    const now = new Date('2026-09-30T10:00:30.001Z');
    const fresh = { ...ready.observed, observedAt: now };
    expect(() => assertQuoteIssuanceReady({ ...ready, now, observed: fresh })).toThrow('too old');
    expect(() =>
      assertQuoteIssuanceReady({ ...ready, now, release: { ...release, observedAt: now.toISOString() } }),
    ).toThrow('too old');
    expect(() => assertQuoteIssuanceReady({ ...ready, now: new Date('2026-09-30T09:59:59Z') })).toThrow('too old');
  });
  it('still needs the key, the config, the revision and the scope', () => {
    expect(() => assertQuoteIssuanceReady({ ...ready, observed: { ...ready.observed, value: '{}' } })).toThrow(
      'Public Function config',
    );
    expect(() => assertQuoteIssuanceReady({ ...ready, scope: { ...scope, authorizationEpoch: 1 } })).toThrow(
      'Signing scope',
    );
    expect(() => assertQuoteIssuanceReady({ ...ready, selectedKeyId: 8 })).toThrow('Signing key');
    expect(() => assertQuoteIssuanceReady({ ...ready, acceptedDay: 103 })).toThrow('Signing key');
    expect(() => assertQuoteIssuanceReady({ ...ready, effectiveRevision: false })).toThrow('revision is not active');
  });
});
