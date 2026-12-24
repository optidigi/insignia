import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DurableCore } from '@insignia/database';
import type { AdminActor } from '../../src/server/admin/contracts.ts';
import type { MerchantCatalog } from '../../src/server/admin/merchant-catalog.ts';
import { createMerchantEntitlement } from '../../src/server/admin/merchant-entitlement.ts';

// #1332: the pages of the window where the store owner chooses, over a store of any size.
const actor = { tenantShopId: 'tenant', shopId: 'gid://shopify/Shop/1', installationGeneration: '1' } as AdminActor;

/** A store with this many published products, number 1 sells best. Every 100th is a cap; Shopify is asked 50 at a time. */
function store(count: number, chosen: string[]) {
  const reads = { rows: [] as number[], matching: [] as number[] };
  const { includedProducts } = createMerchantEntitlement({
    core: {
      includedProducts: {
        published: async () =>
          Array.from({ length: count }, (_, index) => ({ productId: String(index + 1), orders: count - index })),
        upcoming: async () => ({ productIds: chosen, version: 'v1' }),
      },
    } as unknown as DurableCore,
    sessions: { active: async () => {}, grant: () => {}, timeZone: async () => 'UTC' } as never,
    catalog: {
      rows: async (_actor: AdminActor, numbers: readonly string[]) => {
        reads.rows.push(numbers.length);
        return numbers.map((number) => ({
          id: `gid://shopify/Product/${number}`,
          title: Number(number) % 100 ? `Shirt ${number}` : `Cap ${number}`,
          image: null,
        }));
      },
      matching: async (_actor: AdminActor, numbers: readonly string[], query: string) => {
        reads.matching.push(numbers.length);
        return new Set(numbers.filter((number) => query === 'cap' && Number(number) % 100 === 0));
      },
    } as unknown as MerchantCatalog,
    commerce: null,
    now: () => new Date(),
  });
  return { list: (input: object) => includedProducts.list(actor, { places: 3, ...input } as never), reads };
}
const ids = (page: { products: { id: string }[] }) => page.products.map(({ id }) => id);

for (const count of [4, 60, 800])
  test(`${count} products: every one is listed once, best sellers first, 50 at a time`, async () => {
    const { list, reads } = store(count, ['1', '2', '3']);
    const first = await list({});
    assert.deepEqual(first.choice, { total: count, selected: ['1', '2', '3'], version: 'v1' });
    const all = ids(first);
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await list({ cursor });
      assert.equal(page.choice, undefined, 'the choice comes with the first page only');
      all.push(...ids(page));
      cursor = page.nextCursor;
    }
    assert.deepEqual(
      all,
      Array.from({ length: count }, (_, index) => String(index + 1)),
    );
    assert.equal(reads.rows.length, Math.ceil(count / 50));
    assert.ok(reads.rows.every((size) => size <= 50));
  });

test('a search goes through all 800 products in bounded steps', async () => {
  const { list, reads } = store(800, []);
  const found: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await list({ query: 'cap', ...(cursor && { cursor }) });
    found.push(...ids(page));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(found, ['100', '200', '300', '400', '500', '600', '700', '800']);
  assert.deepEqual(reads.matching, [250, 250, 250, 50]);
});

test('selected products from further down are read by number', async () => {
  const { list } = store(800, ['1', '799']);
  const page = await list({ ids: ['799', '12345'] });
  assert.deepEqual(ids(page), ['799'], 'only published products');
  assert.equal(page.nextCursor, null);
  assert.equal(page.choice, undefined);
});

test('the product that is being published comes first and selected, once', async () => {
  const { list } = store(60, ['1', '2', '3']);
  const added = await list({ publishing: '9000' });
  assert.equal(added.products[0]?.id, '9000');
  assert.equal(added.products[0]?.orders, 0);
  assert.deepEqual(added.choice, { total: 61, selected: ['9000', '1', '2', '3'], version: 'v1' });
  const published = await list({ publishing: '55' });
  assert.deepEqual(published.choice, { total: 60, selected: ['1', '2', '3', '55'], version: 'v1' });
});

test('a chosen product that is not published anymore is not selected, so a save drops it', async () => {
  const { list } = store(4, ['1', '777']);
  assert.deepEqual((await list({})).choice?.selected, ['1']);
});
