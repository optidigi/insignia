import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type App, startApp } from './app.mts';

const origin = 'https://dashboard.example.com';
let app: App;
before(async () => {
  app = await startApp('astro.config.ts', {
    INSIGNIA_DASHBOARD_ACCESS_TEAM: 'example.cloudflareaccess.com',
    INSIGNIA_DASHBOARD_ACCESS_AUDIENCE: 'a'.repeat(64),
    INSIGNIA_DASHBOARD_OPERATORS: 'shamil@example.com',
    INSIGNIA_DASHBOARD_ORIGIN: origin,
    DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none',
  });
});
after(() => app?.stop());

test('nobody gets into a page of Live or Test without a login, or changes something from another site', async () => {
  const refused = async (path: string, init?: RequestInit) => {
    const response = await fetch(app.base + path, { redirect: 'manual', ...init });
    assert.deepEqual([response.status, (await response.text()).slice(0, 10)], [403, 'No access.'], path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  };
  const change = '/change?action=test-store&store=s1&to=on';
  for (const path of [
    '/',
    '/errors',
    '/merchants/s1',
    '/merchants/find?search=a',
    '/system',
    '/data',
    '/nothing',
    change,
  ])
    for (const prefix of ['', '/test']) await refused(prefix + path);
  for (const path of ['/test', '/test/live', '//test/errors', '/test//errors', '/%74est/errors', '/test/test/errors'])
    await refused(path);
  const foreign = () => app.log().split('"foreign_origin"').length - 1;
  assert.equal(foreign(), 0);
  for (const prefix of ['', '/test'])
    for (const from of ['https://evil.example', 'null', app.base])
      await refused(prefix + change, {
        method: 'POST',
        headers: { origin: from },
        body: new URLSearchParams({ a: 'b' }),
      });
  assert.equal(foreign(), 6);
  assert.equal((await fetch(`${app.base}/live`)).status, 200);
});
