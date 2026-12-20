import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminPageHeaders } from '../../src/server/admin/page-headers.ts';

const foundations = 'https://cdn.shopify.com/shopifycloud/admin-ui-foundations';
const url = new URL('https://insignia.example/admin/home?shop=fixture.myshopify.com');

function send(kind?: Parameters<typeof adminPageHeaders>[2]) {
  const headers = new Headers();
  const apiKey = adminPageHeaders(url, headers, kind);
  return { apiKey, headers: Object.fromEntries(headers) };
}

const policy = (img: boolean, connect: string, formAction: "'self'" | "'none'") =>
  `default-src 'none'; script-src 'self' https://cdn.shopify.com 'sha256-7Kx2FI/YDPBd7xu2wdR0JpTXl3VRA74S2DMe071cLSA=' 'sha256-xKBggZ2csD5Lp4tQr9izOLUTCZc1Nf4gged/rUHQ2+Y='; style-src 'self' 'unsafe-inline' https://cdn.shopify.com; font-src https://cdn.shopify.com; ${img ? "img-src 'self' https: data: blob:; " : ''}connect-src ${connect}; frame-ancestors https://fixture.myshopify.com https://admin.shopify.com; base-uri 'none'; form-action ${formAction}`;
const app = `'self' ${foundations}/icons/ ${foundations}/experimental/`;

test('each kind of admin document gets its own policy and the same privacy headers', () => {
  delete process.env.ARTWORK_R2_ENDPOINT;
  const expected = [
    [undefined, policy(true, app, "'self'")],
    ['storage', policy(true, app, "'self'")],
    ['not-found', policy(false, app, "'none'")],
    ['unavailable', policy(false, `${foundations}/icons/ ${foundations}/experimental/`, "'none'")],
  ] as const;
  for (const [kind, csp] of expected)
    assert.deepEqual(
      send(kind).headers,
      { 'cache-control': 'private, no-store', 'content-security-policy': csp, 'referrer-policy': 'no-referrer' },
      kind,
    );
});

test('only storage pages may also connect to a bare HTTPS artwork storage origin', () => {
  const connect = (kind?: 'storage') =>
    send(kind).headers['content-security-policy']?.match(/connect-src ([^;]*)/)?.[1];
  process.env.ARTWORK_R2_ENDPOINT = 'https://private.example/';
  assert.equal(connect('storage'), `${app} https://private.example`);
  assert.equal(connect(), app);
  for (const endpoint of [
    '',
    'private.example',
    'http://private.example',
    'https://user@private.example',
    'https://:secret@private.example',
    'https://private.example/bucket',
    'https://private.example/?a=1',
    'https://private.example/#a',
  ]) {
    process.env.ARTWORK_R2_ENDPOINT = endpoint;
    assert.equal(connect('storage'), app, endpoint);
  }
});

test('the App Bridge API key is returned only when it is usable', () => {
  for (const [configured, apiKey] of [
    ['a-Z_9', 'a-Z_9'],
    ['a'.repeat(128), 'a'.repeat(128)],
    ['a'.repeat(129), null],
    ['not a key', null],
    ['', null],
    [undefined, null],
  ] as const) {
    if (configured === undefined) delete process.env.SHOPIFY_CLIENT_ID;
    else process.env.SHOPIFY_CLIENT_ID = configured;
    assert.equal(send().apiKey, apiKey, configured);
  }
});
