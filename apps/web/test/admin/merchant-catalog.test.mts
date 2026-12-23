import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { AdminActor, CatalogListInput } from '../../src/server/admin/contracts.ts';
import { createMerchantCatalog } from '../../src/server/admin/merchant-catalog.ts';

type Body = { query: string; variables: { ids: string[] } };
const actor = { shop: 'example.myshopify.com', tenantShopId: 'tenant', installationGeneration: '1' } as AdminActor;

/** `count` setups, newest first as numbers count..1; Shopify titles them "Shirt <number>" and lacks `deleted`. */
function setup(t: TestContext, count: number, deleted: string[] = []) {
  const reads: Body[] = [];
  const pages: { shopId: string; state: string | undefined }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    reads.push(body);
    return Response.json({
      data: {
        nodes: body.variables.ids.map((id) => {
          const number = id.split('/').at(-1)!;
          return deleted.includes(number)
            ? null
            : {
                id,
                title: `Shirt ${number}`,
                status: 'ACTIVE',
                vendor: '',
                productType: '',
                tags: [],
                featuredMedia: null,
                variantsCount: { count: 1, precision: 'EXACT' },
              };
        }),
      },
    });
  });
  const catalog = createMerchantCatalog(
    {
      active: async () => {},
      grant: () => ({ accessToken: 'synthetic' }),
    } as unknown as Parameters<typeof createMerchantCatalog>[0],
    {
      listProducts: async (shopId, { state, after, limit }) => {
        pages.push({ shopId, state });
        const first = after === null ? count : Number(after) - 1;
        return Array.from({ length: Math.max(0, Math.min(limit, first)) }, (_, index) => String(first - index));
      },
      summaries: async (_shopId, ids) =>
        ids.map((productId) => ({
          productId,
          draft: null,
          draftVersion: '1',
          published: false,
          inEffect: false,
          publishedPresentation: null,
        })),
    },
  );
  const list = async (input: Partial<CatalogListInput> = {}) => {
    const page = await catalog.list(actor, {
      query: '',
      cursor: null,
      limit: 20,
      configuration: 'configured',
      ...input,
    });
    return { numbers: page.products.map((product) => product.id.split('/').at(-1)), nextCursor: page.nextCursor };
  };
  return { list, reads, pages };
}

test('a page of configured products costs one read of its own rows, however many setups there are', async (t) => {
  const f = setup(t, 800);
  const first = await f.list();
  assert.deepEqual(
    first.numbers,
    Array.from({ length: 20 }, (_, index) => String(800 - index)),
  );
  assert.equal(first.nextCursor, '781');
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0]?.variables.ids.length, 20);
  assert.equal((await f.list({ cursor: '781', configuration: 'draft' })).numbers[0], '780');
  assert.deepEqual(f.pages, [
    { shopId: 'tenant', state: undefined },
    { shopId: 'tenant', state: 'draft' },
  ]);
  const last = await f.list({ cursor: '21' });
  assert.equal(last.numbers.length, 20);
  assert.equal(last.nextCursor, null, 'an exactly full last page offers no empty next one');
});

test('a product that Shopify no longer has is left out, and a store without setups reads nothing from Shopify', async (t) => {
  const f = setup(t, 3, ['2']);
  assert.deepEqual(await f.list(), { numbers: ['3', '1'], nextCursor: null });
  const empty = setup(t, 0);
  assert.deepEqual(await empty.list(), { numbers: [], nextCursor: null });
  assert.equal(empty.reads.length, 0);
});

test('a search finds a setup far down the list, loses no match between pages and stays bounded', async (t) => {
  const f = setup(t, 800);
  const old = await f.list({ query: 'shirt 602' });
  assert.deepEqual(old.numbers, ['602']);
  assert.equal(f.reads.length, 6, 'five batches of 50 and the row');
  assert.equal(old.nextCursor, '551', 'the rest is one click further');
  assert.deepEqual(await f.list({ query: 'shirt 602', cursor: '551' }), { numbers: [], nextCursor: '301' });

  const seen: (string | undefined)[] = [];
  let cursor: string | null = null;
  do {
    const page = await f.list({ query: '7', limit: 7, cursor });
    seen.push(...page.numbers);
    cursor = page.nextCursor;
  } while (cursor);
  const expected = Array.from({ length: 800 }, (_, index) => String(800 - index)).filter((n) => n.includes('7'));
  assert.deepEqual(seen, expected);
});
