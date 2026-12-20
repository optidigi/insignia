import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminFrameAncestors } from '../../src/server/admin/frame-ancestors.ts';

const request = (search: string) => new URL(`https://insignia.example/admin/home${search}`);

test('a valid shop may frame its embedded admin page alongside unified admin', () => {
  assert.equal(
    adminFrameAncestors(request('?embedded=1&shop=insignia-rewrite-dev.myshopify.com&host=abc')),
    'frame-ancestors https://insignia-rewrite-dev.myshopify.com https://admin.shopify.com',
  );
});

test('a missing, malformed or hostile shop falls back to unified admin only', () => {
  for (const search of [
    '',
    '?shop=',
    '?shop=evil.com',
    '?shop=x.myshopify.com.evil.com',
    '?shop=evil.com%2Fx.myshopify.com',
    '?shop=Shop.myshopify.com',
    '?shop=-shop.myshopify.com',
    '?shop=*.myshopify.com',
    '?shop=a.b.myshopify.com',
    '?shop=x.myshopify.com%20https://evil.com',
    '?shop=x.myshopify.com;%20script-src%20*',
    '?shop=x.myshopify.com%0d%0aSet-Cookie:%20a=b',
    '?shop=x.myshopify.com%0a',
    '?shop=x.myshopify.com%00',
    `?shop=${'a'.repeat(64)}.myshopify.com`,
    '?shop=evil.com&shop=x.myshopify.com',
    '?shop=a.myshopify.com&shop=b.myshopify.com',
  ]) {
    assert.equal(adminFrameAncestors(request(search)), 'frame-ancestors https://admin.shopify.com', search);
  }
});
