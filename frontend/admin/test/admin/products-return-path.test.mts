import assert from 'node:assert/strict';
import { test } from 'node:test';
import { productEditorReturnPath } from '../../src/shared/products-return-path.ts';

test('the way back to the Products list keeps its page, and drops a cursor that is not a product number', () => {
  const page = '/admin/products?q=shirt&cursor=781&configuration=draft&trail=790&trail=781';
  assert.equal(productEditorReturnPath(page), page);
  for (const cursor of ['eyJsYXN0X2lkIjoxfQ', '0', '01', '1'.repeat(21)])
    assert.equal(
      productEditorReturnPath(`/admin/products?q=shirt&cursor=${cursor}&trail=${cursor}`),
      '/admin/products?q=shirt',
      cursor,
    );
  assert.equal(
    productEditorReturnPath('/admin/products?cursor=781&trail=eyJsYXN0X2lkIjoxfQ&trail=781'),
    '/admin/products?cursor=781',
  );
});
