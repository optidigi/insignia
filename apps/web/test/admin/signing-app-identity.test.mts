import assert from 'node:assert/strict';
import test from 'node:test';
import { SHOPIFY_APPS, type ShopifyAppIdentity } from '@insignia/shopify';
import { PRODUCTION, STAGING } from '../../../../scripts/release/profile-fixture.mts';
import { qualifySigningRuntimeIdentity, signingApp } from '../../src/server/admin/signing-provision.ts';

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
