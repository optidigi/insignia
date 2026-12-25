import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { buildPublicConfig, publicKeyFingerprint, publicKeyFromSeed } from '@insignia/application';
import { STORE_INSTALLATION_ID, STORE_MISMATCHES, storeBody } from '../../../packages/shopify/test/store-body.ts';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import { createProductionQuoteReadiness } from '../src/server/production-readiness.ts';
import { coreFixture, effectiveRevision, required } from './http-fixtures.mts';

type ReadinessInput = Parameters<typeof createProductionQuoteReadiness>[0];
const instant = new Date('2026-11-01T00:00:00.000Z');
const shopGid = 'gid://shopify/Shop/9';
const scope = {
  shopId: 'tenant',
  installationGeneration: '1',
  authorizationGeneration: '11111111-1111-4111-8111-111111111111',
  authorizationEpoch: 0,
};
const publicKey = publicKeyFromSeed(Buffer.alloc(32, 1));
const key = {
  ...scope,
  id: 7,
  keyId: 7,
  state: 'active' as const,
  publicKey,
  publicKeyFingerprint: publicKeyFingerprint(publicKey),
  firstDay: 20000,
  lastDay: 23000,
  privateEnvelope: null,
  wrappingKeyId: null,
};
const quote = {
  ...scope,
  acceptedDay: 20758,
  effectiveRevisions: [
    {
      configId: 'configuration',
      operationId: 'publication',
      productId: '123',
      revisionId: 'revision',
      contentHash: 'a'.repeat(64),
    },
  ],
};
/** A store that runs the release, unless a test changes it. */
function fixture(options: Pick<ReadinessInput, 'stage'> = {}) {
  const { data } = storeBody({
    shopifyShopId: shopGid,
    appId: '7',
    appKey: 'synthetic-app',
    apiVersion: PRODUCTION.functions.apiVersion,
  });
  const state = { now: instant, active: true, revoked: false, configValue: '', store: data };
  state.configValue = buildPublicConfig({ scope, keys: [key] }).value;
  const requests: string[] = [];
  /** Runs before a request is answered. */
  let answering: (operation: string) => Promise<void> = async () => {};
  const read = createProductionQuoteReadiness({
    core: coreFixture({
      tenants: {
        getActiveAuthorizationScope: async () =>
          state.active ? { ...scope, shopDomain: 'synthetic.myshopify.com', shopifyShopId: '9' } : null,
        getActiveProviderScope: async () =>
          state.active
            ? {
                ...scope,
                shopDomain: 'synthetic.myshopify.com',
                shopifyShopId: '9',
                externalInstallationId: STORE_INSTALLATION_ID,
              }
            : null,
      },
      signingKeys: {
        getActiveScope: async () => scope,
        list: async () => [{ ...key, state: state.revoked ? 'revoked' : 'active' }],
      },
      acceptedQuotes: { getEffective: async () => effectiveRevision() },
    }),
    selectedKeyId: 7,
    appId: '7',
    appClientId: 'synthetic-app',
    functions: PRODUCTION.functions,
    maxObservationAgeMs: 30000,
    clock: () => state.now,
    transport: {
      execute: async ({ operation, query }) => {
        requests.push(operation);
        await answering(operation);
        return {
          status: 200,
          body: query.includes('InsigniaReadPublicConfig')
            ? {
                data: {
                  shop: {
                    id: shopGid,
                    field: {
                      owner: { id: shopGid },
                      namespace: 'app--7',
                      key: 'insignia_public_config_v2',
                      type: 'json',
                      value: state.configValue,
                      compareDigest: '1'.repeat(64),
                    },
                  },
                },
              }
            : { data: state.store },
        };
      },
    },
    ...options,
  });
  return {
    read,
    state,
    requests,
    set answering(value: typeof answering) {
      answering = value;
    },
  };
}
function gate() {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test('a store that shows the running release may sign, after two requests that run at the same time', async () => {
  const f = fixture();
  const held = gate();
  f.answering = () => held.promise;
  const ready = f.read.assertReady({ quote });
  await setImmediate();
  assert.equal(f.requests.length, 2, 'neither waits for the other');
  held.release();
  await ready;
  assert.deepEqual(f.requests.sort(), ['function_ownership', 'read_shop']);
});

for (const [name, change, reason] of STORE_MISMATCHES)
  test(`nothing is signed for a store that shows ${name}`, async () => {
    const f = fixture();
    change(f.state.store);
    await assert.rejects(f.read.assertReady({ quote }), { name: 'StoreReleaseError', reason });
  });

test('one observation is checked again at the signing instant, without another request', async () => {
  const f = fixture();
  const observation = await f.read.observe({ quote });
  f.state.now = new Date(+instant + 30000);
  await observation.assertCurrent();
  f.state.now = new Date(+instant + 30001);
  await assert.rejects(observation.assertCurrent(), { name: 'StaleStoreObservationError' });
  f.state.now = instant;
  f.state.revoked = true;
  await assert.rejects(observation.assertCurrent());
  assert.equal(f.requests.length, 2);
});

test('the public config keeps the time it was read, also when the look at the store takes longer', async () => {
  const f = fixture();
  f.answering = async (operation) => {
    if (operation !== 'function_ownership') return;
    await setImmediate();
    f.state.now = new Date(+instant + 40000);
  };
  await assert.rejects(f.read.assertReady({ quote }), { name: 'StaleStoreObservationError' });
});

test('an observation records both reads in its own timing', async () => {
  const { proposalDiagnostics, proposalStage, proposalTiming } = await import('../src/server/buyer/diagnostics.ts');
  const f = fixture({ stage: proposalStage });
  const stages = await proposalDiagnostics(async () => {
    await f.read.observe({ quote });
    return required(proposalTiming('22222222-2222-4222-8222-222222222222', 'acceptance', 'success')).spans.map(
      (span) => span.stage,
    );
  });
  assert.deepEqual(stages.sort(), ['function-ownership', 'public-config']);
});

for (const failing of ['function_ownership', 'read_shop'])
  test(`a failed ${failing} is reported once the other read has ended`, async () => {
    const f = fixture();
    const held = gate();
    f.answering = async (operation) => {
      if (operation === failing) throw new Error('Synthetic provider failure');
      await held.promise;
    };
    let settled = false;
    const rejected = assert.rejects(f.read.observe({ quote })).then(() => {
      settled = true;
    });
    await setImmediate();
    await setImmediate();
    assert.equal(settled, false);
    held.release();
    await rejected;
  });

test('an inactive installation is refused before any request', async () => {
  const f = fixture();
  f.state.active = false;
  await assert.rejects(f.read.observe({ quote }), /authorization changed/);
  assert.equal(f.requests.length, 0);
});

test('persistent public config drift logs once it lasts five minutes, at most every five minutes, and resets on success', async () => {
  const { createPublicConfigDriftTracker } = await import('../src/server/production-readiness.ts');
  const logged: [string, number][] = [];
  const tracker = createPublicConfigDriftTracker((shopId, ms) => logged.push([shopId, ms]));
  const at = (minutes: number) => new Date(Date.parse('2026-11-12T00:00:29.000Z') + minutes * 60_000);
  tracker.observe('shop', at(0));
  tracker.observe('shop', at(4));
  assert.deepEqual(logged, []);
  tracker.observe('shop', at(5));
  tracker.observe('shop', at(7));
  tracker.observe('shop', at(10));
  assert.deepEqual(logged, [
    ['shop', 300_000],
    ['shop', 600_000],
  ]);
  tracker.clear('shop');
  tracker.observe('shop', at(11));
  assert.equal(logged.length, 2);
});
