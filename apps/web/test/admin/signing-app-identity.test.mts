import assert from 'node:assert/strict';
import test from 'node:test';
import { SHOPIFY_APPS, type ShopifyAppIdentity } from '@insignia/shopify';
import { PRODUCTION, STAGING } from '../../../../scripts/release/profile-fixture.mts';
import {
  provisionSigningKey,
  qualifySigningRuntimeIdentity,
  signingApp,
} from '../../src/server/admin/signing-provision.ts';
import { fixture } from './support/signing-owner-fixture.mts';

const identity = (app: ShopifyAppIdentity) => ({
  appClientId: app.appClientId,
  appId: app.appId,
  appOrigin: app.appOrigin,
});

test('signing takes the app identity from the selected release profile', () => {
  assert.equal(signingApp(PRODUCTION.name), SHOPIFY_APPS.production);
  assert.equal(signingApp(STAGING.name), SHOPIFY_APPS.staging);
  qualifySigningRuntimeIdentity(identity(SHOPIFY_APPS.production), PRODUCTION.name);
  qualifySigningRuntimeIdentity(identity(SHOPIFY_APPS.staging), STAGING.name);
  // A server must run as the profile's own app, at that app's own origin.
  assert.throws(() => qualifySigningRuntimeIdentity(identity(SHOPIFY_APPS.production), STAGING.name));
  assert.throws(() => qualifySigningRuntimeIdentity(identity(SHOPIFY_APPS.staging), PRODUCTION.name));
  assert.throws(() =>
    qualifySigningRuntimeIdentity(
      { ...identity(SHOPIFY_APPS.staging), appOrigin: SHOPIFY_APPS.production.appOrigin },
      STAGING.name,
    ),
  );
});

test('first-key provisioning reads the release record of the profile app', async () => {
  for (const { name, app } of [PRODUCTION, STAGING]) {
    const f = await fixture();
    try {
      const reads: Parameters<typeof f.ports.core.trustedReleaseRecords.read>[0][] = [];
      f.setReleaseReader(async (request) => {
        reads.push(request);
        return null;
      });
      const result = await provisionSigningKey(f.plan, 'synthetic-token', {
        ...f.ports,
        runtimeIdentity: identity(app),
        releaseProfile: name,
      });
      // No record: the run stops before any key is created.
      assert.notEqual(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
      assert.equal(f.rows.length, 0);
      assert.ok(reads.length > 0);
      for (const read of reads) assert.equal(read.scope.appClientId, app.appClientId);
    } finally {
      await f.close();
    }
  }
});
