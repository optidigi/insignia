import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createUsageTracking, type UsageStore } from '../dist/index.js';

type Sent = {
  event: string;
  distinct_id: string;
  uuid: string;
  timestamp: string;
  properties: Record<string, unknown>;
};
const shopId = randomUUID();
const analyticsId = randomUUID();
const staffId = '8675309';
const shopDomain = 'fancy-shirts.myshopify.com';

function setup(
  options: {
    env?: NodeJS.ProcessEnv;
    answer?: (signal?: AbortSignal) => Promise<unknown>;
    store?: Partial<UsageStore>;
  } = {},
) {
  const sent: Sent[] = [];
  const urls: string[] = [];
  const raw: string[] = [];
  const logged: unknown[] = [];
  let time = Date.parse('2026-12-28T12:00:00.000Z');
  const usage = createUsageTracking({
    env: {
      POSTHOG_PROJECT_KEY: 'phc_test',
      POSTHOG_APP_VERSION: 'abc123',
      APP_URL: 'https://app-staging.insigniacustomizer.com',
      ...options.env,
    },
    store: () => ({
      identity: async () => ({ analyticsId, secret: Buffer.alloc(32, 7), plan: 'free', shopDomain }),
      changePlan: async () => null,
      countDesigner: async () => {},
      ...options.store,
    }),
    logger: { warn: (event, details) => logged.push([event, details]) },
    now: () => time,
    fetch: async (url, request) => {
      await options.answer?.(request.signal);
      const text = gunzipSync(request.body as unknown as Uint8Array).toString('utf8');
      const { batch } = JSON.parse(text) as { batch: Sent[] };
      urls.push(url);
      raw.push(text);
      sent.push(...batch);
      return Response.json({ results: Object.fromEntries(batch.map(({ uuid }) => [uuid, { result: 'ok' }])) });
    },
  });
  return { usage, sent, urls, raw, logged, pass: (ms: number) => (time += ms) };
}

test('sends the event with the store as random ID, group and property, and nothing that identifies it', async () => {
  const { usage, sent, urls, raw, logged } = setup();
  usage.track({ shopId, staffId }, 'publish_refused', { code: 'FREE_PRODUCT_TAKEN' });
  usage.track({ shopId }, 'store_uninstalled', {});
  await usage.stop(2000);

  assert.ok(urls.every((url) => url.startsWith('https://eu.i.posthog.com/')));
  const [refused, uninstalled] = sent;
  assert.equal(refused?.event, 'publish_refused');
  assert.match(refused?.distinct_id ?? '', new RegExp(`^${analyticsId}:[a-f0-9]{64}$`));
  assert.equal(uninstalled?.distinct_id, `${analyticsId}:store`);
  assert.equal(refused?.timestamp, '2026-12-28T12:00:00.000Z');
  const { $lib_version: version, ...properties } = refused?.properties ?? {};
  assert.equal(typeof version, 'string');
  assert.deepEqual(properties, {
    code: 'FREE_PRODUCT_TAKEN',
    environment: 'staging',
    app_version: 'abc123',
    store: analyticsId,
    is_test_store: false,
    plan: 'free',
    $set: { store: analyticsId },
    $groups: { store: analyticsId },
    $lib: 'posthog-node',
    $is_server: true,
    $geoip_disable: true,
  });
  for (const secret of [shopId, staffId, 'fancy-shirts']) assert.ok(!raw.join().includes(secret));
  assert.deepEqual(logged, []);
});

test('does nothing without a project key', async () => {
  const { usage, sent } = setup({ env: { POSTHOG_PROJECT_KEY: '' }, store: { identity: () => assert.fail() } });
  usage.track({ shopId }, 'setup_created', {});
  await usage.stop(100);
  assert.deepEqual(sent, []);
});

test('counts a shopper’s report without sending anything, and nothing without a project key', async () => {
  const counted: string[] = [];
  const store = { countDesigner: async (shop: string, code: string) => void counted.push(`${shop} ${code}`) };
  const { usage, sent } = setup({ store });
  usage.countDesigner(shopDomain, 'opened');
  await usage.stop(100);
  assert.deepEqual([counted.splice(0), sent], [[`${shopDomain} opened`], []]);
  const off = setup({ store, env: { POSTHOG_PROJECT_KEY: '' } });
  off.usage.countDesigner(shopDomain, 'opened');
  await off.usage.stop(100);
  assert.deepEqual(counted, []);
});

test('gives an event the time it is about', async () => {
  const { usage, sent } = setup();
  usage.track({ shopId }, 'setup_created', {}, { at: new Date('2026-12-27T12:00:00Z') });
  await usage.stop(2000);
  assert.equal(sent[0]?.timestamp, '2026-12-27T12:00:00.000Z');
});

test('marks our own test stores by their domain', async () => {
  const { usage, sent } = setup({ env: { POSTHOG_TEST_SHOPS: `other.myshopify.com, ${shopDomain}` } });
  usage.track({ shopId }, 'setup_created', {});
  await usage.stop(2000);
  assert.equal(sent[0]?.properties.is_test_store, true);
});

test('drops an event of an erased store and one that is not on the list', async () => {
  const erased = setup({ store: { identity: async () => null } });
  erased.usage.track({ shopId }, 'setup_created', {});
  await erased.usage.stop(100);
  assert.deepEqual([erased.sent, erased.logged], [[], []]);

  const { usage, sent, logged } = setup();
  usage.track({ shopId }, 'publish_refused', { code: 'Mug of jan@example.com' as never });
  await usage.stop(100);
  assert.deepEqual(sent, []);
  assert.deepEqual(logged, [['usage_events_failed', { count: 1 }]]);
});

test('counts the same fact once', async () => {
  const { usage, sent } = setup();
  for (const once of ['revision-1', 'revision-1', 'revision-2'])
    usage.track({ shopId }, 'product_published', {}, { once });
  await usage.stop(2000);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0]?.uuid, sent[1]?.uuid);

  // Another process sends the same uuid, which PostHog can merge.
  const other = setup();
  other.usage.track({ shopId }, 'product_published', {}, { once: 'revision-1' });
  await other.usage.stop(2000);
  assert.equal(other.sent[0]?.uuid, sent[0]?.uuid);
});

test('reports a plan change only when the store row changed', async () => {
  const changes: string[] = [];
  const { usage, sent } = setup({
    store: {
      changePlan: async (_shop, plan) => {
        changes.push(plan);
        return changes.length === 1 ? 'free' : null;
      },
    },
  });
  usage.planSeen(shopId, 'free');
  usage.planSeen(shopId, 'pro');
  usage.planSeen(shopId, 'pro');
  await usage.stop(2000);
  assert.deepEqual(changes, ['pro', 'pro']);
  assert.deepEqual(
    sent.map(({ event, properties: { from, to } }) => ({ event, from, to })),
    [{ event: 'plan_changed', from: 'free', to: 'pro' }],
  );
});

test('a failing PostHog or database is only counted, in at most one line an hour', async () => {
  const { usage, sent, logged, pass } = setup({ store: { identity: () => Promise.reject(new Error(shopDomain)) } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  for (let i = 0; i < 5; i++) usage.track({ shopId }, 'setup_created', {});
  await settle();
  assert.deepEqual(logged, [['usage_events_failed', { count: 1 }]]);
  pass(60 * 60_000);
  usage.track({ shopId }, 'setup_created', {});
  await settle();
  assert.deepEqual(logged[1], ['usage_events_failed', { count: 5 }]);
  await usage.stop(100);
  assert.deepEqual(sent, []);

  const refused = setup({ answer: () => Promise.reject(new Error('offline')) });
  refused.usage.track({ shopId }, 'setup_created', {});
  await refused.usage.stop(5000);
  assert.equal(refused.logged.length > 0, true);
});

test('a slow PostHog holds neither the caller nor a stop longer than its limit', async () => {
  const { usage, logged } = setup({
    answer: (signal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
  });
  const startedAt = performance.now();
  for (let i = 0; i < 100; i++) usage.track({ shopId }, 'setup_created', {});
  assert.ok(performance.now() - startedAt < 100);
  await usage.stop(200);
  assert.ok(performance.now() - startedAt < 1500);
  assert.equal(logged.length > 0, true);
  usage.track({ shopId }, 'setup_created', {});
});

test('a full waiting list drops new events instead of growing', async () => {
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reads = 0;
  const { usage, sent } = setup({
    store: {
      identity: async () => {
        reads++;
        await gate;
        return { analyticsId, secret: randomBytes(32), plan: null, shopDomain };
      },
    },
  });
  for (let i = 0; i < 1000; i++) usage.track({ shopId }, 'setup_created', {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(reads, 1);
  open();
  await usage.stop(5000);
  assert.equal(sent.length, 200);
});
