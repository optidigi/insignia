import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ErrorReport, TrackUsage } from '@insignia/observability';
import type { AdminActor } from '../../src/server/admin/contracts.js';
import { handleUsageEvent } from '../../src/server/admin/usage-http.ts';
import { adminActor, adminServices } from './support/fixtures.mts';

const opened = { name: 'screen_opened', properties: { screen: 'home' } };
async function send(
  body: unknown,
  { headers = {}, authenticate = async () => adminActor(), enabled = true }: SendOptions = {},
): Promise<unknown[][]> {
  const tracked: unknown[][] = [];
  const track: TrackUsage = (...event) => void tracked.push(event);
  const request = new Request('https://app.example/api/admin/events', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer online-token',
      Origin: 'https://app.example',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const response = await handleUsageEvent(request, adminServices({ authenticate }), {
    enabled,
    track,
    refused: (name) => void tracked.push(['refused', name]),
    reportError: (error, complete) => void tracked.push([error, complete]),
  });
  assert.equal(response.status, 204, 'every answer is the same');
  assert.equal(await response.text(), '');
  assert.deepEqual([...response.headers.keys()], ['cache-control'], 'nothing that makes App Bridge sign in again');
  return tracked;
}
type SendOptions = {
  headers?: Record<string, string>;
  authenticate?: () => Promise<AdminActor | null>;
  enabled?: boolean;
};

test('a browser event belongs to the store and staff member of the session', async () => {
  assert.deepEqual(await send(opened), [[{ shopId: 'tenant', staffId: 'staff' }, 'screen_opened', { screen: 'home' }]]);
});

test('a crash belongs to the store of the session, never to the staff member', async () => {
  const error = { type: 'TypeError', file: 'Gone.AbCdEf12.js', line: 1, column: 40 };
  const [sent] = await send({ error });
  const { fingerprint: _, ...report } = (sent?.[0] ?? {}) as ErrorReport;
  assert.deepEqual(report, {
    surface: 'admin',
    type: 'TypeError',
    value: 'page_crashed admin at Gone.js 1',
    place: { file: 'Gone.AbCdEf12.js', line: 1, column: 40 },
    crashed: true,
    release: undefined,
    shopId: 'tenant',
  });
  const complete = sent?.[1] as () => Promise<ErrorReport>;
  assert.deepEqual(await complete(), sent?.[0], 'without a source map the place stays as it was');
  assert.deepEqual(await send({ error: { ...error, file: '../../server/entry.js' } }), []);
  assert.deepEqual(await send({ error }, { authenticate: async () => null }), []);
});

test('anything but one listed browser event is dropped before the session is looked up', async () => {
  const authenticate = () => assert.fail('no work for a refused body');
  for (const body of [
    { name: 'order_recorded', properties: { result: 'MATCHED', test_order: false, artwork_to_follow: false } },
    { name: 'product_published', properties: { first: true } },
    { name: 'order_card_opened', properties: {} },
    { name: 'artwork_email_sent', properties: {} },
    { name: 'store_uninstalled', properties: {} },
    [opened],
    [opened, opened],
    'not json',
    '',
    `${JSON.stringify(opened)}${' '.repeat(1024)}`,
  ])
    assert.deepEqual(await send(body, { authenticate }), [], JSON.stringify(body));
  assert.deepEqual(await send(opened, { authenticate, enabled: false }), [], 'tracking is off');
  assert.deepEqual(await send(opened, { authenticate, headers: { Origin: 'https://evil.example' } }), []);
  assert.deepEqual(await send(opened, { authenticate, headers: { 'Content-Type': 'text/plain' } }), []);
});

test('of one of our events that is refused only the name is logged, and only for a valid session', async () => {
  for (const body of [
    { ...opened, properties: { screen: 'home', url: 'https://example.com' } },
    { ...opened, properties: { screen: 'Shirt for Jan' } },
    { ...opened, shopId: 'another', staffId: 'another' },
    { ...opened, once: 'a' },
  ]) {
    assert.deepEqual(await send(body), [['refused', 'screen_opened']], JSON.stringify(body));
    assert.deepEqual(await send(body, { authenticate: async () => null }), []);
  }
  assert.deepEqual(await send({ name: 'publish_refused', properties: { code: 'PLAN_FEATURE_REQUIRED' } }), [
    ['refused', 'publish_refused'],
  ]);
});

test('without a valid session nothing is counted', async () => {
  assert.deepEqual(await send(opened, { authenticate: async () => null }), []);
  assert.deepEqual(await send(opened, { authenticate: async () => adminActor({ expiresAtMs: 1 }) }), []);
  assert.deepEqual(await send(opened, { authenticate: async () => Promise.reject(new Error('Shopify is busy')) }), []);
});
