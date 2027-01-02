import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SHOPIFY_APPS } from '../../packages/shopify/src/runtime-release-profile.ts';
import { PRODUCTION } from '../release/profile-fixture.mts';

const entry = new URL('../../apps/web/dist/server/entry.mjs', import.meta.url);
async function app(t: TestContext, apiKey = 'synthetic_entry_key') {
  const child = spawn(process.execPath, [entry.pathname], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: '0',
      SHOPIFY_CLIENT_ID: apiKey,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (bytes: Buffer) => {
      output += bytes.toString();
      assert(output.length < 65536, 'bounded startup output');
    });
  let base: string | undefined;
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
    base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (base) break;
    await delay(20);
  }
  assert(base, 'built web server starts');
  return base;
}

test('built application entry preserves Shopify host context and opens merchant Home', async (t) => {
  const base = await app(t);
  const context = '?host=c3ludGhldGlj&shop=synthetic.myshopify.com&embedded=1';
  const response = await fetch(base + context, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/home' + context);
  const page = await fetch(base + '/admin/home');
  assert.equal(page.status, 200);
  const body = await page.text();
  assert.match(body, /shopifycloud\/polaris-2\.0\.js/);
  assert.doesNotMatch(body, /Development preview: draft saves are local/);
});

test('built application entry gives the website two addresses, and the app neither', async (t) => {
  const base = await app(t);
  const ask = (method: string, path: string, host = 'insigniacustomizer.com') =>
    new Promise((resolve, reject) => {
      const headers = { Host: host, 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' };
      const { hostname, port } = new URL(base);
      request({ hostname, port, path, method, headers }, (response) => resolve(response.resume().statusCode))
        .on('error', reject)
        .end(method === 'POST' ? '{}' : undefined);
    });
  assert.equal(await ask('POST', '/api/site/events'), 204);
  assert.equal(await ask('POST', '/api/site/choice'), 400);
  assert.equal(await ask('POST', '/api/site/events/'), 204);
  assert.equal(await ask('POST', '/api/site/choice/'), 400);
  for (const path of [
    '/',
    '/admin/home',
    '/api/site/%2e%2e/%2e%2e/admin/home',
    '/api/site/../../admin/home',
    '/health',
  ])
    assert.equal(await ask('GET', path), 404, path);
  for (const path of ['/api/site/events', '/api/site/choice', '/api/site/events/', '/api/site/choice/'])
    assert.equal(await ask('POST', path, 'app.insigniacustomizer.com'), 404, path);
  assert.equal(await ask('GET', '/admin/home', 'app.insigniacustomizer.com'), 200);
});

test('missing merchant configuration retains 503 with actual Polaris recovery and no invented host credentials', async (t) => {
  const base = await app(t, '');
  const page = await fetch(`${base}/admin/products`);
  assert.equal(page.status, 503);
  const body = await page.text();
  assert.match(body, /<s-page[^>]*heading="Application unavailable"/);
  assert.match(body, /<s-banner[^>]*tone="critical"/);
  assert.match(body, /shopifycloud\/polaris-2\.0\.js/);
  assert.match(body, /data-admin-ready="true"/);
  assert.doesNotMatch(body, /shopify-api-key|shopifycloud\/app-bridge|<s-app-nav/);
});

const policy = JSON.parse(
  readFileSync(
    new URL('../../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json', import.meta.url),
    'utf8',
  ),
);
delete policy.plans[0].includedProducts;
for (const [reason, env, message] of [
  [
    'the Shopify app is not the release profile app',
    {
      INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
      SHOPIFY_CLIENT_ID: SHOPIFY_APPS.staging.appClientId,
      INSIGNIA_SHOPIFY_APP_ID: SHOPIFY_APPS.staging.appId,
    },
    /Release profile belongs to a different Shopify app/,
  ],
  [
    'the Free plan has no number of products',
    { INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify(policy) },
    /Invalid entitlement policy configuration/,
  ],
] as const)
  test(`built entry refuses to start when ${reason}`, async () => {
    const child = spawn(process.execPath, [entry.pathname], {
      env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (bytes: Buffer) => (output += bytes.toString()));
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    assert.notEqual(code, 0);
    assert.match(output, message);
    assert.doesNotMatch(output, /http:\/\/127\.0\.0\.1:\d+/);
  });
