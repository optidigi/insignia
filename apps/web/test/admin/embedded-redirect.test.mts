import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminRedirect, embeddedHintQuery } from '../../src/server/admin/embedded-redirect.ts';

const host = Buffer.from('admin.shopify.com/store/synthetic').toString('base64');

test('admin redirects keep only the bounded Shopify host hints, never bearer or session material', () => {
  const response = adminRedirect(
    new URL(
      `https://app.example/admin?id_token=secret&hmac=h&session=s&timestamp=1&host=${host}&shop=synthetic.myshopify.com&embedded=1&locale=nl&other=x`,
    ),
    '/admin/home',
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(
    response.headers.get('location'),
    `/admin/home?${new URLSearchParams({ host, shop: 'synthetic.myshopify.com', embedded: '1', locale: 'nl' })}`,
  );
});

test('repeated, malformed or oversized hints are dropped', () => {
  for (const search of [
    '?shop=a.myshopify.com&shop=b.myshopify.com',
    '?shop=evil.example',
    '?embedded=0',
    '?locale=nl;x',
    `?host=${'a'.repeat(1025)}`,
    '?host=',
  ])
    assert.equal(embeddedHintQuery(new URL(`https://app.example/admin${search}`)), '', search);
  assert.equal(
    adminRedirect(new URL('https://app.example/admin'), '/admin/home').headers.get('location'),
    '/admin/home',
  );
});
