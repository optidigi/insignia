import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filteredCatalogPage } from '../../src/server/admin/catalog-query.ts';
import type { CatalogProduct } from '../../src/shared/admin-view.ts';

const product = (index: number, state: 'not_configured' | 'published'): CatalogProduct => ({
  id: `gid://shopify/Product/${index}`,
  title: `Product ${index}`,
  status: 'ACTIVE',
  imageUrl: null,
  variants: [],
  configurationSummary: { state, methods: [], locations: [] },
});
test('configuration filters find matches beyond page one and resume inside a provider page without dropping matches', async () => {
  const first = Array.from({ length: 20 }, (_, index) => product(index + 1, 'not_configured'));
  const second = [
    product(21, 'published'),
    product(22, 'not_configured'),
    product(23, 'published'),
    product(24, 'published'),
  ];
  const read = async (cursor: string | null) =>
    cursor === null
      ? { products: first, nextCursor: 'second', shopCurrency: 'GBP' }
      : { products: second, nextCursor: null, shopCurrency: 'GBP' };
  const query = { query: '', cursor: null, limit: 2, configuration: 'published' as const };
  const page = await filteredCatalogPage('shop:1', query, read);
  assert.deepEqual(
    page.products.map((item) => item.id),
    ['gid://shopify/Product/21', 'gid://shopify/Product/23'],
  );
  assert.ok(page.nextCursor);
  assert.equal(page.shopCurrency, 'GBP');
  const next = await filteredCatalogPage('shop:1', { ...query, cursor: page.nextCursor }, read);
  assert.deepEqual(
    next.products.map((item) => item.id),
    ['gid://shopify/Product/24'],
  );
  assert.equal(next.nextCursor, null);
  assert.equal(next.shopCurrency, 'GBP');
  await assert.rejects(
    () => filteredCatalogPage('other-shop:1', { ...query, cursor: page.nextCursor }, read),
    /cursor/,
  );
  await assert.rejects(
    () => filteredCatalogPage('shop:1', { ...query, query: 'different', cursor: page.nextCursor }, read),
    /cursor/,
  );
});
test('unfiltered reads preserve provider cursor behavior and repeated scans fail explicitly', async () => {
  let observed: unknown;
  await filteredCatalogPage('shop:1', { query: '', cursor: 'original', limit: 10 }, async (...args) => {
    observed = args;
    return { products: [], nextCursor: null };
  });
  assert.deepEqual(observed, ['original', 10]);
  await assert.rejects(
    () =>
      filteredCatalogPage('shop:1', { query: '', cursor: null, limit: 20, configuration: 'published' }, async () => ({
        products: [],
        nextCursor: 'repeat',
      })),
    /advance/,
  );
});
const pagedCatalog = (pages: number, isPublished: (page: number, index: number) => boolean) => {
  const reads: (string | null)[] = [];
  const read = async (cursor: string | null, limit: number) => {
    reads.push(cursor);
    const page = cursor === null ? 0 : Number(cursor);
    return {
      products: Array.from({ length: limit }, (_, index) =>
        product(page * limit + index + 1, isPublished(page, index) ? 'published' : 'not_configured'),
      ),
      nextCursor: page + 1 < pages ? String(page + 1) : null,
    };
  };
  return { read, reads };
};
test('a full filtered page is returned with a resume cursor when the scan budget runs out before the catalog ends', async () => {
  // 20 published products first, then 600 unconfigured ones, then one more published product.
  const catalog = pagedCatalog(32, (page) => page === 0 || page === 31);
  const query = { query: '', cursor: null, limit: 20, configuration: 'published' as const };
  const page = await filteredCatalogPage('shop:1', query, catalog.read);
  assert.deepEqual(
    page.products.map((item) => item.id),
    Array.from({ length: 20 }, (_, index) => `gid://shopify/Product/${index + 1}`),
  );
  assert.ok(page.nextCursor);
  const ids: string[] = [];
  let cursor: string | null = page.nextCursor;
  for (let request = 0; cursor && request < 5; request++) {
    const next = await filteredCatalogPage('shop:1', { ...query, cursor }, catalog.read);
    ids.push(...next.products.map((item) => item.id));
    cursor = next.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(
    ids,
    Array.from({ length: 20 }, (_, index) => `gid://shopify/Product/${31 * 20 + index + 1}`),
  );
});
test('sparse matches collected before the scan budget runs out are returned with a cursor that resumes after them', async () => {
  // One published product on page 0, one on page 40; 50 provider pages in total.
  const catalog = pagedCatalog(50, (page, index) => (page === 0 || page === 40) && index === 3);
  const query = { query: '', cursor: null, limit: 20, configuration: 'published' as const };
  const first = await filteredCatalogPage('shop:1', query, catalog.read);
  assert.deepEqual(
    first.products.map((item) => item.id),
    ['gid://shopify/Product/4'],
  );
  assert.ok(first.nextCursor);
  const second = await filteredCatalogPage('shop:1', { ...query, cursor: first.nextCursor }, catalog.read);
  assert.deepEqual(
    second.products.map((item) => item.id),
    ['gid://shopify/Product/804'],
  );
  assert.equal(second.nextCursor, null);
});
