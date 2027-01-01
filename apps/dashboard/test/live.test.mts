import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BrowserUsageEventSchema, UsageEventSchema } from '@insignia/contracts';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { UseSums } from '../src/data/numbers.ts';
import { environmentOf } from '../src/lib/environment.ts';
import { createCrashReader } from '../src/live/crashes.ts';
import { createDesignerReader } from '../src/live/designer.ts';
import { createDoor } from '../src/live/door.ts';
import { createFeatureUseReader } from '../src/live/feature-use.ts';
import { readMonitor } from '../src/live/monitor.ts';
import { createPlanUseReader } from '../src/live/plan-use.ts';
import { createPostHog, storeEventsUrl } from '../src/live/posthog.ts';
import { readSettings } from '../src/live/settings.ts';

const production = 'a'.repeat(64);
const otherApp = 'b'.repeat(64);
const env = {
  INSIGNIA_DASHBOARD_ACCESS_TEAM: 'example.cloudflareaccess.com',
  INSIGNIA_DASHBOARD_ACCESS_AUDIENCE: production,
  INSIGNIA_DASHBOARD_OPERATORS: 'Shamil@example.com,armin@example.com',
  INSIGNIA_DASHBOARD_ORIGIN: 'https://dashboard.example.com',
  DATABASE_URL: 'postgresql://insignia_dashboard:secret@db/insignia',
};

test('without every setting nobody gets in, and only the name of what is wrong is told', () => {
  assert.ok(!Array.isArray(readSettings(env)));
  for (const name of Object.keys(env)) {
    assert.deepEqual(readSettings({ ...env, [name]: undefined }), [name]);
    assert.deepEqual(readSettings({ ...env, [name]: ' ' }), [name]);
  }
  assert.deepEqual(readSettings({ ...env, INSIGNIA_DASHBOARD_ORIGIN: 'http://dashboard.example.com' }), [
    'INSIGNIA_DASHBOARD_ORIGIN',
  ]);
});

test('only the one address of production is called production', () => {
  assert.equal(environmentOf('https://dashboard.insigniacustomizer.com'), 'production');
  for (const origin of [
    'https://dashboard-other.insigniacustomizer.com',
    'https://dashboard.insigniacustomizer.com.evil.example',
    'https://dashboard.insigniacustomizer.com:8443',
    'http://dashboard.insigniacustomizer.com',
    '',
  ])
    assert.equal(environmentOf(origin), 'other', origin);
});

test('only an owner with a token for this dashboard gets in, and only its own pages may change something', async () => {
  const settings = readSettings(env);
  assert.ok(!Array.isArray(settings));
  const [ours, theirs] = [await generateKeyPair('RS256'), await generateKeyPair('RS256')];
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(ours.publicKey)), kid: 'one', alg: 'RS256' }] });
  const door = createDoor(settings, keys);
  type Token = { email?: string; audience?: string; issuer?: string; expires?: string; kid?: string; key?: CryptoKey };
  const token = ({
    email = 'shamil@example.com',
    audience = production,
    issuer,
    expires = '1h',
    kid = 'one',
    key,
  }: Token) =>
    new SignJWT(email ? { email } : {})
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuedAt(0)
      .setIssuer(issuer ?? 'https://example.cloudflareaccess.com')
      .setAudience([audience])
      .setExpirationTime(expires)
      .sign(key ?? ours.privateKey);
  const ask = async (change: Token | string | null, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (change !== null)
      headers.set('cf-access-jwt-assertion', typeof change === 'string' ? change : await token(change));
    // As it arrives from the proxies: plain http, with what the browser asked for in the headers.
    headers.set('x-forwarded-proto', 'https');
    headers.set('x-forwarded-host', 'dashboard.example.com');
    return door(new Request('http://10.0.0.7:3000/change', { ...init, headers }));
  };
  assert.deepEqual(await ask({}), { operator: 'shamil@example.com' });
  assert.deepEqual(await ask({ email: 'ARMIN@example.com' }), { operator: 'armin@example.com' });
  for (const [change, refused] of [
    [null, 'no_token'],
    ['nonsense', 'err_jws_invalid'],
    [{ audience: otherApp }, 'err_jwt_claim_validation_failed'],
    [{ issuer: 'https://other.cloudflareaccess.com' }, 'err_jwt_claim_validation_failed'],
    [{ email: '' }, 'err_jwt_claim_validation_failed'],
    [{ expires: '-1m' }, 'err_jwt_expired'],
    [{ kid: 'two' }, 'err_jwks_no_matching_key'],
    [{ key: theirs.privateKey }, 'err_jws_signature_verification_failed'],
    [{ email: 'someone@example.com' }, 'unknown_address'],
  ] as const)
    assert.deepEqual(await ask(change), { refused }, JSON.stringify(change));
  const none = `${btoa('{"alg":"none"}')}.${btoa('{"email":"shamil@example.com"}')}.`.replaceAll('=', '');
  assert.ok('refused' in (await ask(none)));

  const post = (origin: string | null) => ask({}, { method: 'POST', headers: origin === null ? {} : { origin } });
  assert.deepEqual(await post('https://dashboard.example.com'), { operator: 'shamil@example.com' });
  for (const origin of [
    null,
    'null',
    'https://evil.example',
    'http://dashboard.example.com',
    'https://dashboard-other.example.com',
    'https://dashboard.example.com.evil.example',
  ])
    assert.deepEqual(await post(origin), { refused: 'foreign_origin' }, String(origin));

  const unreachable = createDoor(settings, async () => {
    throw new TypeError('fetch failed');
  });
  const request = new Request('http://10.0.0.7:3000/', { headers: { 'cf-access-jwt-assertion': await token({}) } });
  assert.deepEqual(await unreachable(request), { refused: 'keys_unavailable' });
});

test('crash groups are asked once a minute, and a failure is told instead of an empty list', async (t) => {
  t.mock.method(console, 'error', () => {});
  let at = 0;
  let stores = () =>
    Response.json({
      results: [
        ['e1', 'a2'],
        ['e3', 'a2'],
        ['e1', 'a1'],
      ],
    });
  let answer = () =>
    Response.json({
      results: [
        {
          id: 'e1',
          name: 'TypeError',
          description: 'designer',
          first_seen: '2026-12-26T09:00:00Z',
          last_seen: '2026-12-28T11:00:00Z',
          aggregations: { occurrences: 4, users: 2, volume_buckets: [{ value: 1 }, { value: 3 }] },
        },
        { id: 'e2', name: null, first_seen: '2026-12-28T10:00:00+00:00', last_seen: '2026-12-28T10:00:00+00:00' },
      ],
    });
  const repeatsOf: string[] = [];
  let repeats = () => Response.json({ results: [['e1', 20]] });
  const asked: [string, RequestInit][] = [];
  const posthog = createPostHog({ key: 'phx_test', project: '7' }, (async (url: string, init: RequestInit) => {
    if (url.endsWith('/query/')) {
      const { name, query } = JSON.parse(String(init.body));
      if (name !== 'dashboard_crash_repeats') return stores();
      repeatsOf.push(query.query.includes("!= 'true'") ? 'live' : 'test');
      return repeats();
    }
    asked.push([url, init]);
    return answer();
  }) as typeof fetch);
  const { crashes: read, knownCrashes } = createCrashReader(posthog, () => at);
  assert.deepEqual(knownCrashes('live'), { state: 'off' }, 'the menu waits for no answer');
  const crashes = await read('live');
  assert.equal(knownCrashes('live'), crashes);
  assert.equal(JSON.parse(String(asked[0]?.[1].body)).limit, 100);
  assert.deepEqual(
    crashes.state === 'read' &&
      crashes.groups.map(({ title, times, stores, lastSeenAt, days }) => [title, times, stores, lastSeenAt, days]),
    [
      ['TypeError', 24, 2, '2026-12-28T11:00:00.000Z', [1, 3]],
      ['Without a name', 0, 0, '2026-12-28T10:00:00.000Z', []],
    ],
  );
  assert.deepEqual(crashes.state === 'read' && crashes.groups.map(({ analyticsIds }) => analyticsIds), [
    ['a2', 'a1'],
    [],
  ]);
  await read('live');
  assert.equal(asked.length, 1);
  stores = () => new Response('', { status: 403 });
  repeats = () => new Response('', { status: 403 });
  const own = await read('test');
  assert.deepEqual(own.state === 'read' && own.groups.map(({ analyticsIds }) => analyticsIds), [[], []]);
  assert.deepEqual(own.state === 'read' && own.groups.map(({ times }) => times), [4, 0], 'then what PostHog has');
  assert.deepEqual(repeatsOf, ['live', 'test']);
  await read('test');
  assert.deepEqual(
    asked.map(([, { body }]) => JSON.parse(String(body)).filterGroup),
    ['is_not', 'exact'].map((operator) => [{ key: 'is_test_store', type: 'event', operator, value: ['true'] }]),
  );
  assert.equal(asked[0]?.[0], 'https://eu.posthog.com/api/projects/7/error_tracking/query/issues/');
  at = 61_000;
  answer = () => new Response('', { status: 403 });
  assert.deepEqual(await read('live'), { state: 'failed' });
  assert.deepEqual(knownCrashes('live'), { state: 'failed' }, 'the menu says no more than Home');
  assert.deepEqual(await createCrashReader(null).crashes('live'), { state: 'off' });
});

test('the use of the Designer is kept for some minutes per period, and a failure is told', async (t) => {
  t.mock.method(console, 'error', () => {});
  let at = 0;
  let answer = () =>
    Response.json({
      results: [
        [
          'a1',
          [
            ['2026-12-20', 1],
            ['2026-12-28', null],
          ],
          12,
          6,
          4,
          5,
          3,
          ...Array(33).fill(0),
          2,
          ...[20, 10, 8, 7, 1],
          ...Array(34).fill(null),
        ],
        ['a2', [], ...Array(78).fill(null)],
      ],
    });
  const asked: string[] = [];
  const posthog = createPostHog({ key: 'phx_test', project: '7' }, (async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://eu.posthog.com/api/projects/7/query/');
    const { name, query } = JSON.parse(String(init.body));
    assert.equal(name, 'dashboard_designer_use');
    asked.push(query.query);
    return answer();
  }) as typeof fetch);
  const read = createDesignerReader(posthog, () => at);
  const week = { before: '2026-12-15', from: '2026-12-22', until: '2026-12-29' };
  const use = await read(week);
  assert.ok(use.state === 'read');
  const [first, second] = use.stores;
  assert.deepEqual(first?.added, { '2026-12-20': 1, '2026-12-28': 0 });
  const steps = ({ opened, quantities, price, left }: UseSums) => [opened, quantities, price, left];
  assert.deepEqual(
    [first.now, first.before, second?.now].map((sums) => sums && steps(sums)),
    [
      [12, 6, 4, 5],
      [20, 10, 8, 7],
      [0, 0, 0, 0],
    ],
  );
  assert.deepEqual([first.before.failures.refused_file_too_large, first.before.failures.error_crashed], [1, 0]);
  assert.deepEqual(
    Object.entries(first.now.failures).filter(([, times]) => times),
    [
      ['refused_file_too_large', 3],
      ['error_crashed', 2],
    ],
  );
  assert.match(asked[0] ?? '', /GROUP BY uuid[\s\S]*LIMIT 50000/);
  assert.match(
    asked[0] ?? '',
    /sumIf\(total_left, day >= '2026-12-22'\)[\s\S]*sumIf\(total_left, day < '2026-12-22'\)[\s\S]*'2026-12-15 00:00:00', 'UTC'[\s\S]*< toDateTime\('2026-12-29 00:00:00', 'UTC'\)/,
  );

  await read(week);
  assert.equal(asked.length, 1);
  await read({ ...week, from: '2026-11-29' });
  assert.equal(asked.length, 2);
  at = 301_000;
  for (const broken of [
    () => new Response('', { status: 403 }),
    () => Response.json({ results: null }),
    () => Response.json({ results: [['a1', [], 12, 6]] }),
    () => Response.json({ results: [['a1', [], '12', ...Array(77).fill(0)]] }),
    () => Response.json({ results: [['a1', [['2026-12-28', '1']], ...Array(78).fill(0)]] }),
    () => {
      throw new TypeError('fetch failed');
    },
  ]) {
    answer = broken;
    assert.deepEqual(await read(week), { state: 'failed' });
    const before: number = asked.length;
    at += 59_000;
    await read(week);
    assert.equal(asked.length, before, 'asked again at once');
    at += 2000;
  }
  assert.deepEqual(await createDesignerReader(createPostHog(null))(week), { state: 'off' });
});

test('the use of features is asked per whole UTC day, and what can’t be read is no zero', async (t) => {
  t.mock.method(console, 'error', () => {});
  let answer = () =>
    Response.json({
      results: [
        ['m5.copy-setup', 'a1', ['2026-12-05', '2026-12-28']],
        ['m5.copy-setup', 'a2', ['2026-12-02']],
        ['m5.logo-later', 'a1', ['2026-12-05']],
      ],
    });
  let asked = '';
  const posthog = createPostHog({ key: 'phx_test', project: '7' }, (async (_: string, init: RequestInit) => {
    asked = JSON.parse(String(init.body)).query.query;
    return answer();
  }) as typeof fetch);
  const month = { from: '2026-11-29', until: '2026-12-29' };
  assert.deepEqual(await createFeatureUseReader(posthog)(month), {
    state: 'read',
    features: {
      'm5.copy-setup': [
        { analyticsId: 'a1', days: ['2026-12-05', '2026-12-28'] },
        { analyticsId: 'a2', days: ['2026-12-02'] },
      ],
      'm5.logo-later': [{ analyticsId: 'a1', days: ['2026-12-05'] }],
    },
  });
  // Exactly what counts as use, and a day in UTC: a mistake here gives wrong numbers without any error.
  const later = `event = 'order_recorded' AND toString(properties.artwork_to_follow) = 'true' AND toString(properties.test_order) = 'false'`;
  const copied = `event = 'setup_copied' AND toInt(properties.copied) > 0`;
  const many = `event IN ('production_sheet_downloaded', 'artwork_zip_downloaded') AND toInt(properties.orders) > 1`;
  assert.equal(
    asked.replace(/\s+/g, ' ').trim(),
    [
      `SELECT multiIf(${later}, 'm5.logo-later', ${copied}, 'm5.copy-setup', ${many}, 'm5.production-tools', '') AS feature,`,
      'toString(properties.store) AS store,',
      `arraySort(groupUniqArray(toString(toDate(toTimeZone(timestamp, 'UTC'))))) AS days`,
      `FROM events WHERE timestamp >= toDateTime('2026-11-29 00:00:00', 'UTC')`,
      `AND timestamp < toDateTime('2026-12-29 00:00:00', 'UTC')`,
      `AND toString(properties.is_test_store) = 'false'`,
      `AND ((${later}) OR (${copied}) OR (${many}))`,
      'GROUP BY feature, store LIMIT 50000',
    ].join(' '),
  );
  // The events as they are sent, so that a new name or property there fails here.
  for (const [name, properties] of [
    ['setup_copied', { copied: 1, skipped: 0, failed: 0 }],
    ['production_sheet_downloaded', { orders: 2, omitted: 0 }],
    ['artwork_zip_downloaded', { orders: 2, files: 2, omitted: 0 }],
  ] as const)
    assert.ok(BrowserUsageEventSchema.safeParse({ name, properties }).success, name);
  const order = { result: 'MATCHED', test_order: false, artwork_to_follow: true };
  assert.ok(UsageEventSchema.safeParse({ name: 'order_recorded', properties: order }).success);
  answer = () => new Response('', { status: 403 });
  assert.deepEqual(await createFeatureUseReader(posthog)(month), { state: 'failed' });
  assert.deepEqual(await createFeatureUseReader(null)(month), { state: 'off' });
});

test('who changed plan and what stopped a store from publishing is asked in one question', async (t) => {
  t.mock.method(console, 'error', () => {});
  let answer = () =>
    Response.json({
      results: [
        ['up', 'free', 'pro', []],
        ['back', 'free', 'free', ['FREE_PRODUCT_TAKEN']],
        ['wanted', '', null, ['FREE_PRODUCT_TAKEN', 'DRAFT_INVALID']],
      ],
    });
  let asked = '';
  const posthog = createPostHog({ key: 'phx_test', project: '7' }, (async (_: string, init: RequestInit) => {
    asked = JSON.parse(String(init.body)).query.query;
    return answer();
  }) as typeof fetch);
  const month = { from: '2026-11-29', until: '2026-12-29' };
  assert.deepEqual(await createPlanUseReader(posthog)(month), {
    state: 'read',
    moves: [{ analyticsId: 'up', from: 'free', to: 'pro' }],
    refused: [
      { analyticsId: 'back', codes: ['FREE_PRODUCT_TAKEN'] },
      { analyticsId: 'wanted', codes: ['FREE_PRODUCT_TAKEN', 'DRAFT_INVALID'] },
    ],
  });
  assert.match(asked, /'2026-11-29 00:00:00', 'UTC'\) AND timestamp < toDateTime\('2026-12-29 00:00:00', 'UTC'\)/);
  assert.match(asked, /groupUniqArrayIf\(toString\(properties\.code\), event = 'publish_refused'\) AS refused/);
  for (const event of [
    { name: 'plan_changed', properties: { from: 'free', to: 'pro' } },
    { name: 'publish_refused', properties: { code: 'FREE_PRODUCT_TAKEN' } },
  ])
    assert.ok(UsageEventSchema.safeParse(event).success, event.name);
  for (const broken of [
    () => new Response('', { status: 500 }),
    () => Response.json({ results: [['up', 'free', 'pro']] }),
    () => Response.json({ results: [['up', 'free', 'pro', 1]] }),
  ]) {
    answer = broken;
    assert.deepEqual(await createPlanUseReader(posthog)(month), { state: 'failed' });
  }
  assert.deepEqual(await createPlanUseReader(null)(month), { state: 'off' });
});

test('the monitor files are optional, and an old count is no count', async () => {
  const now = new Date('2026-12-28T12:00:00Z');
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-monitor-'));
  try {
    assert.equal(await readMonitor(null, now), null);
    assert.deepEqual(await readMonitor(directory, now), { backupAt: null, overdue: null });
    await writeFile(
      join(directory, 'backup.json'),
      JSON.stringify({ completedAt: Date.parse('2026-12-27T03:00:00Z') }),
    );
    await writeFile(join(directory, 'deletion.json'), JSON.stringify({ observedAt: +now - 60_000, overdueCount: 2 }));
    assert.deepEqual(await readMonitor(directory, now), { backupAt: '2026-12-27T03:00:00.000Z', overdue: 2 });
    await writeFile(
      join(directory, 'deletion.json'),
      JSON.stringify({ observedAt: +now - 7_200_000, overdueCount: 0 }),
    );
    assert.equal((await readMonitor(directory, now))?.overdue, null);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("a store's events open in our project, filtered on its random ID", () => {
  const id = '0b9f3a52-6a1e-4f0e-9f57-1f2f3f4f5f6f';
  const url = new URL(storeEventsUrl('7', id));
  assert.equal(url.origin + url.pathname, 'https://eu.posthog.com/project/7/activity/explore');
  assert.match(url.hash, /^#q=[^{}" ]+$/);
  const { kind, source } = JSON.parse(decodeURIComponent(url.hash.slice('#q='.length)));
  assert.equal(kind, 'DataTableNode');
  assert.equal(source.kind, 'EventsQuery');
  assert.deepEqual(source.properties, [{ type: 'event', key: 'store', operator: 'exact', value: [id] }]);
});
