import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SiteEventSchema } from '@insignia/contracts';
import { createDashboard } from '../src/data/dashboard.ts';
import { PERIODS, type Period } from '../src/data/numbers.ts';
import {
  countWebsite,
  type EventCount,
  NO_REQUEST,
  type Stay,
  type Visitor,
  type WebsiteUse,
} from '../src/data/website.ts';
import { amountText, countryName, earlyText, nameOf, sinceText, sourceNames } from '../src/lib/website.ts';
import { createPostHog } from '../src/live/posthog.ts';
import { createLiveSource } from '../src/live/source.ts';
import { createWebsiteReader } from '../src/live/website.ts';
import { createSampleSource } from '../src/sample/source.ts';

const now = new Date('2027-03-01T12:00:00Z');
const span = { before: '2027-01-03', from: '2027-01-31', until: '2027-03-01' };
const whole = { ...span, complete: true };
const event = (name: EventCount['event'], code: string, later: number, before = 0) => ({
  event: name,
  code,
  now: later,
  before,
});
const visitor = (visits: number, more: Partial<Visitor> = {}): Visitor => ({
  url: '',
  country: 'NL',
  city: 'Utrecht',
  device: null,
  source: null,
  visits,
  lastAt: '2027-02-20T12:00:00.000Z',
  step: 'visited',
  ...more,
});
const use = (more: Partial<Extract<WebsiteUse, { state: 'read' }>> = {}): WebsiteUse => ({
  state: 'read',
  visits: [
    { source: 'search', country: 'NL', device: 'computer', language: 'nl', now: 4, before: 2 },
    { source: 'search', country: null, device: 'phone', language: 'en', now: 3, before: 0 },
  ],
  events: [
    event('site_button_pressed', 'request_access', 2, 1),
    event('site_button_pressed', 'ask_pro', 1),
    event('site_button_pressed', 'email', 9, 9),
    event('site_button_pressed', 'email_copied', 9, 9),
    event('site_section_seen', 'top', 7),
    event('site_section_seen', 'pricing', 5, 2),
    event('site_demo_opened', 'designer', 4, 1),
    event('site_demo_opened', 'editor', 2),
    event('site_designer_reached', 'cart', 3),
    event('site_consent_chosen', 'statistics', 3),
    event('site_consent_chosen', 'none', 2),
    event('site_consent_chosen', 'withdrawn', 1),
  ],
  allowed: { state: 'off' },
  ...more,
});
const ID = '0b9c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3';
const visitorRow = (device: string, from: string | null, visits: unknown = 3, city = 'Utrecht') => [
  ...[ID, 'NL', city, device, from, visits, Date.parse('2027-02-20T10:00:00Z') / 1000],
  ...[0, 1, 2],
];
const links = { state: 'read', recordings: '', heatmap: '' } as const;
const noStores = { now: 0, before: 0, from: '' };
const read = (given: WebsiteUse) => {
  const found = countWebsite(given, noStores, whole);
  assert.ok(found.state === 'read');
  return found;
};

test('totals come from everyone, and our plain email address is no request', () => {
  const found = read(use());
  const { visits, clicks, demos, prices, cookies, designer, reached, since } = found;
  assert.deepEqual(
    { visits, clicks, demos, prices, cookies, since },
    {
      visits: { now: 7, before: 2 },
      clicks: { now: 3, before: 1 },
      demos: { now: 6, before: 1 },
      prices: { now: 5, before: 2 },
      cookies: { yes: 3, of: 5 },
      since: null,
    },
  );
  assert.deepEqual(designer, { opened: 4, quantities: 0, review: 0, cart: 3 });
  assert.deepEqual([reached.top, reached.pricing, reached.end], [7, 5, 0]);
  assert.deepEqual(found.sources, [{ name: 'search', value: 7 }]);
  assert.deepEqual(found.countries, [
    { name: 'NL', value: 4 },
    { name: null, value: 3 },
  ]);
  assert.deepEqual(found.allowed, { state: 'off' });
});

test('visitors, time and where they leave come only from those with statistics allowed', () => {
  const stay = (last: Stay['last'], top: number, seconds: number): Stay => ({ last, parts: { top }, seconds });
  const stays = [stay('top', 4, 10), stay('pricing', 0, 500), stay('top', 8, 30), stay(null, 0, 20)];
  const visitors = [visitor(1), visitor(3, { city: null }), visitor(2)];
  const { allowed, visits } = read(
    use({ allowed: { ...links, full: { stays: false, visitors: false }, stays, visitors } }),
  );
  assert.ok(allowed.state === 'read');
  assert.equal(visits.now, 7);
  // One of the four visits never opened Home.
  assert.equal(allowed.ended, 3);
  assert.equal(allowed.returned, 2);
  assert.equal(allowed.seconds, 30);
  assert.deepEqual(allowed.parts.top, { left: 2, seconds: 8 });
  assert.deepEqual(allowed.parts.pricing, { left: 1, seconds: null });
  assert.deepEqual(allowed.cities, [
    { name: 'Utrecht', value: 2 },
    { name: null, value: 1 },
  ]);
});

test('with more visits or visitors than are read, only what comes from them isn’t shown as if it were complete', () => {
  const stays: Stay[] = [{ last: 'top', parts: { top: 4 }, seconds: 10 }];
  const shown = (full: { stays: boolean; visitors: boolean }) => {
    const { allowed } = read(use({ allowed: { ...links, full, stays, visitors: [visitor(2)] } }));
    assert.ok(allowed.state === 'read');
    const { ended, seconds, parts, cities, returned } = allowed;
    return { ended, seconds, top: parts.top, cities: cities.length, returned };
  };
  assert.deepEqual(shown({ stays: true, visitors: false }), {
    ...{ ended: 0, seconds: null, top: { left: 0, seconds: null } },
    ...{ cities: 1, returned: 1 },
  });
  assert.deepEqual(shown({ stays: false, visitors: true }), {
    ...{ ended: 1, seconds: 10, top: { left: 1, seconds: 4 } },
    ...{ cities: 0, returned: 1 },
  });
  assert.deepEqual([amountText(5000, true), amountText(5000, false)], ['5,000+', '5,000']);
});

test('Website begins on 3 January 2027, and no question reaches before it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const readOn = async (day: string, period: Period) => {
    t.mock.timers.setTime(Date.parse(`${day}T12:00:00Z`));
    const days: string[] = [];
    const posthog = createPostHog({ key: 'phx_test', project: '7' }, (async (_: string, init: RequestInit) => {
      const question = String(JSON.parse(String(init.body)).query.query);
      const asked = [...question.matchAll(/toDateTime\('(\S+) 00:00:00', 'UTC'\)/g)].map(([, one = '']) => one);
      assert.ok(question.includes(`timestamp >= toDateTime('${asked.toSorted()[0]} `));
      days.push(...asked);
      const visits = [['search', 'NL', 'computer', 'nl', 4, 2]];
      return Response.json({ results: question.includes('site_page_opened') ? visits : [] });
    }) as typeof fetch);
    const none = async () => [];
    const source = createLiveSource({
      facts: { stores: none, erased: none },
      board: { list: async () => ({ audiences: {}, paused: {}, exceptions: [] }) },
      website: createWebsiteReader(posthog, posthog),
    } as unknown as Parameters<typeof createLiveSource>[0]);
    const found = await createDashboard(source, 'live').website(period);
    const says = found.state === 'early' ? earlyText(found.since, new Date()) : sinceText(found);
    return [days.toSorted()[0], says, found.state === 'read' ? found.visits : null];
  };
  const since = 'Counted since 3 January 2027.';
  const alone = ['2027-01-03', since, { now: 4, before: null }];
  for (const period of PERIODS) {
    assert.deepEqual(await readOn('2027-01-02', period), [undefined, 'Counting starts on 3 January.', null]);
    const today = 'Counting started today. First numbers tomorrow.';
    assert.deepEqual(await readOn('2027-01-03', period), [undefined, today, null]);
    assert.deepEqual(await readOn('2027-01-04', period), alone);
    const later = period === 7 ? ['2027-01-03', undefined, { now: 4, before: 2 }] : alone;
    assert.deepEqual(await readOn('2027-01-20', period), later);
  }
});

test('Website is the same in both views, with the new real stores of Analytics', async () => {
  const source = createSampleSource('busy', () => now);
  const [live, own] = [createDashboard(source, 'live'), createDashboard(source, 'test')];
  const found = await live.website(30);
  assert.ok(found.state === 'read');
  assert.deepEqual(await own.website(30), found);
  const { added, span } = await live.stores({ filter: {}, period: 30 });
  assert.deepEqual(found.newStores, { ...added, from: span.from });
});

test('a code that isn’t ours shows as itself, and one that isn’t a country has no name', () => {
  for (const code of ['valueOf', 'constructor']) assert.equal(nameOf(sourceNames, code), code);
  assert.deepEqual(['NL', 'T1', null].map(countryName), ['Netherlands', 'Unknown', 'Unknown']);
});

test('everyone’s events and those of visitors with statistics allowed are asked in their own projects', async (t) => {
  t.mock.method(console, 'error', () => {});
  const asked: { project: string; name: string; question: string }[] = [];
  const good: Record<string, unknown[][]> = {
    site_page_opened: [
      ['search', 'NL', 'computer', 'nl', 4, 2],
      ['ai', null, 'phone', 'en', 1, 0],
    ],
    site_section_seen: [['site_section_seen', 'top', 5, 2]],
    web_sections_read: [['top', 12, null, 0, 0, 0, 0, 40, 0, 0, 0]],
    distinct_id: [visitorRow('phone', 'www.google.com')],
  };
  let answers = good;
  const send = (async (url: string, init: RequestInit) => {
    const { name, query } = JSON.parse(String(init.body));
    const question = String(query.query).replace(/\s+/g, ' ').trim();
    asked.push({ project: /projects\/(\d+)/.exec(url)?.[1] ?? '', name, question });
    const answer = answers[Object.keys(answers).find((one) => question.includes(one)) ?? ''];
    return answer ? Response.json({ results: answer }) : new Response('', { status: 500 });
  }) as typeof fetch;
  const ours = createPostHog({ key: 'phx_test', project: '7' }, send);
  const site = createPostHog({ key: 'phx_test', project: '8' }, send);
  assert.deepEqual(await createWebsiteReader(ours, site)(span), {
    state: 'read',
    visits: [
      { source: 'search', country: 'NL', device: 'computer', language: 'nl', now: 4, before: 2 },
      { source: 'ai', country: null, device: 'phone', language: 'en', now: 1, before: 0 },
    ],
    events: [event('site_section_seen', 'top', 5, 2)],
    allowed: {
      state: 'read',
      full: { stays: false, visitors: false },
      recordings: 'https://eu.posthog.com/project/8/replay/home',
      heatmap: 'https://eu.posthog.com/project/8/heatmaps',
      stays: [
        { last: 'top', parts: { top: 12, features: 0, editor: 0, pricing: 0, questions: 0, end: 0 }, seconds: 52 },
      ],
      visitors: [
        visitor(3, {
          url: `https://eu.posthog.com/project/8/person/${ID}`,
          device: 'phone',
          source: 'search',
          lastAt: '2027-02-20T10:00:00.000Z',
          step: 'prices',
        }),
      ],
    },
  });
  assert.deepEqual(
    asked.map(({ name }) => name),
    ['visits', 'events', 'stays', 'visitors'].map((name) => `dashboard_website_${name}`),
  );
  for (const { project, question } of asked) {
    const everyone = question.includes('site_');
    assert.equal(project, everyone ? '7' : '8');
    assert.doesNotMatch(question, everyone ? /web_/ : /site_/);
    assert.equal(question.includes(`toString(properties.environment) = 'production'`), everyone);
    assert.match(question, /'2027-01-31 00:00:00', 'UTC'/);
    assert.match(question, /'2027-03-01 00:00:00', 'UTC'/);
  }
  assert.match(asked[0]?.question ?? '', /event = 'site_page_opened' AND toString\(properties\.source\) != 'own'/);
  assert.match(asked[1]?.question ?? '', /event != 'site_consent_chosen' OR toString\(properties\.place\) = 'banner'/);
  for (const question of [asked[2]?.question ?? '', asked[3]?.question ?? '']) {
    assert.match(question, /match\(distinct_id, '\^\[0-9a-f\]\{8\}/);
    assert.match(question, /LIMIT 5000$/);
    assert.doesNotMatch(question, /properties\.source/);
  }
  // The same event can arrive twice, and a forged one can say any number.
  assert.match(
    asked[2]?.question ?? '',
    /any\(toInt\(properties\.seconds_top\)\) AS s_top.* GROUP BY uuid \) \) WHERE name = 'web_sections_read' AND notEmpty\(visit\) GROUP BY visit/,
  );
  assert.match(asked[2]?.question ?? '', /sumIf\(s_top, s_top >= 0 AND s_top <= 300\)/);
  assert.match(asked[2]?.question ?? '', /notEmpty\(toString\(properties\.\$session_id\)\)/);
  assert.match(
    asked[3]?.question ?? '',
    /\(event = '\$pageview' OR startsWith\(event, 'web_'\)\).*'2027-01-03 00:00:00'/,
  );
  // A tab that was left open gets a new session without a page opened, and is no new visit.
  assert.match(
    asked[2]?.question ?? '',
    /argMaxIf\(session, at, name = '\$pageview'\) OVER \(PARTITION BY visitor ORDER BY at/,
  );
  assert.match(asked[3]?.question ?? '', /uniqIf\(properties\.\$session_id, event = '\$pageview'\)/);
  // The source is that of the first page opened, also when it is none.
  assert.match(asked[3]?.question ?? '', /argMinIf\(ifNull\(.*, ''\), timestamp, event = '\$pageview'\)/);
  assert.match(asked[3]?.question ?? '', /'Mobi\|Android'\), 'phone', 'computer'/);
  assert.match(asked[3]?.question ?? '', /properties\.button\) NOT IN \('email', 'email_copied'\)/);
  // Only these events are read, so the trial event of the setup isn't.
  for (const { question } of asked) assert.match(question, /WHERE \(?event (?:=|IN) /);
  // The events as they are sent, so that a new name or code there fails here.
  for (const one of [
    { name: 'site_page_opened', properties: {} },
    { name: 'site_section_seen', properties: { section: 'pricing' } },
    ...NO_REQUEST.map((button) => ({ name: 'site_button_pressed', properties: { button } })),
    { name: 'site_consent_chosen', properties: { choice: 'statistics', place: 'banner', version: 1 } },
    ...['designer', 'order_files', 'editor'].map((demo) => ({ name: 'site_demo_opened', properties: { demo } })),
  ])
    assert.ok(SiteEventSchema.safeParse(one).success, one.name);

  const without = (name: string) => Object.fromEntries(Object.entries(good).filter(([one]) => one !== name));
  for (const broken of [
    without('web_sections_read'),
    { ...good, distinct_id: [visitorRow('phone', '', '3')] },
    { ...good, distinct_id: [visitorRow('phone', '', null)] },
  ]) {
    answers = broken;
    const found = await createWebsiteReader(ours, site)(span);
    assert.ok(found.state === 'read');
    assert.deepEqual(found.allowed, { state: 'failed' });
  }
  for (const broken of [
    without('site_page_opened'),
    { ...good, site_section_seen: [['site_section_seen', 'top', 5]] },
    { ...good, site_section_seen: [['site_section_seen', 'top', null, 2]] },
  ]) {
    answers = broken;
    assert.deepEqual(await createWebsiteReader(ours, site)(span), { state: 'failed' });
  }
  let at = 0;
  const kept = createWebsiteReader(ours, site, () => at);
  answers = without('web_sections_read');
  await kept(span);
  answers = good;
  at = 61_000;
  const again = await kept(span);
  assert.ok(again.state === 'read' && again.allowed.state === 'read', 'kept a failure of one project');
  const forged = async (more: typeof good) => {
    answers = { ...good, ...more };
    const found = await createWebsiteReader(ours, site)(span);
    assert.ok(found.state === 'read' && found.allowed.state === 'read');
    return found.allowed;
  };
  for (const text of ['valueOf', 'constructor']) {
    const { stays, visitors } = await forged({
      web_sections_read: [[text, ...Array(10).fill(1)]],
      distinct_id: [visitorRow(text, text)],
    });
    assert.deepEqual([stays[0]?.last, visitors[0]?.device, visitors[0]?.source], [null, null, 'other']);
  }
  // Without Marketing PostHog doesn't know the website or campaign.
  for (const [from, source] of [
    ['', null],
    [null, null],
    ['$direct', null],
    ['insigniacustomizer.com', null],
    ['chatgpt.com', 'ai'],
    ['t.co', 'social'],
    ['newsletter', 'other'],
  ] as const) {
    const { visitors } = await forged({ distinct_id: [visitorRow('phone', from)] });
    assert.equal(visitors[0]?.source, source);
  }
  const many = (length: number) => Array(length).fill(visitorRow('phone', ''));
  const neither = { stays: false, visitors: false };
  assert.deepEqual((await forged({ distinct_id: many(4999) })).full, neither);
  assert.deepEqual((await forged({ distinct_id: many(5000) })).full, { ...neither, visitors: true });
  const reads = Array(5000).fill(good.web_sections_read?.[0]);
  assert.deepEqual((await forged({ web_sections_read: reads })).full, { ...neither, stays: true });
  // Control and format characters, which can turn the text around them.
  for (const [city, name] of [
    ['\u202eUtrecht\u0007', 'Utrecht'],
    ['\u200b\u202e ', null],
    ['’s-Hertogenbosch', '’s-Hertogenbosch'],
  ] as const) {
    const { visitors } = await forged({ distinct_id: [visitorRow('phone', '', 3, city)] });
    assert.equal(visitors[0]?.city, name);
  }
  answers = good;
  const alone = await createWebsiteReader(ours, null)(span);
  assert.ok(alone.state === 'read');
  assert.deepEqual(alone.allowed, { state: 'off' });
  assert.deepEqual(await createWebsiteReader(null, site)(span), { state: 'off' });
});
