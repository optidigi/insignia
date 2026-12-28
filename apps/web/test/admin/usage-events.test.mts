import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createDurableCore } from '@insignia/database';
import type { TrackUsage } from '@insignia/observability';
import { Pool } from 'pg';
import { createMerchantPreferences } from '../../src/server/admin/preferences.ts';
import { adminActor } from './support/fixtures.mts';

process.env.PUBLICATION_LATENCY_MS = '1';
const { firstPublication } = await import('./support/publication-latency.mts');

const needsDatabase = { skip: !process.env.DATABASE_URL, timeout: 60_000 };
function recorder() {
  const events: { name: string; properties: unknown; once?: string | undefined }[] = [];
  const track: TrackUsage = (_subject, name, properties, options) =>
    void events.push({ name, properties, once: options?.once });
  return { track, events, take: () => events.splice(0).map(({ name, properties }) => [name, properties]) };
}

test(
  'a publish counts when it goes live, a refusal by its code, and a repeated request not again',
  needsDatabase,
  async () => {
    const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    const { track, events, take } = recorder();
    try {
      const f = await firstPublication(core, { track });
      f.setDenials(2);
      await f.publish('usage-refused');
      await f.publish('usage-refused');
      assert.equal(new Set(events.map(({ once }) => once)).size, 1, 'the sender drops the second report');
      assert.deepEqual(take()[0], ['publish_refused', { code: 'PLAN_FEATURE_REQUIRED' }]);
      assert.equal((await (await f.publish('usage-published')).json()).state, 'ACTIVE');
      assert.deepEqual(take(), [['product_published', {}]]);
      assert.equal((await (await f.publish('usage-published')).json()).state, 'ACTIVE');
      assert.deepEqual(take(), []);
    } finally {
      await core.close();
    }
  },
);

test('a store setting counts only what changed, and a repeated save not again', needsDatabase, async () => {
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
  const { track, take } = recorder();
  const id = randomUUID();
  const actor = adminActor({
    tenantShopId: id,
    shop: `usage-${id}.myshopify.com`,
    shopId: `gid://shopify/Shop/${BigInt(`0x${id.replaceAll('-', '').slice(0, 12)}`)}`,
    installationGeneration: '1',
    canRead: true,
    canEdit: true,
  });
  const service = createMerchantPreferences(core, track);
  try {
    await core.transactions.run((tx) =>
      core.tenants.createShop(tx, {
        shopId: id,
        shopDomain: actor.shop,
        shopifyShopId: actor.shopId.split('/').at(-1),
      }),
    );
    const { authority } = await service.read(actor);
    const save = (expectedVersion: string, dismissed: boolean, completedSteps: ('product' | 'test')[]) =>
      service.save(
        actor,
        { action: 'guidance', authority, expectedVersion, guidance: { dismissed, completedSteps } },
        `usage-guidance-${expectedVersion}`,
      );
    await save('0', false, ['product']);
    assert.deepEqual(take(), [['onboarding_step_completed', { step: 'product' }]]);
    await save('0', false, ['product']);
    assert.deepEqual(take(), [], 'the same request again');
    await save('1', true, ['product', 'test']);
    assert.deepEqual(take(), [
      ['onboarding_step_completed', { step: 'test' }],
      ['onboarding_dismissed', {}],
    ]);
  } finally {
    await core.close();
  }
});
