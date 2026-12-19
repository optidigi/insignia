import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { ActiveQuoteTenant } from '@insignia/application';
import { type PrimaryMarketSnapshot, resolveRuntimeReleaseProfile } from '@insignia/shopify';
import {
  createLeanPrimaryMarketAdmission,
  EUROZONE_COUNTRIES,
  type EurQualification,
  parseEurNetherlandsQualification,
  parseEurQualification,
} from '../src/server/buyer/lean-primary-market.ts';

const generation = '11111111-1111-4111-8111-111111111111';
const authority = {
  shopId: 'tenant',
  shopifyShopId: '123',
  installationGeneration: '1',
  authorizationGeneration: generation,
  authorizationEpoch: 1,
};
const tenant: ActiveQuoteTenant = {
  shopId: 'tenant',
  shopifyShopGid: 'gid://shopify/Shop/123',
  installationGeneration: '1',
  authorizationGeneration: generation,
  authorizationEpoch: 1,
};
const expectedRelease = resolveRuntimeReleaseProfile('native-qa-guidance-81434785');
const profile = {
  activeVersionRef: expectedRelease.activeVersionRef,
  functionsSourceCommit: expectedRelease.functionsSourceCommit,
  version: 'eur-nl-qualification-v1',
  shopId: 'tenant',
  shopifyShopGid: tenant.shopifyShopGid,
  installationGeneration: '1',
  authorizationGeneration: generation,
  authorizationEpoch: 1,
  primaryMarketGid: 'gid://shopify/Market/42',
  qualifiedAt: '2026-11-05T10:00:00Z',
  evidenceRef: 'qualification/eur-nl-reviewed-candidate',
};
const target = { tenant, currency: 'EUR', shopCurrency: 'EUR', country: 'NL', marketId: '42' };
const snapshot: PrimaryMarketSnapshot = {
  shopId: 'tenant',
  installationGeneration: '1',
  shopifyShopId: '123',
  shopCurrency: 'EUR',
  primaryMarketId: 'gid://shopify/Market/42',
  countryCodes: ['NL'],
  sourceApiVersion: '2026-07',
  observedAt: '2026-11-05T11:00:00Z',
  freshUntil: '2026-11-05T11:05:00Z',
};
const setup = (
  observed = snapshot,
  qualification: EurQualification | null = parseEurNetherlandsQualification(JSON.stringify(profile)),
) =>
  createLeanPrimaryMarketAdmission({
    scope: { shopId: 'tenant', installationGeneration: '1' },
    active: async () => authority,
    observe: async () => observed,
    clock: () => new Date('2026-11-05T11:01:00Z'),
    eurQualification: qualification,
    expectedRelease,
  });
test('real admission helper enables only qualified same-shop EUR/NL and keeps EUR default-off', async () => {
  assert.equal(parseEurNetherlandsQualification(undefined), null);
  await assert.rejects(() => setup(snapshot, null).assertSupported(target), /qualification/);
  await setup().assertSupported(target);
  await assert.rejects(
    () =>
      setup(
        snapshot,
        parseEurNetherlandsQualification(JSON.stringify({ ...profile, activeVersionRef: '99999' })),
      ).assertSupported(target),
    /qualification/,
  );
  await assert.rejects(
    () =>
      setup(
        snapshot,
        parseEurNetherlandsQualification(JSON.stringify({ ...profile, functionsSourceCommit: 'b'.repeat(40) })),
      ).assertSupported(target),
    /qualification/,
  );
  await assert.rejects(() => setup().assertSupported({ ...target, shopCurrency: 'USD' }), /context/);
  await assert.rejects(() => setup().assertSupported({ ...target, country: 'BE' }), /qualification/);
  await assert.rejects(() => setup().assertSupported({ ...target, currency: 'GBP', shopCurrency: 'GBP' }), /context/);
});
test('qualified EUR cannot bypass independently read shop, Market, country, currency or freshness', async () => {
  for (const change of [
    { shopId: 'other' },
    { shopifyShopId: '999' },
    { installationGeneration: '2' },
    { shopCurrency: 'USD' },
    { countryCodes: ['BE'] },
    { observedAt: 'invalid' },
    { freshUntil: '2026-11-05T11:01:00Z' },
  ])
    await assert.rejects(() => setup({ ...snapshot, ...change }).assertSupported(target), /context/);
});
test('tenant authority is rechecked after provider IO and old profiles cannot authorize a new epoch', async () => {
  let reads = 0;
  const port = createLeanPrimaryMarketAdmission({
    scope: { shopId: 'tenant', installationGeneration: '1' },
    active: async () => (++reads === 1 ? authority : { ...authority, authorizationEpoch: 2 }),
    observe: async () => snapshot,
    clock: () => new Date('2026-11-05T11:01:00Z'),
    eurQualification: parseEurNetherlandsQualification(JSON.stringify(profile)),
    expectedRelease,
  });
  await assert.rejects(() => port.assertSupported(target), /authority/);
  await assert.rejects(
    () => setup().assertSupported({ ...target, tenant: { ...tenant, authorizationEpoch: 2 } }),
    /qualification/,
  );
  assert.throws(() => parseEurNetherlandsQualification('true'), /profile/);
  assert.throws(
    () => parseEurNetherlandsQualification(JSON.stringify({ ...profile, unexpected: 'enabled' })),
    /profile/,
  );
});
test('the existing USD path retains independent primary-Market admission without an EUR profile', async () => {
  await setup({ ...snapshot, shopCurrency: 'USD', countryCodes: ['US'] }, null).assertSupported({
    ...target,
    currency: 'USD',
    shopCurrency: 'USD',
    country: 'US',
  });
});
test('a country or currency the shop does not sell in is an unsupported market; drifted evidence is not (#336)', async () => {
  const unsupported = { name: 'BuyerRejectedError', code: 'UNSUPPORTED_MARKET' };
  await assert.rejects(() => setup(snapshot, null).assertSupported(target), unsupported);
  await assert.rejects(() => setup().assertSupported({ ...target, country: 'BE' }), unsupported);
  await assert.rejects(() => setup().assertSupported({ ...target, currency: 'GBP', shopCurrency: 'GBP' }), unsupported);
  await assert.rejects(() => setup({ ...snapshot, countryCodes: ['BE'] }).assertSupported(target), unsupported);
  const drifted = (error: unknown) => !(error instanceof Error && error.name === 'BuyerRejectedError');
  await assert.rejects(
    () =>
      setup(
        snapshot,
        parseEurNetherlandsQualification(JSON.stringify({ ...profile, activeVersionRef: '99999' })),
      ).assertSupported(target),
    drifted,
  );
  await assert.rejects(
    () => setup({ ...snapshot, freshUntil: '2026-11-05T11:01:00Z' }).assertSupported(target),
    drifted,
  );
});
test('EUR at a shop the qualification profile does not cover is an unsupported market; epoch or release drift is not', async () => {
  const unsupported = { name: 'BuyerRejectedError', code: 'UNSUPPORTED_MARKET' };
  const withProfile = (change: Record<string, unknown>) =>
    setup(snapshot, parseEurNetherlandsQualification(JSON.stringify({ ...profile, ...change })));
  await assert.rejects(() => withProfile({ shopId: 'another-tenant' }).assertSupported(target), unsupported);
  await assert.rejects(
    () => withProfile({ shopifyShopGid: 'gid://shopify/Shop/999' }).assertSupported(target),
    unsupported,
  );
  const drifted = (error: unknown) => error instanceof Error && error.name !== 'BuyerRejectedError';
  await assert.rejects(() => withProfile({ authorizationEpoch: 2 }).assertSupported(target), drifted);
  await assert.rejects(() => withProfile({ functionsSourceCommit: 'b'.repeat(40) }).assertSupported(target), drifted);
  await assert.rejects(
    () => withProfile({ primaryMarketGid: 'gid://shopify/Market/99' }).assertSupported(target),
    drifted,
  );
});

test('legacy EUR distinguishes a secondary storefront Market from drift in the qualified primary Market', async () => {
  await assert.rejects(() => setup().assertSupported({ ...target, marketId: '99' }), {
    name: 'BuyerRejectedError',
    code: 'UNSUPPORTED_MARKET',
  });
  await assert.rejects(
    () => setup({ ...snapshot, primaryMarketId: 'gid://shopify/Market/99' }).assertSupported(target),
    /EUR Netherlands qualification unavailable/,
  );
});

// Release-level EUR qualification (owner decision D4, 16 Nov 2026): any EUR shop, eurozone buyers.
const v2 = {
  activeVersionRef: expectedRelease.activeVersionRef,
  functionsSourceCommit: expectedRelease.functionsSourceCommit,
  version: 'eur-qualification-v2',
  countries: [...EUROZONE_COUNTRIES],
  qualifiedAt: '2026-11-05T10:00:00Z',
  evidenceRef: 'qualification/eur-release-reviewed',
};
const setupV2 = (observed = snapshot, change: Record<string, unknown> = {}) =>
  setup(observed, parseEurQualification(JSON.stringify({ ...v2, ...change })));
const unsupportedMarket = { name: 'BuyerRejectedError', code: 'UNSUPPORTED_MARKET' };
const outage = (error: unknown) => error instanceof Error && error.name !== 'BuyerRejectedError';

const staging5 = resolveRuntimeReleaseProfile('staging-insignia-staging-5-6a32f870');
const staging5V2 = {
  version: 'eur-qualification-v2',
  activeVersionRef: '1289858547713',
  functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
  countries: [
    'AT',
    'BE',
    'HR',
    'CY',
    'EE',
    'FI',
    'FR',
    'DE',
    'GR',
    'IE',
    'IT',
    'LV',
    'LT',
    'LU',
    'MT',
    'NL',
    'PT',
    'SK',
    'SI',
    'ES',
  ],
  qualifiedAt: '2026-12-10T20:04:41Z',
  evidenceRef: 'staging-insignia-staging-5-eur-nl-checkout-20261210',
};
const stagingTenant = {
  ...tenant,
  shopId: 'f750a99a-ae30-43b6-94d8-ed4d40cf7d27',
  shopifyShopGid: 'gid://shopify/Shop/105755738489',
};
const provisional = {
  ...profile,
  ...stagingTenant,
  activeVersionRef: '1289858547713',
  functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
  qualifiedAt: '2026-11-05T10:15:00Z',
  expiresAt: '2026-11-05T11:00:00Z',
};
const stagingTarget = { ...target, tenant: stagingTenant };
const stagingSnapshot: PrimaryMarketSnapshot = {
  ...snapshot,
  shopId: stagingTenant.shopId,
  shopifyShopId: '105755738489',
  observedAt: '2026-11-05T10:59:00Z',
  freshUntil: '2026-11-05T11:04:00Z',
};
const stagingAdmission = (
  clock: () => Date,
  change: Record<string, unknown> = {},
  observe = async () => stagingSnapshot,
) =>
  createLeanPrimaryMarketAdmission({
    scope: stagingTenant,
    active: async () => ({ ...authority, ...stagingTenant, shopifyShopId: stagingSnapshot.shopifyShopId }),
    observe,
    clock,
    eurQualification: parseEurQualification(JSON.stringify({ ...provisional, ...change })),
    expectedRelease: staging5,
  });

test('Staging 5 v2 admits the exact reviewed release record', () => {
  const { evidenceRef, ...release } = staging5V2;
  assert.deepEqual(parseEurQualification(JSON.stringify(staging5V2)), staging5V2);
  assert.deepEqual(parseEurQualification(JSON.stringify({ evidenceRef, ...release }, null, 2)), staging5V2);
  assert.throws(() => parseEurQualification(JSON.stringify(release)), /Invalid EUR qualification profile/);
  assert.throws(
    () => parseEurQualification(JSON.stringify({ ...staging5V2, expiresAt: provisional.expiresAt })),
    /Invalid EUR qualification profile/,
  );
});

test('Staging 5 v2 rejects a different Function, country scope or evidence record', () => {
  for (const change of [
    { functionsSourceCommit: 'b'.repeat(40) },
    { countries: ['NL'] },
    { countries: [...staging5V2.countries, 'BG'] },
    { qualifiedAt: '2026-12-10T20:04:42Z' },
    { evidenceRef: 'staging-insignia-staging-5-eur-nl-other' },
  ]) {
    assert.equal(parseEurQualification(JSON.stringify({ ...staging5V2, ...change })), null);
  }
});

test('the Staging 6 rebind keeps the Staging 5 record except its version and admits EUR only under Staging 6', async () => {
  const staging6 = resolveRuntimeReleaseProfile('staging-insignia-staging-6-3280e251');
  const rebind = { ...staging5V2, activeVersionRef: staging6.activeVersionRef };
  assert.equal(staging6.functionsSourceCommit, staging5V2.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const fresh = { ...stagingSnapshot, observedAt: '2026-12-13T11:59:00Z', freshUntil: '2026-12-13T12:04:00Z' };
  const admit = (record: typeof staging5V2, expectedRelease: typeof staging6 | typeof staging5) =>
    createLeanPrimaryMarketAdmission({
      scope: stagingTenant,
      active: async () => ({ ...authority, ...stagingTenant, shopifyShopId: fresh.shopifyShopId }),
      observe: async () => fresh,
      clock: () => new Date('2026-12-13T12:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease,
    }).assertSupported(stagingTarget);
  await admit(rebind, staging6);
  // The admission alone fails closed as an outage whichever side lags (record or profile). In the composed
  // runtime (production.ts) these two Staging 5 pairings never reach it: a Staging 5 record under another profile,
  // or another record under the Staging 5 profile, is dropped first, so the buyer gets a refusal
  // (422 UNSUPPORTED_MARKET, reason EUR_PROFILE_UNAVAILABLE) rather than an outage.
  await assert.rejects(() => admit(staging5V2, staging6), outage);
  await assert.rejects(() => admit(rebind, staging5), outage);
});

test('the Staging 7 rebind keeps the Staging 6 record except its version and admits EUR only under Staging 7', async () => {
  const staging6 = resolveRuntimeReleaseProfile('staging-insignia-staging-6-3280e251');
  const staging7 = resolveRuntimeReleaseProfile('staging-insignia-staging-7-b9374691');
  // The Staging 6 record as deployed on 13 December 2026 (infra #61), and its rebind to Staging 7.
  const staging6V2 = { ...staging5V2, activeVersionRef: staging6.activeVersionRef };
  const rebind = { ...staging6V2, activeVersionRef: staging7.activeVersionRef };
  assert.equal(staging7.functionsSourceCommit, staging6V2.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const fresh = { ...stagingSnapshot, observedAt: '2026-12-13T14:59:00Z', freshUntil: '2026-12-13T15:04:00Z' };
  const admit = (record: typeof staging6V2, expectedRelease: typeof staging7 | typeof staging6) =>
    createLeanPrimaryMarketAdmission({
      scope: stagingTenant,
      active: async () => ({ ...authority, ...stagingTenant, shopifyShopId: fresh.shopifyShopId }),
      observe: async () => fresh,
      clock: () => new Date('2026-12-13T15:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease,
    }).assertSupported(stagingTarget);
  await admit(rebind, staging7);
  await admit(staging6V2, staging6);
  // Neither record is the digest-pinned Staging 5 one, so a lagging record or profile is an outage, not a refusal.
  await assert.rejects(() => admit(staging6V2, staging7), outage);
  await assert.rejects(() => admit(rebind, staging6), outage);
});

test('the Staging 8 rebind moves the version and Function source together and admits EUR only under Staging 8', async () => {
  const staging7 = resolveRuntimeReleaseProfile('staging-insignia-staging-7-b9374691');
  const staging8 = resolveRuntimeReleaseProfile('staging-insignia-staging-8-959c9972');
  // The Staging 7 record as deployed on 13 December 2026 (infra #63), and its planned rebind to Staging 8. Staging 8
  // runs new Functions (959c9972, API 2026-10), so both release fields move; qualifiedAt and evidenceRef stay.
  const staging7V2 = { ...staging5V2, activeVersionRef: staging7.activeVersionRef };
  const rebind = {
    ...staging7V2,
    activeVersionRef: staging8.activeVersionRef,
    functionsSourceCommit: staging8.functionsSourceCommit,
  };
  assert.notEqual(staging8.functionsSourceCommit, staging7.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const digest = (record: typeof staging7V2) =>
    createHash('sha256')
      .update(JSON.stringify(parseEurQualification(JSON.stringify(record))))
      .digest('hex');
  assert.equal(digest(staging7V2), '8791e78e6430e92a1855d6cea8e927ec2735e60178d2627549bb613dfe4cb490');
  assert.equal(digest(rebind), '0887e8268f1f6f2535d7169619883d430ef1b14660f6e9270b165f0546177a37');
  const fresh = { ...stagingSnapshot, observedAt: '2026-12-14T15:59:00Z', freshUntil: '2026-12-14T16:04:00Z' };
  const admit = (record: typeof staging7V2, expectedRelease: typeof staging8 | typeof staging7) =>
    createLeanPrimaryMarketAdmission({
      scope: stagingTenant,
      active: async () => ({ ...authority, ...stagingTenant, shopifyShopId: fresh.shopifyShopId }),
      observe: async () => fresh,
      clock: () => new Date('2026-12-14T16:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease,
    }).assertSupported(stagingTarget);
  await admit(rebind, staging8);
  await admit(staging7V2, staging7);
  // A lagging record or profile is an outage, and so is a rebind that moves only the version.
  await assert.rejects(() => admit(staging7V2, staging8), outage);
  await assert.rejects(() => admit(rebind, staging7), outage);
  await assert.rejects(() => admit({ ...staging7V2, activeVersionRef: staging8.activeVersionRef }, staging8), outage);
});

for (const [previousName, nextName, previousDigest, nextDigest] of [
  [
    'staging-insignia-staging-9-3b5f199e',
    'staging-insignia-staging-10-bc27d511',
    '09b10513edfdc5eeed8ef3d03ae2b419b8147a5ec762ee53f7ac3434ccef7a7c',
    '3efdf5c4a9ac2d484b2d0d74e2ce8bf06493659d1739884ac68591fd59a6012b',
  ],
  [
    'staging-insignia-staging-10-bc27d511',
    'staging-insignia-staging-11-f6b20fe9',
    '3efdf5c4a9ac2d484b2d0d74e2ce8bf06493659d1739884ac68591fd59a6012b',
    '53b28fd191fc3eeb354f15e3fc66995cc52821162544efa8b33dbd8d727f628d',
  ],
  [
    'staging-insignia-staging-11-f6b20fe9',
    'staging-insignia-staging-12-4b9fb6c7',
    '53b28fd191fc3eeb354f15e3fc66995cc52821162544efa8b33dbd8d727f628d',
    '5db6b8eb7d02fe1494d3acfa8e305807de645c0984108b785cb79304d4734776',
  ],
] as const) {
  test(`${nextName} admits EUR with the version-only rebind of the previous release record`, async () => {
    const previous = resolveRuntimeReleaseProfile(previousName);
    const next = resolveRuntimeReleaseProfile(nextName);
    const previousRecord = {
      ...staging5V2,
      activeVersionRef: previous.activeVersionRef,
      functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    };
    const rebound = { ...previousRecord, activeVersionRef: next.activeVersionRef };
    assert.equal(next.functionsSourceCommit, previousRecord.functionsSourceCommit);
    assert.deepEqual(parseEurQualification(JSON.stringify(rebound)), rebound);
    const digest = (record: typeof previousRecord) =>
      createHash('sha256')
        .update(JSON.stringify(parseEurQualification(JSON.stringify(record))))
        .digest('hex');
    assert.equal(digest(previousRecord), previousDigest);
    assert.equal(digest(rebound), nextDigest);
    const fresh = { ...stagingSnapshot, observedAt: '2026-12-16T17:59:00Z', freshUntil: '2026-12-16T18:04:00Z' };
    const admit = (record: typeof previousRecord, expectedRelease: typeof previous | typeof next) =>
      createLeanPrimaryMarketAdmission({
        scope: stagingTenant,
        active: async () => ({ ...authority, ...stagingTenant, shopifyShopId: fresh.shopifyShopId }),
        observe: async () => fresh,
        clock: () => new Date('2026-12-16T18:00:00Z'),
        eurQualification: parseEurQualification(JSON.stringify(record)),
        expectedRelease,
      }).assertSupported(stagingTarget);
    await admit(previousRecord, previous);
    await admit(rebound, next);
    await assert.rejects(() => admit(previousRecord, next), outage);
    await assert.rejects(() => admit(rebound, previous), outage);
  });
}

test('the Staging 9 rebind keeps the Staging 8 record except its version and admits EUR only under Staging 9', async () => {
  const staging8 = resolveRuntimeReleaseProfile('staging-insignia-staging-8-959c9972');
  const staging9 = resolveRuntimeReleaseProfile('staging-insignia-staging-9-3b5f199e');
  // The Staging 8 record as deployed on 14 December 2026 (infra #65), and its planned rebind to Staging 9. Staging 9
  // changes only the theme extension, so only activeVersionRef moves.
  const staging8V2 = {
    ...staging5V2,
    activeVersionRef: staging8.activeVersionRef,
    functionsSourceCommit: staging8.functionsSourceCommit,
  };
  const rebind = { ...staging8V2, activeVersionRef: staging9.activeVersionRef };
  assert.equal(staging9.functionsSourceCommit, staging8V2.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const digest = (record: typeof staging8V2) =>
    createHash('sha256')
      .update(JSON.stringify(parseEurQualification(JSON.stringify(record))))
      .digest('hex');
  assert.equal(digest(staging8V2), '0887e8268f1f6f2535d7169619883d430ef1b14660f6e9270b165f0546177a37');
  assert.equal(digest(rebind), '09b10513edfdc5eeed8ef3d03ae2b419b8147a5ec762ee53f7ac3434ccef7a7c');
  const fresh = { ...stagingSnapshot, observedAt: '2026-12-15T09:59:00Z', freshUntil: '2026-12-15T10:04:00Z' };
  const admit = (record: typeof staging8V2, expectedRelease: typeof staging9 | typeof staging8) =>
    createLeanPrimaryMarketAdmission({
      scope: stagingTenant,
      active: async () => ({ ...authority, ...stagingTenant, shopifyShopId: fresh.shopifyShopId }),
      observe: async () => fresh,
      clock: () => new Date('2026-12-15T10:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease,
    }).assertSupported(stagingTarget);
  await admit(rebind, staging9);
  await admit(staging8V2, staging8);
  // A lagging record or profile is an outage.
  await assert.rejects(() => admit(staging8V2, staging9), outage);
  await assert.rejects(() => admit(rebind, staging8), outage);
});

for (const [previousName, nextName, previousDigest, nextDigest] of [
  [
    'prod-staging9-3b5f199e-20261214',
    'prod-staging10-bc27d511-20261215',
    'a25fee8c8270af58fc2202cd4eb03712442ffe417177f598e5e708d6f0d3abe5',
    '55d03aef834c080b7d2f90abcb4e3ffff0f0f270b2b47f4f8bce61ba12d8e9c5',
  ],
  [
    'prod-staging10-bc27d511-20261215',
    'prod-staging11-f6b20fe9-20261216',
    '55d03aef834c080b7d2f90abcb4e3ffff0f0f270b2b47f4f8bce61ba12d8e9c5',
    'c8ffd6bf69bffff5773d1a44332a49c4a7d6b27eaada87dd2aeea916bc5075d4',
  ],
  [
    'prod-staging11-f6b20fe9-20261216',
    'prod-staging12-4b9fb6c7-20261219',
    'c8ffd6bf69bffff5773d1a44332a49c4a7d6b27eaada87dd2aeea916bc5075d4',
    '87c7152b63f518ca5b2155577f8d8f2d381a3b3454458bcfccad7288a80f166f',
  ],
] as const) {
  test(`${nextName} admits EUR with the version-only rebind of the previous release record`, async () => {
    const previous = resolveRuntimeReleaseProfile(previousName);
    const next = resolveRuntimeReleaseProfile(nextName);
    const productionV2 = {
      ...staging5V2,
      activeVersionRef: previous.activeVersionRef,
      functionsSourceCommit: previous.functionsSourceCommit,
      qualifiedAt: '2026-12-11T11:24:52Z',
      evidenceRef: 'production-1291182505985-nl-checkout-20261211',
    };
    const rebind = { ...productionV2, activeVersionRef: next.activeVersionRef };
    assert.equal(next.functionsSourceCommit, productionV2.functionsSourceCommit);
    assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
    const digest = (record: typeof productionV2) =>
      createHash('sha256')
        .update(JSON.stringify(parseEurQualification(JSON.stringify(record))))
        .digest('hex');
    assert.equal(digest(productionV2), previousDigest);
    assert.equal(digest(rebind), nextDigest);
    const fresh = { ...snapshot, observedAt: '2026-12-16T19:24:00Z', freshUntil: '2026-12-16T19:29:00Z' };
    const admit = (record: typeof productionV2, release: typeof next | typeof previous) =>
      createLeanPrimaryMarketAdmission({
        scope: { shopId: 'tenant', installationGeneration: '1' },
        active: async () => authority,
        observe: async () => fresh,
        clock: () => new Date('2026-12-16T19:27:00Z'),
        eurQualification: parseEurQualification(JSON.stringify(record)),
        expectedRelease: release,
      }).assertSupported(target);
    await admit(rebind, next);
    await admit(productionV2, previous);
    await assert.rejects(() => admit(productionV2, next), outage);
    await assert.rejects(() => admit(rebind, previous), outage);
  });
}

test('the production Staging 9 rebind keeps the production record except its version and admits EUR only under it', async () => {
  const previous = resolveRuntimeReleaseProfile('prod-staging8-959c9972-20261214');
  const next = resolveRuntimeReleaseProfile('prod-staging9-3b5f199e-20261214');
  // The production record as deployed on 14 December 2026 (infra #66), and its planned rebind to the Staging 9
  // version. Only the theme extension changes, so only activeVersionRef moves; qualifiedAt and evidenceRef stay.
  const productionV2 = {
    ...staging5V2,
    activeVersionRef: previous.activeVersionRef,
    functionsSourceCommit: previous.functionsSourceCommit,
    qualifiedAt: '2026-12-11T11:24:52Z',
    evidenceRef: 'production-1291182505985-nl-checkout-20261211',
  };
  const rebind = { ...productionV2, activeVersionRef: next.activeVersionRef };
  assert.equal(next.functionsSourceCommit, productionV2.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const digest = (record: typeof productionV2) =>
    createHash('sha256')
      .update(JSON.stringify(parseEurQualification(JSON.stringify(record))))
      .digest('hex');
  assert.equal(digest(productionV2), '7038087bf83f772dedab90a2380b9a5fa57badfe43bc333e13e79fe293c4bebb');
  assert.equal(digest(rebind), 'a25fee8c8270af58fc2202cd4eb03712442ffe417177f598e5e708d6f0d3abe5');
  const fresh = { ...snapshot, observedAt: '2026-12-15T09:59:00Z', freshUntil: '2026-12-15T10:04:00Z' };
  const admit = (record: typeof productionV2, release: typeof next | typeof previous) =>
    createLeanPrimaryMarketAdmission({
      scope: { shopId: 'tenant', installationGeneration: '1' },
      active: async () => authority,
      observe: async () => fresh,
      clock: () => new Date('2026-12-15T10:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease: release,
    }).assertSupported(target);
  await admit(rebind, next);
  await admit(productionV2, previous);
  // A lagging record or profile is an outage, not a refusal.
  await assert.rejects(() => admit(productionV2, next), outage);
  await assert.rejects(() => admit(rebind, previous), outage);
});

test('the production Staging 8 rebind moves the version and Function source together and admits EUR only under it', async () => {
  const previous = resolveRuntimeReleaseProfile('prod-staging7-b9374691-20261213');
  const next = resolveRuntimeReleaseProfile('prod-staging8-959c9972-20261214');
  // The production record as deployed on 13 December 2026 (infra #64), and its rebind to the Staging 8 version by owner
  // decision on 14 December 2026: new Functions (959c9972, API 2026-10), so both release fields move; countries,
  // qualifiedAt and evidenceRef stay.
  const productionV2 = {
    ...staging5V2,
    activeVersionRef: previous.activeVersionRef,
    qualifiedAt: '2026-12-11T11:24:52Z',
    evidenceRef: 'production-1291182505985-nl-checkout-20261211',
  };
  const rebind = {
    ...productionV2,
    activeVersionRef: next.activeVersionRef,
    functionsSourceCommit: next.functionsSourceCommit,
  };
  assert.notEqual(next.functionsSourceCommit, previous.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const digest = (record: typeof productionV2) =>
    createHash('sha256')
      .update(JSON.stringify(parseEurQualification(JSON.stringify(record))))
      .digest('hex');
  assert.equal(digest(productionV2), '03815631fce83c27521cd760d73012a9e97a410f8491aa9d6f2cc0788d002768');
  assert.equal(digest(rebind), '7038087bf83f772dedab90a2380b9a5fa57badfe43bc333e13e79fe293c4bebb');
  const fresh = { ...snapshot, observedAt: '2026-12-14T16:59:00Z', freshUntil: '2026-12-14T17:04:00Z' };
  const admit = (record: typeof productionV2, release: typeof next | typeof previous) =>
    createLeanPrimaryMarketAdmission({
      scope: { shopId: 'tenant', installationGeneration: '1' },
      active: async () => authority,
      observe: async () => fresh,
      clock: () => new Date('2026-12-14T17:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease: release,
    }).assertSupported(target);
  await admit(rebind, next);
  await admit(productionV2, previous);
  // A lagging record or profile is an outage, and so is a rebind that moves only the version.
  await assert.rejects(() => admit(productionV2, next), outage);
  await assert.rejects(() => admit(rebind, previous), outage);
  await assert.rejects(() => admit({ ...productionV2, activeVersionRef: next.activeVersionRef }, next), outage);
});

test('the production Staging 7 rebind keeps the production record except its version and admits EUR only under it', async () => {
  const previous = resolveRuntimeReleaseProfile('prod-staging6-3280e251-20261213');
  const next = resolveRuntimeReleaseProfile('prod-staging7-b9374691-20261213');
  // The production record as deployed on 13 December 2026 (infra #62), and its planned rebind to the Staging 7 version.
  const productionV2 = {
    ...staging5V2,
    activeVersionRef: previous.activeVersionRef,
    qualifiedAt: '2026-12-11T11:24:52Z',
    evidenceRef: 'production-1291182505985-nl-checkout-20261211',
  };
  const rebind = { ...productionV2, activeVersionRef: next.activeVersionRef };
  assert.equal(next.functionsSourceCommit, productionV2.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const fresh = { ...snapshot, observedAt: '2026-12-13T14:59:00Z', freshUntil: '2026-12-13T15:04:00Z' };
  const admit = (record: typeof productionV2, release: typeof next | typeof previous) =>
    createLeanPrimaryMarketAdmission({
      scope: { shopId: 'tenant', installationGeneration: '1' },
      active: async () => authority,
      observe: async () => fresh,
      clock: () => new Date('2026-12-13T15:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease: release,
    }).assertSupported(target);
  await admit(rebind, next);
  await admit(productionV2, previous);
  // Production profiles take the record as configured, so a lagging record or profile is an outage, not a refusal.
  await assert.rejects(() => admit(productionV2, next), outage);
  await assert.rejects(() => admit(rebind, previous), outage);
});

test('the production Staging 6 rebind keeps the production record except its version and admits EUR only under it', async () => {
  const previous = resolveRuntimeReleaseProfile('prod-staging5-33e9328b-20261211');
  const next = resolveRuntimeReleaseProfile('prod-staging6-3280e251-20261213');
  // The production record as deployed on 11 December 2026, and its planned rebind to the Staging 6 version.
  const productionV2 = {
    ...staging5V2,
    activeVersionRef: previous.activeVersionRef,
    qualifiedAt: '2026-12-11T11:24:52Z',
    evidenceRef: 'production-1291182505985-nl-checkout-20261211',
  };
  const rebind = { ...productionV2, activeVersionRef: next.activeVersionRef };
  assert.equal(next.functionsSourceCommit, productionV2.functionsSourceCommit);
  assert.deepEqual(parseEurQualification(JSON.stringify(rebind)), rebind);
  const fresh = { ...snapshot, observedAt: '2026-12-13T11:59:00Z', freshUntil: '2026-12-13T12:04:00Z' };
  const admit = (record: typeof productionV2, release: typeof next | typeof previous) =>
    createLeanPrimaryMarketAdmission({
      scope: { shopId: 'tenant', installationGeneration: '1' },
      active: async () => authority,
      observe: async () => fresh,
      clock: () => new Date('2026-12-13T12:00:00Z'),
      eurQualification: parseEurQualification(JSON.stringify(record)),
      expectedRelease: release,
    }).assertSupported(target);
  await admit(rebind, next);
  await admit(productionV2, previous);
  // Production profiles take the record as configured, so a lagging record or profile is an outage, not a refusal.
  await assert.rejects(() => admit(productionV2, next), outage);
  await assert.rejects(() => admit(rebind, previous), outage);
});

test('Staging 5 provisional EUR opens at its UTC start and closes at its exact deadline, including after reload', async () => {
  let at = new Date(provisional.qualifiedAt);
  const clock = () => at;
  await stagingAdmission(clock, {}, async () => ({
    ...stagingSnapshot,
    observedAt: provisional.qualifiedAt,
    freshUntil: '2026-11-05T10:20:00Z',
  })).assertSupported(stagingTarget);
  at = new Date('2026-11-05T10:59:59.999Z');
  const admission = stagingAdmission(clock);
  await admission.assertSupported(stagingTarget);
  at = new Date(provisional.expiresAt);
  await assert.rejects(() => admission.assertSupported(stagingTarget), unsupportedMarket);
  at = new Date(+at + 1);
  await assert.rejects(() => stagingAdmission(clock).assertSupported(stagingTarget), unsupportedMarket);
  // A read already in flight has to recheck the wall clock on return.
  at = new Date('2026-11-05T10:59:59.999Z');
  const inFlight = stagingAdmission(clock, {}, async () => {
    at = new Date(provisional.expiresAt);
    return stagingSnapshot;
  });
  await assert.rejects(() => inFlight.assertSupported(stagingTarget), unsupportedMarket);
});

test('a retained or mis-scoped Staging 5 v1 value cannot open EUR', async () => {
  const clock = () => new Date('2026-11-05T10:59:59.999Z');
  for (const change of [
    { expiresAt: undefined },
    { expiresAt: '2026-11-05T11:00:00+00:00' },
    { expiresAt: '2026-11-31T11:00:00Z' },
    { expiresAt: '2026-11-05T11:00:00.001Z' },
    { expiresAt: '2026-11-05T10:15:00Z' },
    { qualifiedAt: '2026-11-05T11:00:00Z', expiresAt: '2026-11-05T11:01:00Z' },
    { shopId: 'other' },
    { shopifyShopGid: 'gid://shopify/Shop/999' },
  ]) {
    await assert.rejects(() => stagingAdmission(clock, change).assertSupported(stagingTarget), /qualification/);
  }
  for (const change of [{ shopId: 'other' }, { shopifyShopGid: 'gid://shopify/Shop/999' }]) {
    assert.equal(parseEurQualification(JSON.stringify({ ...provisional, ...change })), null);
  }
  for (const change of [
    { functionsSourceCommit: 'b'.repeat(40) },
    { installationGeneration: '2' },
    { authorizationGeneration: '22222222-2222-4222-8222-222222222222' },
    { authorizationEpoch: 2 },
    { primaryMarketGid: 'gid://shopify/Market/99' },
  ]) {
    await assert.rejects(() => stagingAdmission(clock, change).assertSupported(stagingTarget), /qualification/);
  }
  await assert.rejects(
    () => stagingAdmission(clock).assertSupported({ ...stagingTarget, country: 'BE' }),
    unsupportedMarket,
  );
  await stagingAdmission(clock, { expiresAt: undefined }, async () => ({
    ...stagingSnapshot,
    shopCurrency: 'USD',
    countryCodes: ['US'],
  })).assertSupported({ ...stagingTarget, currency: 'USD', shopCurrency: 'USD', country: 'US' });
});

test('v2 parsing is exact: known keys, two-letter uppercase countries, non-empty, no duplicates', () => {
  assert.equal(parseEurQualification(undefined), null);
  assert.equal(parseEurQualification(''), null);
  const parsed = parseEurQualification(JSON.stringify(v2));
  assert.equal(parsed?.version, 'eur-qualification-v2');
  assert.deepEqual(parsed && 'countries' in parsed ? [...parsed.countries] : [], [...EUROZONE_COUNTRIES]);
  for (const change of [
    { countries: [] },
    { countries: ['nl'] },
    { countries: ['NLD'] },
    { countries: ['NL', 'NL'] },
    { countries: 'NL' },
    { countries: [1] },
    { activeVersionRef: 'x' },
    { functionsSourceCommit: 'abc' },
    { qualifiedAt: '2026-11-05' },
    { evidenceRef: '' },
    { expiresAt: provisional.expiresAt },
    { unexpected: true },
  ])
    assert.throws(() => parseEurQualification(JSON.stringify({ ...v2, ...change })), /profile/, JSON.stringify(change));
  const { countries: _countries, ...withoutCountries } = v2;
  assert.throws(() => parseEurQualification(JSON.stringify(withoutCountries)), /profile/);
  // v1 still parses unchanged through the same entry point.
  assert.deepEqual(
    parseEurQualification(JSON.stringify(profile)),
    parseEurNetherlandsQualification(JSON.stringify(profile)),
  );
  assert.throws(
    () => parseEurQualification(JSON.stringify({ ...profile, expiresAt: provisional.expiresAt })),
    /profile/,
  );
});

test('v2 admits any EUR shop to qualified eurozone buyers, with no shop binding', async () => {
  await setupV2().assertSupported(target);
  await setupV2({ ...snapshot, countryCodes: ['DE', 'NL'] }).assertSupported({ ...target, country: 'DE' });
  // The profile names no shop: another EUR shop is admitted by its own tenant authority and Market reads.
  const other = {
    shopId: 'other',
    shopifyShopId: '456',
    installationGeneration: '3',
    authorizationGeneration: generation,
    authorizationEpoch: 0,
  };
  await createLeanPrimaryMarketAdmission({
    scope: { shopId: 'other', installationGeneration: '3' },
    active: async () => other,
    observe: async () => ({
      ...snapshot,
      shopId: 'other',
      installationGeneration: '3',
      shopifyShopId: '456',
      countryCodes: ['FR'],
    }),
    clock: () => new Date('2026-11-05T11:01:00Z'),
    eurQualification: parseEurQualification(JSON.stringify(v2)),
    expectedRelease,
  }).assertSupported({
    ...target,
    country: 'FR',
    tenant: {
      shopId: 'other',
      shopifyShopGid: 'gid://shopify/Shop/456',
      installationGeneration: '3',
      authorizationGeneration: generation,
      authorizationEpoch: 0,
    },
  });
});

test('v2 refuses buyers outside its countries or the shop primary Market, and non-EUR shops', async () => {
  await assert.rejects(() => setupV2().assertSupported({ ...target, country: 'US' }), unsupportedMarket);
  await assert.rejects(
    () => setupV2(snapshot, { countries: ['NL'] }).assertSupported({ ...target, country: 'DE' }),
    unsupportedMarket,
  );
  // A listed country outside the shop's own primary Market is still unsupported.
  await assert.rejects(() => setupV2().assertSupported({ ...target, country: 'DE' }), unsupportedMarket);
  await assert.rejects(() => setupV2().assertSupported({ ...target, shopCurrency: 'USD' }), unsupportedMarket);
  await assert.rejects(
    () => setupV2().assertSupported({ ...target, currency: 'GBP', shopCurrency: 'GBP' }),
    unsupportedMarket,
  );
});

test('v2 bound to another release is an outage, not a refusal; independent reads still apply', async () => {
  await assert.rejects(() => setupV2(snapshot, { activeVersionRef: '99999' }).assertSupported(target), outage);
  await assert.rejects(
    () => setupV2(snapshot, { functionsSourceCommit: 'b'.repeat(40) }).assertSupported(target),
    outage,
  );
  await assert.rejects(
    () => setupV2(snapshot, { qualifiedAt: '2026-11-06T10:00:00Z' }).assertSupported(target),
    outage,
  );
  for (const change of [
    { shopCurrency: 'USD' },
    { primaryMarketId: 'gid://shopify/Market/99' },
    { freshUntil: '2026-11-05T11:01:00Z' },
  ])
    await assert.rejects(() => setupV2({ ...snapshot, ...change }).assertSupported(target), /context/);
});

test('a storefront Market other than the shop primary Market is unsupported with the same currency', async () => {
  const primary = { ...snapshot, shopCurrency: 'USD', countryCodes: ['PH', 'US'] };
  const buyer = { ...target, currency: 'USD', shopCurrency: 'USD', country: 'US' };
  await setup(primary, null).assertSupported(buyer);
  await assert.rejects(() => setup(primary, null).assertSupported({ ...buyer, marketId: '99' }), unsupportedMarket);
});

test('the USD path is unchanged under a v2 profile', async () => {
  await setupV2({ ...snapshot, shopCurrency: 'USD', countryCodes: ['US'] }).assertSupported({
    ...target,
    currency: 'USD',
    shopCurrency: 'USD',
    country: 'US',
  });
});

/** The refusal log names the failed check and the two Market IDs the check compared (numeric, when known). */
const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return (error as { market?: unknown }).market;
  }
  return assert.fail('expected a refusal');
};
test('every UNSUPPORTED_MARKET refusal names its check and only the Market IDs it knows', async () => {
  const v2setup = (observed = snapshot, change: Record<string, unknown> = {}) => setupV2(observed, change);
  assert.deepEqual(await refusal(() => setup().assertSupported({ ...target, currency: 'GBP', shopCurrency: 'GBP' })), {
    reason: 'CURRENCY_UNSUPPORTED',
    storefrontMarketId: '42',
  });
  assert.deepEqual(await refusal(() => setup().assertSupported({ ...target, shopCurrency: 'USD' })), {
    reason: 'CURRENCY_MISMATCH',
    storefrontMarketId: '42',
  });
  assert.deepEqual(await refusal(() => v2setup().assertSupported({ ...target, country: 'US' })), {
    reason: 'EUR_COUNTRY_NOT_QUALIFIED',
    storefrontMarketId: '42',
  });
  assert.deepEqual(await refusal(() => setup(snapshot, null).assertSupported(target)), {
    reason: 'EUR_PROFILE_UNAVAILABLE',
    storefrontMarketId: '42',
  });
  assert.deepEqual(await refusal(() => setup().assertSupported({ ...target, marketId: '99' })), {
    reason: 'MARKET_NOT_PRIMARY',
    storefrontMarketId: '99',
    primaryMarketId: '42',
  });
  assert.deepEqual(await refusal(() => v2setup({ ...snapshot, countryCodes: ['BE'] }).assertSupported(target)), {
    reason: 'COUNTRY_NOT_IN_PRIMARY_MARKET',
    storefrontMarketId: '42',
    primaryMarketId: '42',
  });
  // An unparseable primary Market GID is absent, never an empty string or a partial value.
  const unknown = await refusal(() =>
    v2setup({ ...snapshot, primaryMarketId: 'not-a-gid' }).assertSupported({ ...target, marketId: '99' }),
  );
  assert.deepEqual(unknown, { reason: 'MARKET_NOT_PRIMARY', storefrontMarketId: '99' });
});
