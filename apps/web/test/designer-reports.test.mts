import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import type { UsageTracking } from '@insignia/observability';
import { usageTrackingOff } from '@insignia/observability';
import { createProductionDesignerReports, withDesignerUsage } from '../src/server/buyer/usage-http.ts';

const secret = 'synthetic-secret';
const env = {
  SHOPIFY_CLIENT_ID: 'synthetic-client',
  SHOPIFY_CLIENT_SECRET: secret,
  APP_URL: 'https://app.example',
  ARTWORK_PROXY_PATH_PREFIX: '/apps/insignia',
};
/** The address as Shopify's app proxy signs it. */
function address(shop: string, key = secret) {
  const values = { path_prefix: '/apps/insignia', shop, timestamp: String(Math.floor(Date.now() / 1000)) };
  const signed = Object.entries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join('');
  const signature = createHmac('sha256', key).update(signed).digest('hex');
  return `https://app.example/api/artwork/v1/usage?${new URLSearchParams({ ...values, signature })}`;
}
function setup(enabled = true) {
  const counted: string[] = [];
  const errors: unknown[] = [];
  const usage: UsageTracking = {
    ...usageTrackingOff,
    enabled,
    countDesigner: (shop, names) => void counted.push(`${shop.split('.')[0]} ${names}`),
    reportError: (error) => void errors.push(error),
  };
  const report = createProductionDesignerReports(usage, env);
  async function send(
    body: unknown,
    { shop = 'shirts.myshopify.com', key = secret, visitor = '198.51.100.7', type = 'application/json' } = {},
  ) {
    const response = await report(
      new Request(address(shop, key), {
        method: 'POST',
        headers: { 'Content-Type': type, 'x-insignia-client-chain': visitor },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
    assert.deepEqual([response.status, await response.text()], [204, ''], 'the answer never tells anything');
  }
  return { send, report, errors, take: () => counted.splice(0) };
}

test('one signed, listed code is counted for the store that Shopify names', async () => {
  const { send, take } = setup();
  await send({ code: 'opened' });
  await send({ code: 'left_review' }, { shop: 'mugs.myshopify.com' });
  assert.deepEqual(take(), ['shirts opened', 'mugs left_review']);
});

test('a report with details adds to several totals, and one with an unknown detail to none', async () => {
  const { send, take } = setup();
  await send({ code: 'opened', device: 'phone', language: 'nl', took: 'under_2s', from: 'saved_design' });
  await send({
    code: 'added_to_cart',
    device: 'computer',
    used: ['several_placements', 'artwork_later', 'low_resolution', 'started_new'],
  });
  await send({ code: 'opened', device: 'phone', language: 'pt' });
  await send({ code: 'left_review', device: 'tablet', used: [] });
  await send({ code: 'left_review', device: 'phone', used: [], visit: '1' });
  assert.deepEqual(take(), [
    'shirts opened,phone_opened,phone_opened_under_2s,language_nl,opened_saved_design',
    'shirts added_to_cart,computer_added_to_cart,low_resolution_seen,low_resolution_added,started_new,added_several_placements,added_artwork_later',
  ]);
});

test('a bad signature, another code, an extra field, a large body and another method count nothing', async () => {
  const { send, report, take } = setup();
  await send({ code: 'opened' }, { key: 'other-secret' });
  await send({ code: 'closed' });
  await send({ code: 'opened', visit: '1' });
  await send([{ code: 'opened' }]);
  await send('{"code":');
  await send(`{"code":"opened"${' '.repeat(600)}}`);
  await send({ code: 'opened' }, { type: 'text/plain' });
  assert.equal((await report(new Request(address('shirts.myshopify.com')))).status, 204);
  assert.deepEqual(take(), []);
});

test('a crash counts for the store and is reported with its place and nothing else', async () => {
  const { send, errors, take } = setup();
  const error = {
    type: 'TypeError',
    file: 'insignia-designer-frame.js',
    line: 2,
    column: 900,
    release: '0199aaaa-1111-7222-8333-444455556666',
  };
  await send({ error });
  await send({ error: { ...error, message: 'Jan' } });
  await send({ error }, { key: 'other-secret' });
  assert.deepEqual(take(), ['shirts error_crashed']);
  assert.equal(errors.length, 1);
  const { fingerprint, ...report } = errors[0] as Record<string, unknown>;
  assert.match(String(fingerprint), /^[a-f0-9]{64}$/);
  assert.deepEqual(report, {
    surface: 'designer',
    type: 'TypeError',
    value: 'page_crashed designer at insignia-designer-frame.js 2',
    place: { file: 'insignia-designer-frame.js', line: 2, column: 900 },
    crashed: true,
    release: '0199aaaa-1111-7222-8333-444455556666',
    shopDomain: 'shirts.myshopify.com',
  });
});

test('nothing is counted, and no page is asked to report, while there is no project key', async () => {
  const { send, take } = setup(false);
  await send({ code: 'opened' });
  assert.deepEqual(take(), []);
  const asked = (route: string, enabled: boolean) =>
    withDesignerUsage(route, new Response(), { enabled }).headers.get('X-Insignia-Usage');
  assert.deepEqual([asked('config', true), asked('config', false), asked('sessions', true)], ['2', null, null]);
});

test('one visitor and one store count only so often a minute', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T12:00:00Z') });
  const { send, take } = setup();
  for (let index = 0; index < 40; index++) await send({ code: 'opened' });
  assert.equal(take().length, 30);
  await send({ code: 'opened' }, { visitor: '203.0.113.9' });
  assert.equal(take().length, 1);
  for (let index = 0; index < 620; index++)
    await send({ code: 'opened' }, { visitor: `10.0.${index >> 8}.${index & 255}` });
  assert.equal(take().length, 600 - 31);
  await send({ code: 'opened' }, { shop: 'mugs.myshopify.com', visitor: '203.0.113.10' });
  t.mock.timers.tick(60_000);
  await send({ code: 'opened' });
  assert.deepEqual(take(), ['mugs opened', 'shirts opened']);
});
