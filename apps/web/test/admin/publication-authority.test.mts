import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STORE_INSTALLATION_ID, STORE_MISMATCHES, storeBody } from '../../../../packages/shopify/test/store-body.ts';
import { PRODUCTION } from '../../../../scripts/release/profile-fixture.mts';
import type { AdminActor } from '../../src/server/admin/contracts.ts';
import {
  createPublicationAuthority,
  createStoreObserver,
  PUBLICATION_STEP_RELEASE_LEAD_MS,
} from '../../src/server/admin/publication-authority.ts';
import { adminActor } from './support/fixtures.mts';

const START = Date.parse('2026-12-25T12:00:00Z');
const { appId, appClientId } = PRODUCTION.app;
/** The authority over the real store query; only Shopify's answer is a double. */
function authority(t: import('node:test').TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const actor: AdminActor = adminActor({
    shopId: 'gid://shopify/Shop/101',
    installationId: STORE_INSTALLATION_ID,
    expiresAtMs: START + 3_600_000,
  });
  const good = () =>
    storeBody({
      shopifyShopId: actor.shopId,
      appId,
      appKey: appClientId,
      apiVersion: PRODUCTION.functions.apiVersion,
    }).data;
  const shopify = { store: good(), fails: false };
  const sent = t.mock.method(globalThis, 'fetch', async () => {
    if (shopify.fails) throw new Error('Shopify is unavailable');
    return Response.json({ data: shopify.store });
  });
  const sessions = {
    active: async () => {},
    grant: () => ({ accessToken: 'synthetic', expiresAtMs: START + 3_600_000 }),
    call: (_actor: unknown, run: () => Promise<unknown>) => run(),
  } as unknown as Parameters<typeof createStoreObserver>[0]['sessions'];
  const observe = createStoreObserver({ appId, appClientId, functions: PRODUCTION.functions, sessions });
  return {
    actor,
    good,
    shopify,
    looks: () => sent.mock.callCount(),
    ...createPublicationAuthority({ sessions, observe }),
  };
}

test('one look at the store serves every publication step it outlasts, and no write after 30 seconds', async (t) => {
  // The largest step makes 15 Shopify calls of 350 ms.
  assert.ok(PUBLICATION_STEP_RELEASE_LEAD_MS >= 15 * 350);
  const a = authority(t);
  assert.equal(a.mayWrite(a.actor), false, 'nothing was verified yet');
  assert.equal(await a.verify(a.actor), true);
  t.mock.timers.tick(30_000 - PUBLICATION_STEP_RELEASE_LEAD_MS);
  assert.equal(await a.verify(a.actor), true);
  assert.equal(a.looks(), 1);
  t.mock.timers.tick(PUBLICATION_STEP_RELEASE_LEAD_MS);
  assert.equal(a.mayWrite(a.actor), true, 'the step that started then can finish');
  t.mock.timers.tick(1);
  assert.equal(a.mayWrite(a.actor), false);
  assert.equal(await a.verify(a.actor), true);
  assert.equal(a.looks(), 2);
  assert.equal(a.mayWrite({ ...a.actor }), false, 'another request looks for itself');
});

test('a store that differs from the release, or cannot be read, gets no publication step and no write', async (t) => {
  const a = authority(t);
  const refused = async (name: string) => {
    t.mock.timers.tick(30_000);
    assert.equal(await a.verify(a.actor), false, name);
    assert.equal(a.mayWrite(a.actor), false, name);
  };
  assert.equal(await a.verify(a.actor), true);
  for (const [name, change] of STORE_MISMATCHES) {
    a.shopify.store = a.good();
    change(a.shopify.store);
    await refused(name);
  }
  a.shopify.store = a.good();
  a.shopify.fails = true;
  await refused('no answer');
  a.shopify.fails = false;
  assert.equal(await a.verify(a.actor), true);
});
