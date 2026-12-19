import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRequest } from 'astro/app/node';
import config, { allowedDomains } from '../astro.config.ts';
import { mutationOrigin, type OriginDenialRecorder } from '../src/server/admin/http.ts';

// Each Shopify app's public origin, from its app configuration (production and staging share one image).
const appOrigin = (profile: 'prod' | 'staging') =>
  new URL(
    /^application_url = "([^"]+)"/m.exec(
      readFileSync(new URL(`../../../shopify.app.${profile}.toml`, import.meta.url), 'utf8'),
    )?.[1] ?? '',
  ).origin;
const production = appOrigin('prod');
const staging = appOrigin('staging');

function proxied(host: string) {
  // What Traefik hands the Node server: plain HTTP with the public Host and X-Forwarded-Proto.
  return {
    method: 'PUT',
    url: '/api/admin/methods/00000000-0000-4000-8000-000000000000',
    headers: {
      host,
      'x-forwarded-proto': 'https',
      'x-forwarded-host': host,
      'x-forwarded-port': '443',
      origin: `https://${host}`,
      'sec-fetch-site': 'same-origin',
    },
    socket: {},
    on() {},
  } as unknown as Parameters<typeof createRequest>[0];
}

test('the production host is an allowed domain', () => {
  assert.deepEqual(config.security?.allowedDomains, allowedDomains);
  assert(allowedDomains.some((d) => d.hostname === new URL(production).hostname && d.protocol === 'https'));
});

test('behind the proxy an admin mutation keeps its public origin and passes the same-origin check', () => {
  const request = createRequest(proxied(new URL(production).host), { skipBody: true, allowedDomains });
  assert.equal(new URL(request.url).origin, production);
  assert.equal(mutationOrigin(request, production), true);
});

test('without the allow-list Astro falls back to localhost, which the same-origin check refuses', () => {
  const request = createRequest(proxied(new URL(production).host), { skipBody: true });
  assert.equal(new URL(request.url).hostname, 'localhost');
  assert.equal(mutationOrigin(request, production), false);
});

test('an unlisted Host does not become the request origin', () => {
  const request = createRequest(proxied('evil.example'), { skipBody: true, allowedDomains });
  assert.equal(new URL(request.url).hostname, 'localhost');
  assert.equal(mutationOrigin(request, production), false);
});

test('every Shopify app origin is an allowed domain, and the list is exactly production, staging and legacy', () => {
  assert.equal(production, 'https://app.insigniacustomizer.com');
  assert.equal(staging, 'https://app-staging.insigniacustomizer.com');
  for (const origin of [production, staging])
    assert(allowedDomains.some((d) => d.hostname === new URL(origin).hostname && d.protocol === 'https'));
  assert.deepEqual(
    allowedDomains.map((d) => `${d.protocol}://${d.hostname}`),
    [
      'https://app.insigniacustomizer.com',
      'https://app-staging.insigniacustomizer.com',
      'https://insignia-app.optidigi.nl',
    ],
  );
});

test('behind the proxy a staging admin mutation keeps its public origin and passes the same-origin check', () => {
  const denials: unknown[] = [];
  const request = createRequest(proxied(new URL(staging).host), { skipBody: true, allowedDomains });
  assert.equal(new URL(request.url).origin, staging);
  assert.equal(
    mutationOrigin(request, staging, (d) => denials.push(d)),
    true,
  );
  assert.deepEqual(denials, []);
  // Each deployment checks against its own APP_URL only.
  assert.equal(
    mutationOrigin(request, production, () => {}),
    false,
  );
});

test('a refused same-origin check is recorded with method, path and Origin host only', () => {
  const denials: Parameters<OriginDenialRecorder>[0][] = [];
  const request = new Request('http://localhost:4321/api/admin/methods?id_token=SECRET', {
    method: 'POST',
    headers: {
      origin: 'https://app-staging.insigniacustomizer.com',
      authorization: 'Bearer SECRET',
      cookie: 'session=SECRET',
    },
  });
  assert.equal(
    mutationOrigin(request, staging, (d) => denials.push(d)),
    false,
  );
  assert.deepEqual(denials, [
    { httpMethod: 'POST', path: '/api/admin/methods', originHost: 'app-staging.insigniacustomizer.com' },
  ]);
  assert.doesNotMatch(JSON.stringify(denials), /SECRET/);

  const missing: Parameters<OriginDenialRecorder>[0][] = [];
  mutationOrigin(new Request('https://evil.example/api/admin/methods', { method: 'PUT' }), staging, (d) =>
    missing.push(d),
  );
  mutationOrigin(
    new Request('https://evil.example/api/admin/methods', { method: 'PUT', headers: { origin: 'null' } }),
    staging,
    (d) => missing.push(d),
  );
  assert.deepEqual(
    missing.map((d) => d.originHost),
    ['none', 'invalid'],
  );
});

test('a throwing recorder does not change the same-origin answer', () => {
  const request = new Request('http://localhost/api/admin/methods', { method: 'POST' });
  assert.equal(
    mutationOrigin(request, staging, () => {
      throw new Error('logger down');
    }),
    false,
  );
});
