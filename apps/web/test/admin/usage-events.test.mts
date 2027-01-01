import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createDurableCore, type DurableCore } from '@insignia/database';
import { createUsageTracking, type TrackUsage } from '@insignia/observability';
import { Pool } from 'pg';
import { createMerchantPreferences } from '../../src/server/admin/preferences.ts';
import { adminActor } from './support/fixtures.mts';
import { until } from './support/usage-reports.mts';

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
      await until(() => events.length > 0);
      assert.deepEqual(take(), [['product_published', { first: true }]]);
      assert.equal((await (await f.publish('usage-published')).json()).state, 'ACTIVE');
      assert.deepEqual(take(), []);
    } finally {
      await core.close();
    }
  },
);

test('a publish tells how large its setup is, and neither waits for that nor fails by it', needsDatabase, async () => {
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
  const { track, events } = recorder();
  const placement = (logoLaterAllowed: boolean, sizes: number, ...methodIds: string[]) => ({
    logoLaterAllowed,
    methodIds,
    sizes: Array(sizes).fill({}),
  });
  const views = [
    {
      imageUrl: 'https://cdn.example/a.png',
      calibration: {},
      placements: [placement(false, 2, 'print'), placement(true, 1, 'print', 'stitch')],
    },
    { imageUrl: 'https://cdn.example/b.png', placements: [] },
    { imageUrl: '', calibration: {}, placements: [placement(false, 1, 'stitch')] },
  ];
  /** `getRevisionPresentation` is read last, so what the publish itself reads is the real one. */
  const withReads = (publishedBefore: DurableCore['configs']['publishedBefore']) => {
    let telling = false;
    return {
      ...core,
      configs: {
        ...core.configs,
        publishedBefore: (...read: Parameters<typeof publishedBefore>) => {
          telling = true;
          return publishedBefore(...read);
        },
        getRevisionPresentation: async (...read: [string, string]) =>
          telling
            ? ({ selectedSetup: { product: { views } } } as never)
            : core.configs.getRevisionPresentation(...read),
      },
    };
  };
  const publish = async (read: DurableCore['configs']['publishedBefore']) => {
    const f = await firstPublication(withReads(read), { track });
    assert.equal((await (await f.publish('usage-size')).json()).state, 'ACTIVE');
  };
  try {
    await publish(async () => true);
    await until(() => events.length > 0);
    assert.deepEqual(events.splice(0)[0]?.properties, {
      first: false,
      placements: 3,
      methods: 2,
      sizes: 4,
      photos: 2,
      measured: true,
      artwork_later: true,
    });
    await publish(() => new Promise(() => {}));
    await publish(() => Promise.reject(new Error('database gone')));
    assert.deepEqual(events, []);
  } finally {
    await core.close();
  }
});

function storeActor() {
  const id = randomUUID();
  return adminActor({
    tenantShopId: id,
    shop: `usage-${id}.myshopify.com`,
    shopId: `gid://shopify/Shop/${BigInt(`0x${id.replaceAll('-', '').slice(0, 12)}`)}`,
    installationGeneration: '1',
    canRead: true,
    canEdit: true,
  });
}
const createShop = (core: DurableCore, actor: ReturnType<typeof storeActor>) =>
  core.transactions.run((tx) =>
    core.tenants.createShop(tx, {
      shopId: actor.tenantShopId,
      shopDomain: actor.shop,
      shopifyShopId: actor.shopId.split('/').at(-1)!,
    }),
  );

test('a store setting counts only what changed, and a repeated save not again', needsDatabase, async () => {
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
  const { track, take } = recorder();
  const actor = storeActor();
  const service = createMerchantPreferences(core, track);
  try {
    await createShop(core, actor);
    const { authority } = await service.read(actor);
    const save = (expectedVersion: string, dismissed: boolean, completedSteps: ('product' | 'test')[]) =>
      service.save(
        actor,
        { action: 'guidance', authority, expectedVersion, guidance: { dismissed, completedSteps } },
        `usage-guidance-${expectedVersion}`,
      );
    await save('0', false, ['product']);
    assert.deepEqual(take(), []);
    await save('1', true, ['product', 'test']);
    assert.deepEqual(take(), [['onboarding_dismissed', {}]]);
    await save('1', true, ['product', 'test']);
    assert.deepEqual(take(), [], 'the same request again');

    const notify = (expectedVersion: string, customerArtworkEmail: boolean) =>
      service.save(
        actor,
        { action: 'notifications', authority, expectedVersion, notifications: { customerArtworkEmail } },
        `usage-email-${expectedVersion}`,
      );
    await notify('0', false);
    await notify('1', false);
    await notify('2', true);
    assert.deepEqual(take(), [
      ['artwork_email_setting_changed', { enabled: false }],
      ['artwork_email_setting_changed', { enabled: true }],
    ]);
    await service.save(
      actor,
      {
        action: 'wording',
        authority,
        expectedVersion: '0',
        overlays: {
          nl: { locale: 'nl', messages: { 'customer:steps.done': { message: 'Gereed' } } },
          en: { locale: 'en', messages: {} },
        },
      },
      'usage-wording-0',
    );
    assert.deepEqual(take(), [['translations_saved', { languages: 1 }]]);
  } finally {
    await core.close();
  }
});

test('off stops web and worker at once, also what waits there; on again uses the same ID', needsDatabase, async () => {
  const cores = [0, 1].map(() => createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL })));
  const web = cores[0] as DurableCore;
  const actor = storeActor();
  const shopId = actor.tenantShopId;
  try {
    await createShop(web, actor);
    /** Two processes, each with its own sender. `during` runs while their events wait for the store's identity. */
    const sentBy = async (during: () => Promise<unknown>) => {
      const sent: { event: string; properties: { store: string } }[] = [];
      let release = () => {};
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const senders = cores.map(({ storeAnalytics }) =>
        createUsageTracking({
          env: { POSTHOG_PROJECT_KEY: 'phc_test' },
          store: () => ({ ...storeAnalytics, identity: (id) => waiting.then(() => storeAnalytics.identity(id)) }),
          logger: { warn: () => assert.fail('nothing may be lost') },
          fetch: async (_url, request) => {
            const { batch } = JSON.parse(gunzipSync(request.body as unknown as Uint8Array).toString('utf8'));
            sent.push(...batch);
            return Response.json({});
          },
        }),
      );
      senders[0]?.track({ shopId, staffId: '1' }, 'setup_created', {});
      senders[1]?.track({ shopId }, 'store_uninstalled', {});
      await during();
      release();
      await Promise.all(senders.map((sender) => sender.stop(5000)));
      return sent;
    };
    const { track, take } = recorder();
    const service = createMerchantPreferences(web, track);
    const { authority } = await service.read(actor);
    const choose = (usageStatistics: boolean, expectedVersion: string) =>
      service.save(
        actor,
        { action: 'usageStatistics', authority, expectedVersion, usageStatistics },
        `usage-statistics-${expectedVersion}`,
      );
    const before = await sentBy(async () => {});
    assert.deepEqual(before.map(({ event }) => event).sort(), ['setup_created', 'store_uninstalled']);
    assert.deepEqual(await sentBy(() => choose(false, '0')), []);
    assert.deepEqual(await sentBy(async () => {}), []);
    await choose(true, '1');
    const after = await sentBy(async () => {});
    assert.deepEqual(after.map(({ event }) => event).sort(), ['setup_created', 'store_uninstalled']);
    assert.equal(new Set([...before, ...after].map(({ properties }) => properties.store)).size, 1);
    assert.deepEqual(take(), [], 'the switch itself is no event');
  } finally {
    await Promise.all(cores.map((core) => core.close()));
  }
});
