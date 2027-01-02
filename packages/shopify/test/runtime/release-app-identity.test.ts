import { describe, expect, it } from 'vitest';
import {
  assertRuntimeAppIdentity,
  assertSelectedRuntimeAppIdentity,
  RUNTIME_RELEASE_PROFILES,
  SHOPIFY_APPS,
} from '../../src/runtime-release-profile.js';

const profile = RUNTIME_RELEASE_PROFILES.find(({ app }) => app === SHOPIFY_APPS.production);
if (!profile) throw new Error('No release profile for production');
describe('release profile app identity', () => {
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

  it('checks the selected profile app at web and worker startup', () => {
    // Production's identity comes from the profile module: the secret scan forbids the literal in tests.
    const production = {
      SHOPIFY_CLIENT_ID: SHOPIFY_APPS.production.appClientId,
      INSIGNIA_SHOPIFY_APP_ID: SHOPIFY_APPS.production.appId,
    };
    const stagingEnv = {
      SHOPIFY_CLIENT_ID: '10e4569ab23b399437095bed15d68842',
      INSIGNIA_SHOPIFY_APP_ID: '454004244481',
    };
    assertSelectedRuntimeAppIdentity({ ...production, INSIGNIA_RELEASE_PROFILE: profile.name });
    assertRuntimeAppIdentity({ app: SHOPIFY_APPS.staging }, stagingEnv);
    assertSelectedRuntimeAppIdentity({ SHOPIFY_CLIENT_ID: 'synthetic-client' });
    for (const env of [
      { ...stagingEnv, INSIGNIA_RELEASE_PROFILE: profile.name },
      { ...production, INSIGNIA_SHOPIFY_APP_ID: undefined, INSIGNIA_RELEASE_PROFILE: profile.name },
    ])
      expect(() => assertSelectedRuntimeAppIdentity(env)).toThrow('Release profile belongs to a different Shopify app');
    expect(() => assertSelectedRuntimeAppIdentity({ ...production, INSIGNIA_RELEASE_PROFILE: '' })).toThrow(
      'Reviewed runtime release profile required',
    );
  });
});
