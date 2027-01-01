import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSiteStatistics } from '../src/server/site/statistics-http.ts';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const COMPUTER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36';
const opened = {
  event: { name: 'site_demo_opened', properties: { demo: 'editor' } },
  page: 'home',
  language: 'nl',
  source: 'search',
  consent: 'open',
};
const yes = { version: 1, language: 'nl', statistics: true, marketing: true, counting: true };
const no = { ...yes, statistics: false, marketing: false };

function setup({ enabled = true, broken = false } = {}) {
  const sent: unknown[] = [];
  const refused: string[] = [];
  const calls: string[] = [];
  const failures: unknown[] = [];
  const held = new Map<string, boolean>();
  let given = 0;
  let time = Date.parse('2027-01-01T12:00:00Z');
  const site = createSiteStatistics({
    usage: {
      enabled,
      refused: (name) => void refused.push(name),
      trackSite: (event, context) => void sent.push({ ...event, ...context }),
      reportError: ({ surface, value, shopId, shopDomain }) => void sent.push({ surface, value, shopId, shopDomain }),
    },
    visitors: async () => {
      if (broken) throw new Error('no database');
      return {
        agree: async ({ marketing }) => {
          const id = `00000000-0000-4000-8000-${String(++given).padStart(12, '0')}`;
          held.set(id, marketing);
          calls.push('agree');
          return id;
        },
        holds: async (id, { marketing }) => held.get(id) === marketing,
        withdraw: async (id) => {
          held.delete(id);
          calls.push(`withdraw ${id.slice(-1)}`);
        },
      };
    },
    recordSystemFailure: (failure) => void failures.push(failure),
    now: () => time,
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`https://insigniacustomizer.com/api/site/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': COMPUTER,
        'CF-Connecting-IP': '198.51.100.7',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return {
    calls,
    refused,
    failures,
    async send(body: unknown, headers?: Record<string, string>) {
      const response = await site.events(post('events', body, headers));
      assert.deepEqual([response.status, await response.text()], [204, ''], 'the answer never tells anything');
      return sent.splice(0);
    },
    async choose(body: unknown, visitor?: string, address?: string) {
      const response = await site.choice(
        post('choice', body, {
          ...(visitor && { Cookie: `site=1; insignia_visitor=${visitor}` }),
          ...(address && { 'CF-Connecting-IP': address }),
        }),
      );
      return { status: response.status, cookies: response.headers.getSetCookie() };
    },
    pass: (ms: number) => (time += ms),
  };
}

test('a listed event goes on with the country and the kind of device, and nothing else of the visitor', async () => {
  const { send } = setup();
  assert.deepEqual(await send(opened, { 'User-Agent': IPHONE, 'CF-IPCountry': 'NL' }), [
    {
      name: 'site_demo_opened',
      properties: { demo: 'editor' },
      page: 'home',
      language: 'nl',
      source: 'search',
      consent: 'open',
      device: 'phone',
      country: 'NL',
    },
  ]);
  const [unknown] = (await send(opened, { 'CF-IPCountry': 'XX' })) as Record<string, unknown>[];
  assert.deepEqual([unknown?.country, unknown?.device], [null, 'computer']);
});

test('made-up errors, events of stores, other fields, large bodies, bots and other methods count nothing', async () => {
  const { send, refused } = setup();
  for (const body of [
    { ...opened, event: { name: '$exception', properties: {} } },
    { ...opened, event: { name: 'store_installed', properties: {} } },
    { ...opened, event: { name: 'designer_day_counted', properties: {} } },
    { ...opened, event: { ...opened.event, properties: { demo: 'editor', store: 'x' } } },
    { ...opened, store: '3a5f3c8e-7d4b-4c57-9b57-0d7f5f0a8a11' },
    { ...opened, visitor: '1' },
    [opened],
    '{"event":',
    `${JSON.stringify(opened)}${' '.repeat(600)}`,
  ])
    assert.deepEqual(await send(body), []);
  assert.deepEqual(refused, Array(3).fill('site_demo_opened'), 'only a name on the list of the website');
  assert.deepEqual(await send(opened, { 'Content-Type': 'text/plain' }), []);
  assert.deepEqual(await send(opened, { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' }), []);
  assert.deepEqual(await setup({ enabled: false }).send(opened), []);
});

test('a crash of the page goes on with its place, without a store, and within the same limits', async () => {
  const { send } = setup();
  const crash = { error: { type: 'TypeError', file: 'home.BX-m_w1a.js', line: 3, column: 9 } };
  assert.deepEqual(await send(crash), [
    { surface: 'site', value: 'page_crashed site at home.js 3', shopId: undefined, shopDomain: undefined },
  ]);
  for (const body of [
    { ...crash, page: 'home' },
    { error: { ...crash.error, message: 'secret' } },
    { error: { ...crash.error, file: 'https://example.com/a.js' } },
  ])
    assert.deepEqual(await send(body), []);
  assert.deepEqual(await send(crash, { 'User-Agent': 'Googlebot/2.1' }), []);
  let counted = 1;
  for (let index = 0; index < 70; index++) counted += (await send(crash)).length;
  assert.equal(counted, 60);
});

test('one address counts 60 times a minute and 1,000 a day, the whole site 300 and 20,000', async () => {
  const { send, pass } = setup();
  const from = async (times: number, address: string) => {
    let counted = 0;
    for (let index = 0; index < times; index++) counted += (await send(opened, { 'CF-Connecting-IP': address })).length;
    return counted;
  };
  assert.equal(await from(70, '198.51.100.7'), 60);
  let minute = 60;
  for (let index = 1; index < 7; index++) minute += await from(60, `10.0.0.${index}`);
  assert.equal(minute, 300);
  let day = 60;
  for (let index = 1; index < 20; index++) {
    pass(60_000);
    day += await from(60, '198.51.100.7');
  }
  assert.equal(day, 1_000);
  let site = 300 + day - 60;
  for (let index = 0; index < 70; index++) {
    pass(60_000);
    for (let other = 0; other < 5; other++) site += await from(60, `10.${index}.1.${other}`);
  }
  assert.equal(site, 20_000);
  pass(24 * 60 * 60_000);
  assert.equal(await from(1, '198.51.100.7'), 1);
});

test('unusable reports take no place in the list of addresses', async () => {
  const { send } = setup();
  for (let index = 0; index < 10_000; index++)
    await send({}, { 'CF-Connecting-IP': `10.0.${index >> 8}.${index & 255}` });
  assert.equal((await send(opened)).length, 1);
});

test('a yes gives a number for six months, and a no only keeps the answer', async () => {
  const { choose, calls } = setup();
  const rules = '; Path=/; Max-Age=15552000; Secure; SameSite=Lax';
  assert.deepEqual(await choose(no), { status: 204, cookies: [`insignia_choice=1.001${rules}`] });
  assert.deepEqual(calls, []);
  assert.deepEqual(await choose(yes), {
    status: 204,
    cookies: [`insignia_visitor=00000000-0000-4000-8000-000000000001${rules}`, `insignia_choice=1.111${rules}`],
  });
});

test('withdrawing ends the number; an objection to counting alone keeps it', async () => {
  const { choose, calls } = setup();
  const id = (number: number) => `00000000-0000-4000-8000-00000000000${number}`;
  await choose(yes);
  const objected = await choose({ ...yes, counting: false }, id(1));
  assert.deepEqual(
    objected.cookies.map((cookie) => cookie.split(';')[0]),
    ['insignia_choice=1.110'],
    'six months count from the yes',
  );
  assert.deepEqual(calls.splice(0), ['agree']);
  const other = await choose({ ...yes, marketing: false }, id(1));
  assert.match(other.cookies.join(), new RegExp(`insignia_visitor=${id(2)}.*insignia_choice=1.101;`));
  assert.deepEqual(calls.splice(0), ['withdraw 1', 'agree'], 'marketing needs a number of its own');
  const withdrawn = await choose(no, id(2));
  assert.deepEqual(withdrawn.cookies[0], 'insignia_visitor=; Path=/; Max-Age=0; Secure; SameSite=Lax');
  assert.deepEqual(calls, ['withdraw 2']);
});

test('an unknown answer, too many yeses and a database that is away store nothing', async () => {
  const { choose, calls } = setup();
  for (const body of [
    { ...yes, version: 2 },
    { ...yes, recordings: true },
    { ...yes, name: 'Jan' },
    { ...no, marketing: true },
    {},
  ])
    assert.deepEqual(await choose(body), { status: 400, cookies: [] });
  for (let index = 0; index < 50; index++) assert.equal((await choose(yes)).status, 204);
  assert.deepEqual(await choose(yes), { status: 429, cookies: [] });
  assert.equal((await choose(yes, undefined, '203.0.113.9')).status, 204);
  assert.equal(calls.splice(0).length, 51);
  const away = setup({ broken: true });
  assert.deepEqual(await away.choose(yes), { status: 503, cookies: [] });
  assert.equal((await away.choose(no)).status, 204);
  assert.equal(away.failures.length, 1);
  const visitor = '00000000-0000-4000-8000-000000000001';
  assert.deepEqual(await away.choose(no, visitor), { status: 503, cookies: [] });
  assert.partialDeepStrictEqual(away.failures[1], { systemRoute: 'site-choice', errorClass: 'Error' });
  assert.doesNotMatch(JSON.stringify(away.failures), /00000000|no database/);
});

test('a withdrawal and an objection always come through, also past the limits', async () => {
  const { choose, calls } = setup();
  for (let index = 0; index < 50; index++) await choose(yes);
  calls.splice(0);
  const refused = await choose(yes, '00000000-0000-4000-8000-000000000051');
  assert.deepEqual(refused, {
    status: 429,
    cookies: ['insignia_visitor=; Path=/; Max-Age=0; Secure; SameSite=Lax'],
  });
  for (let index = 1; index < 50; index++) {
    const number = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    assert.equal((await choose({ ...no, counting: false }, number)).status, 204);
  }
  assert.equal(calls.filter((call) => call.startsWith('withdraw')).length, 50);
});
