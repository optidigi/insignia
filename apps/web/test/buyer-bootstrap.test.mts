type Dependencies = NonNullable<Parameters<typeof createBuyerBootstrap>[1]>;

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STAGING } from '../../../scripts/release/profile-fixture.mts';
import { createBuyerBootstrap } from '../src/server/buyer/bootstrap.ts';
import { createProductionBuyerServices } from '../src/server/buyer/production.ts';
import { runSigningFence } from '../src/server/buyer/signing-fence.ts';
import { buyerFixture, coreFixture, buyerEnvironment as environment, required } from './http-fixtures.mts';

function seam() {
  let allocated = 0,
    closed = 0,
    composition: Parameters<NonNullable<Dependencies['createServices']>>[0] | undefined;
  const core = coreFixture({
    tenants: {
      getActiveProviderScope: async (scope) => ({
        ...scope,
        shopDomain: 'owned.myshopify.com',
        shopifyShopId: '11',
        externalInstallationId: 'gid://shopify/AppInstallation/12',
      }),
      getActiveAuthorizationScope: async (scope) => ({
        ...scope,
        shopDomain: 'owned.myshopify.com',
        shopifyShopId: '11',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 0,
      }),
      getManagedInstallationState: async () => ({
        active: true,
        shopDomain: 'owned.myshopify.com',
        shopifyShopId: '11',
        shopId: 'tenant',
        currentGeneration: '1',
        externalInstallationId: 'gid://shopify/AppInstallation/12',
      }),
    },
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        accessToken: 'synthetic-offline-token',
        credentialVersion: '1',
        accessExpiresAt: new Date(Date.now() + 600000),
      }),
      install: async () => 'synthetic-version',
      replaceClaim: async () => 'replaced',
      releaseClaim: async () => true,
      markReauthRequired: async () => true,
      markRefusedReauthRequired: async () => 'marked',
      markAccessRejected: async () => 'stale',
    },
    close: async () => {
      closed++;
    },
  });
  const services = buyerFixture({});
  const dependencies: Dependencies = {
    createCore: (options) => {
      allocated++;
      assert.equal(options.max, 10);
      assert.equal(options.connectionTimeoutMillis, 5000);
      return core;
    },
    createServices: (input) => {
      composition = input;
      return services;
    },
  };
  return {
    dependencies,
    services,
    core,
    stats: () => ({ allocated, closed }),
    getComposition: () => composition,
  };
}
test('disabled bootstrap reads only the explicit enable flag and allocates no resources', async () => {
  const value = seam(),
    env = new Proxy(
      {},
      {
        get: (_target, key) => {
          assert.equal(key, 'INSIGNIA_M7_BUYER_ENABLED');
          return undefined;
        },
      },
    );
  assert.equal(await createBuyerBootstrap(env, value.dependencies), undefined);
  assert.deepEqual(value.stats(), { allocated: 0, closed: 0 });
});
test('missing or malformed actual resources fail before core allocation without a diagnostic fallback', async () => {
  for (const update of [
    { DATABASE_URL: undefined },
    { INSIGNIA_CREDENTIAL_KEY_BASE64: 'invalid' },
    { INSIGNIA_PARTNER_ACCESS_TOKEN: undefined },
    { INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: '{}' },
  ]) {
    const value = seam();
    assert.equal(await createBuyerBootstrap({ ...environment(), ...update }, value.dependencies), undefined);
    assert.deepEqual(value.stats(), { allocated: 0, closed: 0 });
  }
});
test('enabled bootstrap binds the existing credential lifecycle to concrete provider ports', async () => {
  const value = seam(),
    env = environment();
  assert.equal(await createBuyerBootstrap(env, value.dependencies), value.services);
  assert.equal(value.stats().allocated, 1);
  const composition = required(value.getComposition());
  assert.deepEqual(composition.entitlementPolicy, JSON.parse(env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON));
  const credential = await composition.credentials.acquire({ shopId: 'tenant', installationGeneration: '1' });
  assert(credential.kind === 'usable');
  assert.equal(credential.shopDomain, 'owned.myshopify.com');
  assert.equal(credential.kind, 'usable');
});
test('a production composition failure closes its dedicated core and exposes no provider secret', async () => {
  const value = seam();
  value.dependencies.createServices = () => {
    throw new Error('synthetic-private-secret');
  };
  assert.equal(await createBuyerBootstrap(environment(), value.dependencies), undefined);
  assert.deepEqual(value.stats(), { allocated: 1, closed: 1 });
});

test('bootstrap uses the configured Partner transport', async () => {
  const value = seam(),
    env = environment();
  let subscriptions = 0;
  value.dependencies.fetchImpl = async (url, options) => {
    subscriptions++;
    assert.equal(url, 'https://partners.shopify.com/9/api/2026-07/graphql.json');
    assert(options);
    assert.equal(new Headers(options.headers).get('x-shopify-access-token'), 'synthetic-partner-token');
    assert.equal(options.redirect, 'error');
    assert(typeof options.body === 'string');
    assert.deepEqual(JSON.parse(options.body).variables, {
      appId: 'gid://shopify/App/7',
      shopId: 'gid://shopify/Shop/11',
    });
    return new Response(JSON.stringify({ data: { activeSubscription: null } }));
  };
  await createBuyerBootstrap(env, value.dependencies);
  const ports = required(value.getComposition());
  const observed = await ports.readSubscription({
    appId: 'gid://shopify/App/7',
    shopId: 'gid://shopify/Shop/11',
    tenantShopId: 'tenant',
    installationGeneration: '1',
  });
  assert.equal(observed.active, false);
  assert.equal(subscriptions, 1);
});

test('buyer services get the selected release profile, and no server starts on a version instead of a profile name', async () => {
  const controls = seam();
  const env = { ...environment(), INSIGNIA_RELEASE_PROFILE: STAGING.name };
  assert.equal(await createBuyerBootstrap(env, controls.dependencies), controls.services);
  const input = required(controls.getComposition());
  assert.deepEqual(input.releaseProfile, STAGING);
  await input.core.close();
  const denied = seam();
  assert.equal(
    await createBuyerBootstrap(
      { ...environment(), INSIGNIA_RELEASE_PROFILE: STAGING.activeVersionRef },
      denied.dependencies,
    ),
    undefined,
  );
  assert.equal(denied.stats().allocated, 0);
});

test('a missing release profile keeps the buyer services unavailable', async () => {
  for (const change of [{ INSIGNIA_RELEASE_PROFILE: undefined }, { INSIGNIA_RELEASE_PROFILE: '' }]) {
    const { dependencies } = seam();
    dependencies.createServices = createProductionBuyerServices;
    assert.equal(await createBuyerBootstrap({ ...environment(), ...change }, dependencies), undefined);
  }
});

test('bootstrap admits an explicit recurring-only policy and rejects mixed meter or allowance configuration before allocation', async () => {
  const policy = {
    policyVersion: 'synthetic-recurring-v1',
    maxAgeMs: 30000,
    plans: [
      {
        billing: 'recurring-only',
        planHandle: 'synthetic-flat-only',
        policyId: 'synthetic-recurring',
        features: ['base'],
      },
    ],
  };
  const value = seam();
  assert.equal(
    await createBuyerBootstrap(
      { ...environment(), INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify(policy) },
      value.dependencies,
    ),
    value.services,
  );
  assert.deepEqual(required(value.getComposition()).entitlementPolicy, policy);
  // #1332: a plan's number of products, name and price are settings.
  const limited = seam();
  const three = {
    ...policy,
    plans: [{ ...policy.plans[0], includedProducts: 3, name: 'Insignia Three', monthlyAmount: '9.99' }],
  };
  await createBuyerBootstrap(
    { ...environment(), INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify(three) },
    limited.dependencies,
  );
  assert.deepEqual(required(limited.getComposition()).entitlementPolicy, three);
  for (const fields of [
    { includedProducts: 0 },
    { includedProducts: 3, features: ['m5.one-product'] },
    { usageHandle: 'meter' },
    { includedUsage: 100 },
    { billing: 'unknown' },
    { shopId: 'gid://shopify/Shop/11' },
  ]) {
    const rejected = seam();
    const invalid = { ...policy, plans: [{ ...policy.plans[0], ...fields }] };
    assert.equal(
      await createBuyerBootstrap(
        { ...environment(), INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify(invalid) },
        rejected.dependencies,
      ),
      undefined,
    );
    assert.deepEqual(rejected.stats(), { allocated: 0, closed: 0 });
  }
});

test('Lean buyer rejects a hybrid commercial policy before allocating runtime resources', async () => {
  const value = seam();
  const env = environment();
  const policy = JSON.parse(env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON);
  delete policy.plans[0].billing;
  policy.plans[0].usageHandle = 'synthetic-usage';
  policy.plans[0].includedUsage = 100;
  env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON = JSON.stringify(policy);
  assert.equal(await createBuyerBootstrap(env, value.dependencies), undefined);
  assert.deepEqual(value.stats(), { allocated: 0, closed: 0 });
});

test('buyer bootstrap accepts bounded formatted JSON configuration used by the deployed merchant policy', async () => {
  const value = seam();
  const env = environment();
  const policy = JSON.parse(env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON);
  env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON = `\n${JSON.stringify(policy, null, 2)}\n`;
  assert.equal(await createBuyerBootstrap(env, value.dependencies), value.services);
  assert.deepEqual(required(value.getComposition()).entitlementPolicy, policy);
  for (const invalid of ['\n', '\nnot-json\n', '[{}]', ' '.repeat(16385)]) {
    const denied = seam();
    assert.equal(
      await createBuyerBootstrap({ ...env, INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: invalid }, denied.dependencies),
      undefined,
    );
    assert.deepEqual(denied.stats(), { allocated: 0, closed: 0 });
  }
});

test('bootstrap reuses one Partner subscription read per shop for 60 s', async () => {
  const value = seam();
  let now = new Date('2026-11-10T00:00:00.000Z'),
    subscriptions = 0;
  value.dependencies.clock = () => now;
  value.dependencies.fetchImpl = async () => {
    subscriptions++;
    return new Response(JSON.stringify({ data: { activeSubscription: null } }));
  };
  await createBuyerBootstrap(environment(), value.dependencies);
  const input = required(value.getComposition());
  const target = {
    appId: 'gid://shopify/App/7',
    shopId: 'gid://shopify/Shop/11',
    tenantShopId: 'tenant',
    installationGeneration: '1',
  };
  await input.readSubscription(target);
  await input.readSubscription(target);
  assert.equal(subscriptions, 1);
  now = new Date(+now + 60000);
  await input.readSubscription(target);
  assert.equal(subscriptions, 2);
  await input.core.close();
});

test('bootstrap provider transports refuse to dispatch inside a signing fence (#390)', async () => {
  const value = seam();
  let requests = 0;
  value.dependencies.fetchImpl = async () => {
    requests++;
    return new Response(JSON.stringify({ data: { activeSubscription: null } }));
  };
  await createBuyerBootstrap(environment(), value.dependencies);
  const input = required(value.getComposition());
  const target = {
    appId: 'gid://shopify/App/7',
    shopId: 'gid://shopify/Shop/11',
    tenantShopId: 'tenant',
    installationGeneration: '1',
  };
  await assert.rejects(runSigningFence(() => input.readSubscription(target)));
  assert.equal(requests, 0);
  // Nothing is cached from the refused read: outside the fence the same read dispatches.
  assert.equal((await input.readSubscription(target)).active, false);
  assert.equal(requests, 1);
  await input.core.close();
});
