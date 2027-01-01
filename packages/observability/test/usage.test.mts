import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { designerDay } from '@insignia/contracts';
import {
  browserErrorReport,
  createObservability,
  createUsageTracking,
  reportProcessErrors,
  type UsageStore,
} from '../dist/index.js';

type Sent = {
  event: string;
  distinct_id: string;
  uuid: string;
  timestamp: string;
  options?: Record<string, unknown>;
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
    status?: () => number;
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
      INSIGNIA_COMMIT: 'abc123',
      APP_URL: 'https://app.insigniacustomizer.com',
      ...options.env,
    },
    store: () => ({
      identity: async () => ({
        analyticsId,
        secret: Buffer.alloc(32, 7),
        plan: 'free',
        testStore: false,
        features: [],
      }),
      countDesigner: async () => {},
      shopId: async (domain) => (domain === shopDomain ? shopId : null),
      inboxShopId: async () => null,
      ...options.store,
    }),
    logger: { warn: (event, details) => logged.push([event, details]) },
    now: () => time,
    fetch: async (url, request) => {
      await options.answer?.(request.signal);
      const status = options.status?.() ?? 200;
      if (status !== 200) return new Response('', { status });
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

const featuresOf = (sent: Sent | undefined) =>
  Object.entries(sent?.properties ?? {})
    .filter(([name]) => name.startsWith('feature_'))
    .sort();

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
    environment: 'production',
    app_version: 'abc123',
    store: analyticsId,
    is_test_store: false,
    plan: 'free',
    feature_artwork_after_checkout: false,
    feature_copy_setup: false,
    feature_production_tools: false,
    $set: { store: analyticsId },
    $groups: { store: analyticsId },
    $lib: 'posthog-node',
    $is_server: true,
    $geoip_disable: true,
  });
  for (const secret of [shopId, staffId, 'fancy-shirts']) assert.ok(!raw.join().includes(secret));
  assert.deepEqual(logged, []);
});

test('an event of the marketing site belongs to no visitor and no store, and needs no database', async () => {
  const { usage, sent, logged } = setup({ store: { identity: () => assert.fail(), shopId: () => assert.fail() } });
  const about = { page: 'home', language: 'nl', source: 'ai', consent: 'yes', device: 'phone' } as const;
  usage.trackSite({ name: 'site_demo_opened', properties: { demo: 'designer' } }, { ...about, country: 'NL' });
  usage.trackSite({ name: 'site_page_opened', properties: {} }, { ...about, country: null });
  await usage.stop(2000);
  assert.deepEqual(
    sent.map(({ event, distinct_id }) => [event, distinct_id]),
    [
      ['site_demo_opened', 'insignia:site'],
      ['site_page_opened', 'insignia:site'],
    ],
  );
  const { $lib_version: _version, ...properties } = sent[0]?.properties ?? {};
  assert.deepEqual(properties, {
    demo: 'designer',
    ...about,
    country: 'NL',
    environment: 'production',
    app_version: 'abc123',
    $lib: 'posthog-node',
    $is_server: true,
    $geoip_disable: true,
  });
  assert.equal(sent[0]?.options?.process_person_profile, false);
  assert.ok(!('country' in (sent[1]?.properties ?? {})));
  assert.deepEqual(logged, []);
});

test('a pulse belongs to nobody, needs no database and is not sent without a project key or after a stop', async () => {
  const store = { identity: () => assert.fail() };
  const { usage, sent } = setup({ store });
  usage.pulse();
  await usage.stop(2000);
  usage.pulse();
  assert.equal(sent.length, 1);
  const [pulse] = sent;
  assert.deepEqual([pulse?.event, pulse?.distinct_id], ['statistics_pulse', 'insignia:worker']);
  assert.equal(pulse?.properties.environment, 'production');
  assert.ok(!('store' in (pulse?.properties ?? {})));
  assert.equal(pulse?.options?.process_person_profile, false);

  const off = setup({ store, env: { POSTHOG_PROJECT_KEY: '' } });
  off.usage.pulse();
  await off.usage.stop(100);
  assert.deepEqual(off.sent, []);
});

test('does nothing without a project key', async () => {
  const { usage, sent } = setup({ env: { POSTHOG_PROJECT_KEY: '' }, store: { identity: () => assert.fail() } });
  usage.track({ shopId }, 'setup_created', {});
  await usage.stop(100);
  assert.deepEqual(sent, []);
});

test('counts a shopper’s report without sending anything, and nothing without a project key', async () => {
  const counted: string[] = [];
  const store = {
    countDesigner: async (shop: string, names: readonly string[]) => void counted.push(`${shop} ${names}`),
  };
  const { usage, sent } = setup({ store });
  usage.countDesigner(shopDomain, ['opened', 'phone_opened']);
  await usage.stop(100);
  assert.deepEqual([counted.splice(0), sent], [[`${shopDomain} opened,phone_opened`], []]);
  const off = setup({ store, env: { POSTHOG_PROJECT_KEY: '' } });
  off.usage.countDesigner(shopDomain, ['opened']);
  await off.usage.stop(100);
  assert.deepEqual(counted, []);
});

test('gives an event the time it is about', async () => {
  const { usage, sent } = setup();
  usage.track({ shopId }, 'setup_created', {}, { at: new Date('2026-12-27T12:00:00Z') });
  await usage.stop(2000);
  assert.equal(sent[0]?.timestamp, '2026-12-27T12:00:00.000Z');
});

test('marks our own test stores', async () => {
  const identity = async () => ({
    analyticsId,
    secret: Buffer.alloc(32, 7),
    plan: null,
    testStore: true,
    features: null,
  });
  const { usage, sent } = setup({ store: { identity } });
  usage.track({ shopId }, 'setup_created', {});
  await usage.stop(2000);
  assert.equal(sent[0]?.properties.is_test_store, true);
  assert.deepEqual(featuresOf(sent[0]), []);
});

test('a daily total says which features the store has', async () => {
  const identity = async () => ({
    analyticsId,
    secret: Buffer.alloc(32, 7),
    plan: 'standard' as const,
    testStore: false,
    features: ['m5.copy-setup'],
  });
  const { usage, sent } = setup({ store: { identity } });
  usage.track({ shopId }, 'designer_day_counted', designerDay({ opened: 1 }));
  await usage.stop(2000);
  assert.deepEqual(featuresOf(sent[0]), [
    ['feature_artwork_after_checkout', false],
    ['feature_copy_setup', true],
    ['feature_production_tools', false],
  ]);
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
    usage.track({ shopId }, 'product_published', { first: true }, { once });
  await usage.stop(2000);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0]?.uuid, sent[1]?.uuid);

  // Another process sends the same uuid, which PostHog can merge.
  const other = setup();
  other.usage.track({ shopId }, 'product_published', { first: true }, { once: 'revision-1' });
  await other.usage.stop(2000);
  assert.equal(other.sent[0]?.uuid, sent[0]?.uuid);
});

test('names an event that a page sent wrong, each at most once an hour', async () => {
  const { usage, logged, pass } = setup();
  for (let i = 0; i < 3; i++) usage.refused('screen_opened');
  usage.refused('site_demo_opened');
  pass(60 * 60_000);
  usage.refused('screen_opened');
  await usage.stop(100);
  assert.deepEqual(
    logged,
    ['screen_opened', 'site_demo_opened', 'screen_opened'].map((usageEvent) => ['usage_event_refused', { usageEvent }]),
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

test('events arrive after PostHog refused them twice', async () => {
  let refusals = 2;
  const { usage, sent, logged } = setup({ status: () => (refusals-- > 0 ? 503 : 200) });
  usage.track({ shopId }, 'setup_created', {});
  await usage.stop(5000);
  assert.deepEqual([sent.length, logged], [1, []]);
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
        return { analyticsId, secret: randomBytes(32), plan: null, testStore: false, features: null };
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

/** The error log of this process, reported by `usage`. */
function errorLog(usage: Parameters<typeof reportProcessErrors>[0]) {
  const before = process.listeners('uncaughtException');
  reportProcessErrors(usage, 'worker');
  for (const listener of process.listeners('uncaughtException'))
    if (!before.includes(listener)) process.off('uncaughtException', listener);
  return createObservability({ stream: new Writable({ write: (_chunk, _encoding, done) => done() }) }).logger;
}
const exception = (sent: Sent | undefined) => {
  const list = sent?.properties.$exception_list as {
    type: string;
    value: string;
    mechanism: unknown;
    stacktrace?: { type: string; frames: Record<string, unknown>[] };
  }[];
  assert.equal(list.length, 1);
  return list[0]!;
};

test('a logged error becomes an exception of its store with only fixed codes and a place', async () => {
  const { usage, sent, raw } = setup({
    store: {
      identity: async () => ({
        analyticsId,
        secret: Buffer.alloc(32, 7),
        plan: 'pro',
        testStore: true,
        features: ['m5.logo-later', 'm5.production-tools'],
      }),
    },
  });
  const logger = errorLog(usage);
  const inboxId = randomUUID();
  const failed = {
    shopId,
    inboxId,
    errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
    failureKind: 'unexpected.error',
    errorSite: 'apps/worker/dist/purchase-runner.js:120',
    errorFunction: 'discoverOrder',
    httpStatus: 503,
  } as const;
  logger.error('queue_job_rejected', failed);
  logger.warn('queue_job_rejected', failed);
  logger.info('worker_started');
  await usage.stop(2000);

  assert.equal(sent.length, 1);
  const [event] = sent;
  assert.equal(event?.event, '$exception');
  assert.equal(event?.distinct_id, `${analyticsId}:store`);
  assert.deepEqual(event?.properties.$exception_list, [
    {
      type: 'PURCHASE_DISCOVERY_UNAVAILABLE',
      value: 'queue_job_rejected worker unexpected.error 503 at purchase-runner.js 120 discoverOrder',
      mechanism: { type: 'generic', handled: true, synthetic: false },
      stacktrace: {
        type: 'raw',
        frames: [
          {
            platform: 'custom',
            lang: 'javascript',
            function: 'discoverOrder',
            filename: 'apps/worker/dist/purchase-runner.js',
            lineno: 120,
            resolved: true,
            in_app: true,
          },
        ],
      },
    },
  ]);
  assert.match(String(event?.properties.$exception_fingerprint), /^[a-f0-9]{64}$/);
  const { surface, store, plan, is_test_store, app_version, environment, $groups, $set, $geoip_disable } =
    event?.properties ?? {};
  assert.deepEqual(
    { surface, store, plan, is_test_store, app_version, environment, $groups, $set, $geoip_disable },
    {
      surface: 'worker',
      store: analyticsId,
      plan: 'pro',
      is_test_store: true,
      app_version: 'abc123',
      environment: 'production',
      $groups: { store: analyticsId },
      $set: { store: analyticsId },
      $geoip_disable: true,
    },
  );
  assert.deepEqual(featuresOf(event), [
    ['feature_artwork_after_checkout', true],
    ['feature_copy_setup', false],
    ['feature_production_tools', true],
  ]);
  for (const secret of [shopId, inboxId, 'fancy-shirts']) assert.ok(!raw.join().includes(secret));
});

test('an error of no store has no person, and one of a store without statistics is not sent', async () => {
  const { usage, sent } = setup({ store: { identity: async () => null, inboxShopId: async () => shopId } });
  const logger = errorLog(usage);
  logger.error('queue_job_rejected', { shopId, errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE' });
  usage.reportError(
    browserErrorReport(
      'designer',
      { type: 'Error', file: 'a.js', line: 1, column: 1 },
      { shopDomain: 'gone.myshopify.com' },
    ),
  );
  const buyerFailure = { correlationId: randomUUID(), buyerStage: 'config', errorClass: 'UnexpectedFailure' } as const;
  for (const store of [{ shopId }, { shopDomain }]) logger.error('buyer_request_failed', { ...buyerFailure, store });
  logger.error('webhook_process_failed', { inboxId: randomUUID(), errorClass: 'WebhookQueueExhausted' });
  logger.error('worker_queue_fault', { errorClass: 'QueueRuntimeError' });
  await usage.stop(2000);
  assert.deepEqual(
    sent.map(({ distinct_id, options, properties }) => [distinct_id, options, properties.store]),
    [['insignia:worker', { process_person_profile: false }, undefined]],
  );
  assert.equal(exception(sent[0]).stacktrace, undefined);
});

test('one fault keeps its fingerprint when the build moves it, and another fault has its own', async () => {
  const prints = async (details: object) => {
    const { usage, sent } = setup();
    errorLog(usage).error('system_request_failed', {
      systemFailure: { systemRoute: 'page', errorClass: 'TypeError', ...details },
    });
    await usage.stop(2000);
    return sent[0]?.properties.$exception_fingerprint;
  };
  const place = { errorSite: 'dist/server/chunks/billing_SqipQjME.mjs:13', errorFunction: 'readPlan' };
  const first = await prints(place);
  assert.equal(await prints({ ...place, errorSite: 'dist/server/chunks/billing_YsNYgPZ5.mjs:99' }), first);
  assert.equal(await prints({ ...place, systemRoute: 'internal-metrics' }), first);
  assert.notEqual(await prints({ ...place, errorFunction: 'writePlan' }), first);
  assert.notEqual(await prints({ ...place, errorClass: 'RangeError' }), first);
  const { errorSite } = place;
  assert.notEqual(await prints({ errorSite }), await prints({ errorSite, systemRoute: 'internal-metrics' }));
});

test('made-up crashes of the website are one error per kind', () => {
  const print = (type: 'Error' | 'TypeError', file: string, line: number) =>
    browserErrorReport('site', { type, file, line, column: 1 }, {}).fingerprint;
  assert.equal(print('Error', 'a.js', 1), print('Error', 'b.js', 2));
  assert.notEqual(print('Error', 'a.js', 1), print('TypeError', 'a.js', 1));
});

test('the work for a report is done only for one that is sent, one at a time', async () => {
  let [running, most, done] = [0, 0, 0];
  const crash = (line: number) =>
    browserErrorReport('admin', { type: 'Error', file: 'a.js', line, column: 1 }, { shopId });
  const complete = (line: number) => async () => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    running--;
    done++;
    return { ...crash(line), value: 'page_crashed completed' };
  };
  const { usage, sent } = setup();
  for (let line = 1; line <= 50; line++) usage.reportError(crash(line), complete(line));
  await usage.stop(5000);
  assert.deepEqual([most, done, sent.length], [1, 10, 10]);
  assert.equal(exception(sent[0]).value, 'page_crashed completed');

  const off = setup({ store: { identity: async () => null } });
  off.usage.reportError(crash(1), complete(1));
  await off.usage.stop(2000);
  assert.deepEqual([done, off.sent.length], [10, 0]);
});

test('an outage reports each error once an hour per store, and forged crashes reach a limit', async () => {
  const { usage, sent, pass } = setup();
  const logger = errorLog(usage);
  const rejected = (shop: string) =>
    logger.error('queue_job_rejected', { shopId: shop, errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE' });
  const other = randomUUID();
  for (let index = 0; index < 50; index++) for (const shop of [shopId, other]) rejected(shop);
  pass(60 * 60_000);
  rejected(shopId);
  for (let line = 1; line <= 50; line++)
    usage.reportError(browserErrorReport('designer', { type: 'Error', file: 'a.js', line, column: 1 }, { shopDomain }));
  await usage.stop(5000);
  const from = (surface: string) => sent.filter(({ properties }) => properties.surface === surface).length;
  assert.deepEqual([from('worker'), from('designer')], [3, 10]);
});

test('an error that goes out again says how often it was held back, also after the hour and the limit', async () => {
  const { usage, sent, pass } = setup();
  const crash = (line: number) =>
    usage.reportError(browserErrorReport('designer', { type: 'Error', file: 'a.js', line, column: 1 }, { shopId }));
  const hour = () => pass(60 * 60_000);
  for (let times = 0; times < 4; times++) crash(1);
  hour();
  crash(1);
  hour();
  // Ten others use up this store's limit, so the first one is held back once more.
  for (let line = 2; line <= 11; line++) crash(line);
  crash(1);
  hour();
  crash(1);
  hour();
  crash(1);
  await usage.stop(5000);
  const repeats = sent
    .filter(({ properties }) => JSON.stringify(properties.$exception_list).includes('"lineno":1,'))
    .map(({ properties }) => properties.repeats);
  assert.deepEqual(repeats, [undefined, 3, 1, undefined]);
});

test('what happened while a store had statistics off is not told afterwards', async () => {
  let on = false;
  const identity = {
    analyticsId,
    secret: Buffer.alloc(32, 7),
    plan: null,
    testStore: false,
    features: null,
  };
  const { usage, sent, pass } = setup({ store: { identity: async () => (on ? identity : null) } });
  const report = () =>
    usage.reportError(browserErrorReport('admin', { type: 'Error', file: 'a.js', line: 1, column: 1 }, { shopId }));
  report();
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let times = 0; times < 5; times++) report();
  on = true;
  pass(60 * 60_000);
  report();
  await usage.stop(2000);
  assert.deepEqual(
    sent.map(({ properties }) => properties.repeats),
    [undefined],
  );
});

test('an error that only names its order message has no count, which could be of several stores', async () => {
  const { usage, sent, pass } = setup();
  const report = () =>
    usage.reportError({
      ...browserErrorReport('admin', { type: 'Error', file: 'a.js', line: 1, column: 1 }, {}),
      inboxId: randomUUID(),
    });
  for (let times = 0; times < 4; times++) report();
  pass(60 * 60_000);
  report();
  await usage.stop(2000);
  assert.deepEqual(
    sent.map(({ properties }) => properties.repeats),
    [undefined, undefined],
  );
});

test('a crash is reported without its message, and ends the process as before', async () => {
  const run = async (...args: string[]) => {
    const startedAt = performance.now();
    const child = spawn(process.execPath, [new URL('./fixtures/crash.mts', import.meta.url).pathname, ...args]);
    let output = '';
    let printed = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (printed += chunk));
    const [code] = await once(child, 'close');
    assert.equal(code, 1);
    assert.match(printed, /OrderFault.*: jan@example\.com/, 'our own log still has the whole error');
    return { output, ms: performance.now() - startedAt };
  };
  const [thrown, rejected, off, slow] = await Promise.all([
    run('throw'),
    run('rejection'),
    run('off'),
    run('throw', 'never'),
  ]);
  for (const { output } of [thrown, rejected]) {
    const { batch } = JSON.parse(output) as { batch: Sent[] };
    assert.equal(batch.length, 1);
    const { type, value, mechanism } = exception(batch[0]);
    assert.equal(type, 'OrderFault');
    assert.match(value, /^process_crashed worker\b/);
    assert.deepEqual(mechanism, { type: 'generic', handled: false, synthetic: false });
    assert.equal(batch[0]?.properties.$exception_level, 'fatal');
    assert.ok(!output.includes('jan@'));
  }
  assert.equal(off.output, '');
  assert.equal(slow.output, '');
  assert.ok(slow.ms < 5000);
});
