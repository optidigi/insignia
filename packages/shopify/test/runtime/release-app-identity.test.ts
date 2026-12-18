import { describe, expect, it } from 'vitest';
import { parseReleaseVerificationRequest } from '../../src/release-verification.js';
import {
  assertRuntimeAppIdentity,
  assertSelectedRuntimeAppIdentity,
  resolveRuntimeReleaseProfile,
  runtimeReleaseAppForVersion,
  SHOPIFY_APPS,
} from '../../src/runtime-release-profile.js';

const profile = resolveRuntimeReleaseProfile('native-qa-guidance-81434785');
const request = (appClientId: string) => ({
  requestId: '11111111-1111-4111-8111-111111111111',
  expectedActiveAppVersionRef: profile.activeVersionRef,
  deadlineMs: 1_800_000_000_000,
  binding: {
    shopId: 'tenant-1',
    installationGeneration: '1',
    appClientId,
    authorizationGeneration: '22222222-2222-4222-8222-222222222222',
    authorizationEpoch: 0,
    externalInstallationId: 'gid://shopify/AppInstallation/1',
  },
});

describe('release profile app identity', () => {
  it('binds the production profile to the production app', () => {
    expect(profile.app).toEqual(SHOPIFY_APPS.production);
    expect(runtimeReleaseAppForVersion(profile.activeVersionRef)).toBe(SHOPIFY_APPS.production);
    expect(() => runtimeReleaseAppForVersion('1')).toThrow('Reviewed runtime release version required');
  });

  it('accepts a verification request only for the profile app', () => {
    expect(
      parseReleaseVerificationRequest(request(SHOPIFY_APPS.production.appClientId), profile.activeVersionRef),
    ).toBeTruthy();
    expect(() =>
      parseReleaseVerificationRequest(request(SHOPIFY_APPS.staging.appClientId), profile.activeVersionRef),
    ).toThrow();
  });

  it('refuses a verification target that no reviewed profile names', () => {
    // An unknown version, and the NEVER_RELEASE versions without a profile. 1198938357761 and 1248762724353
    // are not listed: historical profiles name them, so this parser accepts them.
    for (const version of ['1', '1158837927937', '1199165767681'])
      expect(() =>
        parseReleaseVerificationRequest(
          { ...request(SHOPIFY_APPS.production.appClientId), expectedActiveAppVersionRef: version },
          version,
        ),
      ).toThrow('Reviewed runtime release version required');
  });

  it('refuses a deployment whose Shopify app is not the profile app', () => {
    assertRuntimeAppIdentity(profile, {
      SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
      INSIGNIA_SHOPIFY_APP_ID: SHOPIFY_APPS.production.appId,
    });
    for (const env of [
      { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId, INSIGNIA_SHOPIFY_APP_ID: SHOPIFY_APPS.staging.appId },
      { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId, INSIGNIA_SHOPIFY_APP_ID: SHOPIFY_APPS.staging.appId },
      { SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId },
      {},
    ])
      expect(() => assertRuntimeAppIdentity(profile, env)).toThrow(
        'Release profile belongs to a different Shopify app',
      );
  });

  it('binds the Insignia Staging profile to the staging app', () => {
    const staging = resolveRuntimeReleaseProfile('staging-insignia-staging-3');
    expect(staging.app).toBe(SHOPIFY_APPS.staging);
    expect(staging.activeVersionRef).toBe('1274776518657');
    expect(runtimeReleaseAppForVersion(staging.activeVersionRef)).toBe(SHOPIFY_APPS.staging);
    const stagingRequest = {
      ...request(SHOPIFY_APPS.staging.appClientId),
      expectedActiveAppVersionRef: '1274776518657',
    };
    expect(parseReleaseVerificationRequest(stagingRequest, staging.activeVersionRef)).toEqual(stagingRequest);
    expect(() =>
      parseReleaseVerificationRequest(
        { ...stagingRequest, binding: { ...stagingRequest.binding, appClientId: SHOPIFY_APPS.production.appClientId } },
        staging.activeVersionRef,
      ),
    ).toThrow();
  });

  it('checks the selected profile app at web and worker startup', () => {
    // Production's identity comes from the profile module: the secret scan forbids the literal in tests.
    const production = {
      SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
      INSIGNIA_SHOPIFY_APP_ID: SHOPIFY_APPS.production.appId,
    };
    const staging = { SHOPIFY_CLIENT_ID: '10e4569ab23b399437095bed15d68842', INSIGNIA_SHOPIFY_APP_ID: '454004244481' };
    // Production's deployment (infra apps/insignia/prod.env) and staging with its own profile start.
    assertSelectedRuntimeAppIdentity({ ...production, INSIGNIA_RELEASE_PROFILE: 'native-qa-guidance-81434785' });
    assertSelectedRuntimeAppIdentity({ ...staging, INSIGNIA_RELEASE_PROFILE: 'staging-insignia-staging-3' });
    // No selected profile (local development and tests): nothing to check.
    assertSelectedRuntimeAppIdentity({ SHOPIFY_CLIENT_ID: 'synthetic-client' });
    for (const env of [
      { ...staging, INSIGNIA_RELEASE_PROFILE: 'native-qa-guidance-81434785' },
      { ...production, INSIGNIA_RELEASE_PROFILE: 'staging-insignia-staging-3' },
      { ...staging, INSIGNIA_SHOPIFY_APP_ID: undefined, INSIGNIA_RELEASE_PROFILE: 'staging-insignia-staging-3' },
    ])
      expect(() => assertSelectedRuntimeAppIdentity(env)).toThrow('Release profile belongs to a different Shopify app');
    expect(() => assertSelectedRuntimeAppIdentity({ ...production, INSIGNIA_RELEASE_PROFILE: '' })).toThrow(
      'Reviewed runtime release profile required',
    );
  });
});
