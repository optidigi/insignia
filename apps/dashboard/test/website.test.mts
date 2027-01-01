import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SiteEventSchema } from '@insignia/contracts';
import { createDashboard } from '../src/data/dashboard.ts';
import { countWebsite, type EventCount, type Stay, type Visitor, type WebsiteUse } from '../src/data/website.ts';
import { countryName } from '../src/lib/website.ts';
import { createPostHog } from '../src/live/posthog.ts';
import { createWebsiteReader } from '../src/live/website.ts';
import { createSampleSource } from '../src/sample/source.ts';

const now = new Date('2027-03-01T12:00:00Z');
const span = { before: '2026-12-31', from: '2027-01-30', until: '2027-03-01' };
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
  since: '2026-12-31',
  visits: [
    { source: 'search', country: 'NL', device: 'computer', language: 'nl', now: 4, before: 2 },
    { source: 'search', country: null, device: 'phone', language: 'en', now: 3, before: 0 },
  ],
  events: [
    event('site_button_pressed', 'request_access', 2, 1),
    event('site_button_pressed', 'ask_pro', 1),
    event('site_button_pressed', 'email', 9, 9),
    event('site_section_seen', 'top', 7),
    event('site_section_seen', 'pricing', 5, 2),
    event('site_demo_opened', 'designer', 4, 1),
    event('site_demo_opened', 'editor', 2),
    event('site_designer_reached', 'cart', 3),
    event('site_consent_chosen', 'all', 2),
    event('site_consent_chosen', 'statistics', 1),
    event('site_consent_chosen', 'none', 2),
    event('site_consent_chosen', 'withdrawn', 1),
  ],
  allowed: { state: 'off' },
  ...more,
});
const read = (given: WebsiteUse) => {
  const found = countWebsite(given, { now: 0, before: 0 }, now, 30);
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

test('visitors, time and where they leave come only from those with cookies', () => {
  const stay = (last: Stay['last'], top: number, seconds: number): Stay => ({ last, parts: { top }, seconds });
  const stays = [stay('top', 4, 10), stay('pricing', 0, 500), stay('top', 8, 30), stay(null, 0, 20)];
  const visitors = [visitor(1), visitor(3, { city: null }), visitor(2)];
  const { allowed, visits } = read(use({ allowed: { state: 'read', stays, visitors, recordings: '', heatmap: '' } }));
  assert.ok(allowed.state === 'read');
  assert.equal(visits.now, 7);
  assert.equal(allowed.returned, 2);
  assert.equal(allowed.seconds, 30);
  assert.deepEqual(allowed.parts.top, { left: 2, seconds: 8 });
  assert.deepEqual(allowed.parts.pricing, { left: 1, seconds: null });
  assert.deepEqual(allowed.cities, [
    { name: 'Utrecht', value: 2 },
    { name: null, value: 1 },
  ]);
});

test('a period before that wasn’t counted whole is no comparison, and today is no number yet', () => {
  const found = read(use({ since: '2027-02-01' }));
  assert.deepEqual([found.since, found.visits], ['2027-02-01', { now: 7, before: null }]);
  for (const since of [null, '2027-03-01'])
    assert.deepEqual(countWebsite(use({ since }), { now: 0, before: 0 }, now, 30), { state: 'early', since });
});

test('Website is the same in both views, with the new real stores of Analytics', async () => {
  const source = createSampleSource('busy', () => now);
  const [live, own] = [createDashboard(source, 'live'), createDashboard(source, 'test')];
  const found = await live.website(30);
  assert.ok(found.state === 'read');
  assert.deepEqual(await own.website(30), found);
  assert.deepEqual(found.newStores, (await live.stores({ filter: {}, period: 30 })).added);
});

test('a code that isn’t a country has no name', () => {
  assert.deepEqual(['NL', 'XX', 'T1', null].map(countryName), ['Netherlands', 'Unknown', 'Unknown', 'Unknown']);
});

test('everyone’s events and those of visitors with cookies are asked in their own projects', async (t) => {
  t.mock.method(console, 'error', () => {});
  const asked: { project: string; question: string }[] = [];
  const good: Record<string, unknown[][]> = {
    site_page_opened: [
      ['2027-02-03', 'search', 'NL', 'computer', 'nl', 4, 2],
      ['2027-01-09', 'ai', null, 'phone', 'en', 1, 0],
    ],
    site_section_seen: [['site_section_seen', 'top', 5, 2]],
    web_sections_read: [['top', 12, null, 0, 0, 0, 0, 40, 0, 0, 0]],
    distinct_id: [['v 1', 'NL', 'Utrecht', 'Mobile', '', 3, Date.parse('2027-02-20T10:00:00Z') / 1000, 0, 1, 2]],
  };
  let answers = good;
  const send = (async (url: string, init: RequestInit) => {
    const question = String(JSON.parse(String(init.body)).query.query)
      .replace(/\s+/g, ' ')
      .trim();
    asked.push({ project: /projects\/(\d+)/.exec(url)?.[1] ?? '', question });
    const name = Object.keys(answers).find((one) => question.includes(one)) ?? '';
    return answers[name] ? Response.json({ results: answers[name] }) : new Response('', { status: 500 });
  }) as typeof fetch;
  const ours = createPostHog({ key: 'phx_test', project: '7' }, send);
  const site = createPostHog({ key: 'phx_test', project: '8' }, send);
  assert.deepEqual(await createWebsiteReader(ours, site)(span), {
    state: 'read',
    since: '2027-01-09',
    visits: [
      { source: 'search', country: 'NL', device: 'computer', language: 'nl', now: 4, before: 2 },
      { source: 'ai', country: null, device: 'phone', language: 'en', now: 1, before: 0 },
    ],
    events: [event('site_section_seen', 'top', 5, 2)],
    allowed: {
      state: 'read',
      recordings: 'https://eu.posthog.com/project/8/replay/home',
      heatmap: 'https://eu.posthog.com/project/8/heatmaps',
      stays: [
        { last: 'top', parts: { top: 12, features: 0, editor: 0, pricing: 0, questions: 0, end: 0 }, seconds: 52 },
      ],
      visitors: [
        visitor(3, {
          url: 'https://eu.posthog.com/project/8/person/v%201',
          device: 'Mobile',
          lastAt: '2027-02-20T10:00:00.000Z',
          step: 'prices',
        }),
      ],
    },
  });
  assert.equal(asked.length, 4);
  for (const { project, question } of asked) {
    const everyone = question.includes('site_');
    assert.equal(project, everyone ? '7' : '8');
    assert.doesNotMatch(question, everyone ? /web_/ : /site_/);
    assert.equal(question.includes(`toString(properties.environment) = 'production'`), everyone);
    assert.match(question, /'2027-01-30 00:00:00', 'UTC'/);
    assert.match(question, /'2027-03-01 00:00:00', 'UTC'/);
  }
  assert.match(asked[0]?.question ?? '', /event = 'site_page_opened' AND toString\(properties\.source\) != 'own'/);
  assert.match(asked[1]?.question ?? '', /event != 'site_consent_chosen' OR toString\(properties\.place\) = 'banner'/);
  // The events as they are sent, so that a new name or code there fails here.
  for (const one of [
    { name: 'site_page_opened', properties: {} },
    { name: 'site_section_seen', properties: { section: 'pricing' } },
    { name: 'site_button_pressed', properties: { button: 'email' } },
    { name: 'site_consent_chosen', properties: { choice: 'all', place: 'banner', version: 1 } },
    ...['designer', 'order_files', 'editor'].map((demo) => ({ name: 'site_demo_opened', properties: { demo } })),
  ])
    assert.ok(SiteEventSchema.safeParse(one).success, one.name);

  const without = (name: string) => Object.fromEntries(Object.entries(good).filter(([one]) => one !== name));
  for (const broken of [
    without('web_sections_read'),
    { ...good, distinct_id: [['v', 'NL', null, null, '', '3', 1, 0, 0, 0]] },
  ]) {
    answers = broken;
    const found = await createWebsiteReader(ours, site)(span);
    assert.ok(found.state === 'read');
    assert.deepEqual(found.allowed, { state: 'failed' });
  }
  for (const broken of [
    without('site_page_opened'),
    { ...good, site_section_seen: [['site_section_seen', 'top', 5]] },
  ]) {
    answers = broken;
    assert.deepEqual(await createWebsiteReader(ours, site)(span), { state: 'failed' });
  }
  answers = good;
  const alone = await createWebsiteReader(ours, null)(span);
  assert.ok(alone.state === 'read');
  assert.deepEqual(alone.allowed, { state: 'off' });
  assert.deepEqual(await createWebsiteReader(null, site)(span), { state: 'off' });
});
