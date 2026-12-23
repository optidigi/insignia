import { describe, expect, it } from 'vitest';
import { createCatalogReader, createCatalogTransport } from '../src/catalog.js';

it('reports a failed catalog connection or interrupted response as retryable without exposing transport details', async () => {
  const failure = new TypeError('private transport details');
  const requests: (typeof fetch)[] = [
    () => {
      throw failure;
    },
    async () => {
      throw failure;
    },
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(failure);
          },
        }),
      ),
  ];
  for (const fetchImpl of requests) {
    const reader = createCatalogTransport({ shop: 'example.myshopify.com', accessToken: 'synthetic', fetchImpl });
    await expect(reader.read('list', { first: 1 })).rejects.toMatchObject({
      name: 'ShopifyAdminUnavailableError',
      reason: 'network',
      transient: true,
      message: 'Catalog read failed',
    });
  }
});

const id = 'gid://shopify/Product/42';
const product = {
  id,
  title: 'Synthetic shirt',
  status: 'DRAFT',
  featuredMedia: { preview: { image: { url: 'https://cdn.shopify.com/synthetic.png', altText: null } } },
  variants: {
    nodes: [{ id: 'gid://shopify/ProductVariant/77', title: 'Blue / L', image: null }],
    pageInfo: { hasNextPage: true },
  },
};

it('reads the product’s page in the store and Shopify’s preview of it, and keeps only a plain https address', async () => {
  const read = async (pages: object) => {
    const raw = { ...product, ...pages, variants: { ...product.variants, pageInfo: { hasNextPage: false } } };
    const found = await createCatalogReader({ read: async <T>() => ({ product: raw }) as T }).get(id);
    return [found?.onlineStoreUrl, found?.onlineStorePreviewUrl];
  };
  const live = 'https://shirts.example.test/products/shirt';
  const preview = 'https://token-1.shopifypreview.com/products_preview?preview_key=1&_bt=2';
  expect(await read({ onlineStoreUrl: live, onlineStorePreviewUrl: preview })).toEqual([live, preview]);
  expect(await read({ onlineStoreUrl: null, onlineStorePreviewUrl: null })).toEqual([null, null]);
  expect(
    await read({ onlineStoreUrl: 'javascript:alert(1)', onlineStorePreviewUrl: 'https://a:b@shirts.example.test/' }),
  ).toEqual([null, null]);
});

it('retains Shopify ImageSource identities for featured, variant and product media images without substituting MediaImage file ids', async () => {
  const photo = {
    id: 'gid://shopify/ImageSource/12',
    url: 'https://cdn.shopify.com/source.png',
    altText: null,
    width: 800,
    height: 900,
  };
  const raw = {
    ...product,
    featuredMedia: { preview: { image: photo } },
    variants: { nodes: [{ ...product.variants.nodes[0], image: photo }], pageInfo: { hasNextPage: false } },
    media: {
      nodes: [{ __typename: 'MediaImage', id: 'gid://shopify/MediaImage/99', image: photo }],
      pageInfo: { hasNextPage: false },
    },
  };
  const reader = createCatalogReader({
    async read<T>(): Promise<T> {
      return { product: raw } as T;
    },
  });
  const result = await reader.get(id);
  expect(result?.image?.id).toBe(photo.id);
  expect(result?.variants[0]?.image?.id).toBe(photo.id);
  expect(result?.images?.[0]).toMatchObject({ revisionId: 'image_12', image: { id: photo.id } });
  raw.media.nodes[0]!.image = { ...photo, id: 'gid://shopify/MediaImage/99' };
  await expect(reader.get(id)).rejects.toThrow('image identity');
});

describe('bounded Admin catalog reader', () => {
  it('paginates the whole catalog without its variants', async () => {
    const calls: { operation: string; variables: Record<string, unknown> }[] = [];
    const reader = createCatalogReader({
      async read<T>(operation: 'list' | 'detail' | 'currency', variables: Record<string, unknown>): Promise<T> {
        calls.push({ operation, variables });
        return { products: { nodes: [product], pageInfo: { hasNextPage: true, endCursor: 'next' } } } as T;
      },
    });
    const page = await reader.list({ first: 1, search: 'shirt', after: 'previous' });
    expect(page.nextCursor).toBe('next');
    expect(page.products[0]).toMatchObject({ id, title: 'Synthetic shirt', variants: [], variantsTruncated: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.operation).toBe('list');
    expect(calls[0]?.variables).toEqual({ first: 1, after: 'previous', search: 'shirt' });
  });

  it('rejects response identity drift and unbounded pagination', async () => {
    const reader = createCatalogReader({
      async read<T>(): Promise<T> {
        return { product } as T;
      },
    });
    await expect(reader.get('gid://shopify/Product/43')).rejects.toThrow('identity mismatch');
    await expect(reader.list({ first: 21 })).rejects.toThrow('pagination');
    await expect(reader.get('https://example.test')).rejects.toThrow('Invalid product ID');
  });

  it('loads a ninth variant through bounded detail pagination and rejects repeated cursors', async () => {
    const first = Array.from({ length: 8 }, (_, index) => ({
      id: `gid://shopify/ProductVariant/${index + 1}`,
      title: `Synthetic ${index + 1}`,
      image: null,
    }));
    const calls: unknown[] = [];
    const reader = createCatalogReader({
      async read<T>(_operation: 'list' | 'detail' | 'currency', variables: Record<string, unknown>): Promise<T> {
        calls.push(variables.after);
        return {
          product: {
            ...product,
            variants: variables.after
              ? {
                  nodes: [{ id: 'gid://shopify/ProductVariant/9', title: 'Ninth', image: null }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                }
              : { nodes: first, pageInfo: { hasNextPage: true, endCursor: 'cursor-1' } },
          },
        } as T;
      },
    });
    const detail = await reader.get(id);
    expect(detail?.variants).toHaveLength(9);
    expect(detail?.variantsTruncated).toBe(false);
    expect(calls).toEqual([null, 'cursor-1']);
    const repeated = createCatalogReader({
      async read<T>(): Promise<T> {
        return {
          product: { ...product, variants: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'repeat' } } },
        } as T;
      },
    });
    await expect(repeated.get(id)).rejects.toThrow('pagination');
  });
});

it('R2 mixed ACTIVE/UNLISTED catalog pages and detail retain legal status and bounded pagination', async () => {
  const calls: unknown[] = [];
  const unlisted = {
    ...product,
    status: 'UNLISTED',
    variants: { ...product.variants, pageInfo: { hasNextPage: false } },
  };
  const reader = createCatalogReader({
    async read<T>(operation: 'list' | 'detail' | 'currency', variables: Record<string, unknown>): Promise<T> {
      calls.push({ operation, variables });
      return (
        operation === 'list'
          ? {
              products: {
                nodes: [{ ...unlisted, id: 'gid://shopify/Product/43', status: 'ACTIVE' }, unlisted],
                pageInfo: { hasNextPage: true, endCursor: 'bounded-next' },
              },
            }
          : { product: unlisted }
      ) as T;
    },
  });
  const page = await reader.list({ first: 2 });
  expect(page.products.map((p) => p.status)).toEqual(['ACTIVE', 'UNLISTED']);
  expect(page.nextCursor).toBe('bounded-next');
  expect(await reader.get(id)).toMatchObject({ status: 'UNLISTED', variantsTruncated: false });
  expect(calls).toHaveLength(2);
  await expect(reader.list({ first: 21 })).rejects.toThrow('pagination');
});

it('R2 genuinely unknown catalog status remains a whole-response error', async () => {
  const bad = { ...product, status: 'UNSUPPORTED_SYNTHETIC_STATUS' };
  const reader = createCatalogReader({
    async read<T>(): Promise<T> {
      return { product: bad, products: { nodes: [bad], pageInfo: { hasNextPage: false, endCursor: null } } } as T;
    },
  });
  await expect(reader.list()).rejects.toThrow('Invalid catalog product');
  await expect(reader.get(id)).rejects.toThrow('Invalid catalog product');
});

const whole = { ...product, variants: { ...product.variants, pageInfo: { hasNextPage: false } } };

it('projects real tags and collections, distinguishes unavailable metadata, and exposes collection truncation', async () => {
  const raw = {
    ...whole,
    tags: ['shirts'],
    collections: { nodes: [{ id: 'gid://shopify/Collection/123', title: 'Shirts' }], pageInfo: { hasNextPage: true } },
  };
  const reader = (value: unknown) =>
    createCatalogReader({
      async read<T>(): Promise<T> {
        return { product: value } as T;
      },
    });
  const result = await reader(raw).get(id);
  expect(result).toMatchObject({
    tags: ['shirts'],
    collections: [{ id: 'gid://shopify/Collection/123', title: 'Shirts' }],
    collectionsTruncated: true,
  });
  const missing = await reader(whole).get(id);
  expect(missing?.tags).toBeUndefined();
  expect(missing?.collections).toBeUndefined();
  await expect(reader({ ...raw, tags: ['shirts', 'shirts'] }).get(id)).rejects.toThrow('assignment');
  await expect(reader({ ...raw, collections: { ...raw.collections, pageInfo: {} } }).get(id)).rejects.toThrow(
    'assignment',
  );
});

it('keeps image dimensions and option axes from the provider without inventing missing metadata', async () => {
  const raw = {
    ...whole,
    featuredMedia: {
      preview: { image: { url: 'https://cdn.shopify.com/photo.png', altText: 'Front', width: 1200, height: 1600 } },
    },
    options: [
      {
        id: 'gid://shopify/ProductOption/8',
        name: 'Size',
        optionValues: [{ id: 'gid://shopify/ProductOptionValue/9', name: 'M' }],
      },
    ],
    media: {
      nodes: [
        {
          __typename: 'MediaImage',
          id: 'gid://shopify/MediaImage/10',
          image: {
            id: 'gid://shopify/ProductImage/12',
            url: 'https://cdn.shopify.com/back.png',
            altText: 'Back',
            width: 1200,
            height: 1600,
          },
        },
        { __typename: 'Video' },
      ],
      pageInfo: { hasNextPage: false },
    },
  };
  const reader = createCatalogReader({
    async read<T>(): Promise<T> {
      return { product: raw } as T;
    },
  });
  const value = await reader.get(id);
  expect(value?.image).toMatchObject({ width: 1200, height: 1600, alt: 'Front' });
  expect(value?.options).toEqual([{ id: 'gid://shopify/ProductOption/8', name: 'Size', values: ['M'] }]);
  expect(value?.images).toEqual([
    {
      revisionId: 'image_12',
      image: {
        id: 'gid://shopify/ProductImage/12',
        url: 'https://cdn.shopify.com/back.png',
        width: 1200,
        height: 1600,
        alt: 'Back',
      },
    },
  ]);
  expect(value?.imagesTruncated).toBe(false);
});

it('reads and projects Shopify option-value colour facts through the real catalog transport', async () => {
  const { createCatalogTransport } = await import('../src/catalog.js');
  const requests: string[] = [];
  const raw = {
    ...product,
    variants: {
      nodes: [
        {
          id: 'gid://shopify/ProductVariant/77',
          title: 'Ocean / L',
          image: null,
          selectedOptions: [
            { name: 'Colour', value: 'Ocean', optionValue: { swatch: { color: '#123456' } } },
            { name: 'Size', value: 'L', optionValue: { swatch: null } },
          ],
        },
      ],
      pageInfo: { hasNextPage: false },
    },
  };
  const reader = createCatalogReader(
    createCatalogTransport({
      shop: 'synthetic.myshopify.com',
      accessToken: 'synthetic-token',
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(String(init?.body)) as { query: string };
        requests.push(payload.query);
        return new Response(JSON.stringify({ data: { product: raw } }), {
          headers: { 'Content-Type': 'application/json' },
        });
      },
    }),
  );
  const result = await reader.get(id);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatch(/selectedOptions\s*\{\s*name value optionValue\s*\{\s*swatch\s*\{\s*color\s*\}/);
  expect(result?.variants[0]?.selectedOptions).toEqual([
    { name: 'Colour', value: 'Ocean', swatch: { color: '#123456' } },
    { name: 'Size', value: 'L' },
  ]);
});

it('omits absent, image-only and invalid swatch colours without guessing from the option label', async () => {
  for (const swatch of [null, { color: null }, { image: { id: 'gid://shopify/MediaImage/1' } }, { color: 'Blue' }]) {
    const reader = createCatalogReader({
      async read<T>(): Promise<T> {
        return {
          product: {
            ...product,
            variants: {
              nodes: [
                {
                  id: 'gid://shopify/ProductVariant/77',
                  title: 'Blue',
                  image: null,
                  selectedOptions: [{ name: 'Colour', value: 'Blue', optionValue: { swatch } }],
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        } as T;
      },
    });
    expect((await reader.get(id))?.variants[0]?.selectedOptions).toEqual([{ name: 'Colour', value: 'Blue' }]);
  }
});

it('lists the Shopify variant count while fetching only the first eight variants', async () => {
  const { createCatalogTransport } = await import('../src/catalog.js');
  const requests: string[] = [];
  let raw: Record<string, unknown> = { ...product, variantsCount: { count: 42, precision: 'EXACT' } };
  const reader = createCatalogReader(
    createCatalogTransport({
      shop: 'synthetic.myshopify.com',
      accessToken: 'synthetic-token',
      fetchImpl: async (_url, init) => {
        requests.push((JSON.parse(String(init?.body)) as { query: string }).query);
        return Response.json({ data: { nodes: [raw] } });
      },
    }),
  );
  expect((await reader.rows(['42']))[0]?.variantsCount).toEqual({ count: 42, precision: 'EXACT' });
  expect(requests[0]).toMatch(/variantsCount\s*\{\s*count precision\s*\}/);
  raw = { ...product, variantsCount: { count: 10000, precision: 'AT_LEAST' } };
  expect((await reader.rows(['42']))[0]?.variantsCount).toEqual({
    count: 10000,
    precision: 'AT_LEAST',
  });
  // A missing count stays unknown rather than being guessed.
  raw = { ...product };
  expect((await reader.rows(['42']))[0]?.variantsCount).toBeUndefined();
  for (const variantsCount of [
    { count: -1, precision: 'EXACT' },
    { count: 3, precision: 'ROUGH' },
    { count: 1.5, precision: 'EXACT' },
  ]) {
    raw = { ...product, variantsCount };
    await expect(reader.rows(['42'])).rejects.toThrow('variant count');
  }
});

describe('product identity read (#713)', () => {
  it('asks Shopify once for only the product id and shop currency, without variant pages', async () => {
    const bodies: { query: string; variables: Record<string, unknown> }[] = [];
    const transport = createCatalogTransport({
      shop: 'example.myshopify.com',
      accessToken: 'synthetic',
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            data: { product: { id, title: 'Team hoodie', isGiftCard: true }, shop: { currencyCode: 'EUR' } },
          }),
        );
      },
    });
    expect(await createCatalogReader(transport).productIdentity(id)).toEqual({
      product: { id, title: 'Team hoodie', isGiftCard: true },
      shopCurrency: 'EUR',
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.variables).toEqual({ id });
    expect(bodies[0]?.query.replace(/\s+/g, ' ')).toBe(
      'query M5001ProductIdentity($id: ID!) { product(id: $id) { id title isGiftCard } shop { currencyCode } }',
    );
  });

  it('reports a missing product as null and rejects an invalid currency or product shape', async () => {
    const reader = (data: unknown) => createCatalogReader({ read: async <T>() => data as T }).productIdentity(id);
    expect(await reader({ product: null, shop: { currencyCode: 'USD' } })).toEqual({
      product: null,
      shopCurrency: 'USD',
    });
    await expect(reader({ product: { id }, shop: { currencyCode: 'usd' } })).rejects.toThrow('Invalid shop currency');
    await expect(
      reader({ product: { id: 'gid://shopify/Collection/1' }, shop: { currencyCode: 'USD' } }),
    ).rejects.toThrow('Invalid catalog product');
    await expect(reader({ shop: { currencyCode: 'USD' } })).rejects.toThrow('Invalid catalog response');
    await expect(createCatalogReader({ read: async <T>() => ({}) as T }).productIdentity('42')).rejects.toThrow(
      'Invalid product ID',
    );
  });

  it('#945: a partial error with a null product is a failed read, never a missing product', async () => {
    // Shopify answers 200 with `errors` beside `data` when a field is denied. A null product there says
    // nothing about the product, so it must not free a Free slot.
    const transport = createCatalogTransport({
      shop: 'example.myshopify.com',
      accessToken: 'synthetic',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }],
            data: { product: null, shop: { currencyCode: 'EUR' } },
          }),
        ),
    });
    await expect(createCatalogReader(transport).productIdentity(id)).rejects.toMatchObject({
      kind: 'graphql_error',
      transient: false,
    });
  });
});

describe('variant-heavy product detail (#913)', () => {
  const variantNodes = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `gid://shopify/ProductVariant/${from + index}`,
      title: `Synthetic ${from + index}`,
      selectedOptions: [{ name: 'Size', value: `S${from + index}`, optionValue: { swatch: null } }],
      image: null,
    }));
  const metadata = {
    options: [{ id: 'gid://shopify/ProductOption/1', name: 'Size', optionValues: [{ name: 'S1' }] }],
    media: { nodes: [], pageInfo: { hasNextPage: false } },
    tags: ['synthetic'],
    collections: { nodes: [{ id: 'gid://shopify/Collection/1', title: 'Shirts' }], pageInfo: { hasNextPage: false } },
  };
  function shopifyProduct(total: number, mutate?: (page: number, data: Record<string, unknown>) => void) {
    const bodies: { query: string; variables: Record<string, unknown> }[] = [];
    const transport = createCatalogTransport({
      shop: 'example.myshopify.com',
      accessToken: 'synthetic',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
        bodies.push(body);
        const offset = body.variables.after === null ? 0 : Number(String(body.variables.after).slice(1));
        const size =
          (body.query.match(/variants\(first: (\d+)/)?.[1] ?? '') === '100' ? 100 : Number(body.variables.first);
        const count = Math.max(0, Math.min(size, total - offset));
        const end = offset + count;
        const variants = {
          nodes: variantNodes(offset + 1, count),
          pageInfo: { hasNextPage: end < total, endCursor: end < total ? `c${end}` : null },
        };
        // Like Shopify, the variants-only query answers with just the fields it selects.
        const data = {
          product: body.query.startsWith('query M5001ProductVariants(')
            ? { id: product.id, title: product.title, status: product.status, variants }
            : { ...product, ...metadata, variants },
        };
        mutate?.(bodies.length, data);
        return Response.json({ data });
      },
    });
    return { reader: createCatalogReader(transport), bodies };
  }

  it('reads all 250 variants in two Shopify calls: the detail page and one variants-only page', async () => {
    const { reader, bodies } = shopifyProduct(250);
    const detail = await reader.get(id);
    expect(detail?.variants.map((variant) => variant.id)).toEqual(variantNodes(1, 250).map((variant) => variant.id));
    expect(detail?.variants[249]?.selectedOptions).toEqual([{ name: 'Size', value: 'S250' }]);
    expect(detail?.variantsTruncated).toBe(false);
    // The metadata is page 1's: the variants-only page carries none.
    expect(detail).toMatchObject({
      image: { url: product.featuredMedia.preview.image.url },
      options: [{ id: 'gid://shopify/ProductOption/1', name: 'Size', values: ['S1'] }],
      images: [],
      imagesTruncated: false,
      tags: ['synthetic'],
      collections: metadata.collections.nodes,
      collectionsTruncated: false,
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.variables).toEqual({ id, after: null });
    expect(bodies[0]?.query).toContain('media(first: 100)');
    expect(bodies[1]?.variables).toEqual({ id, after: 'c100', first: 150 });
    // The continuation asks for no product metadata, which the first page already returned.
    expect(bodies[1]?.query).not.toMatch(/media|collections|options \{|featuredMedia|tags/);
    expect(bodies[1]?.query).toMatch(
      /product\(id: \$id\) \{ id title status variants\(first: \$first, after: \$after\)/,
    );
  });

  it('asks each continuation for the variant fields of the detail read, so its cost stays bounded', async () => {
    const { reader, bodies } = shopifyProduct(250);
    await reader.get(id);
    const node = (query = '') =>
      query.replace(/\s+/g, ' ').match(/variants\([^)]*\) \{ nodes \{ (.*?) \} pageInfo/)?.[1];
    expect(node(bodies[0]?.query)).toContain('selectedOptions');
    expect(node(bodies[1]?.query)).toBe(node(bodies[0]?.query));
  });

  it('keeps one detail call for 100 variants and still stops at 500 variants', async () => {
    const small = shopifyProduct(100);
    expect((await small.reader.get(id))?.variants).toHaveLength(100);
    expect(small.bodies).toHaveLength(1);
    const large = shopifyProduct(600);
    const detail = await large.reader.get(id);
    expect(detail?.variants).toHaveLength(500);
    expect(detail?.variantsTruncated).toBe(true);
    expect(large.bodies.map((body) => body.variables.first ?? 100)).toEqual([100, 150, 150, 100]);
  });

  it('rejects a fourth page larger than the 100 it asked for, though within the 150 of earlier pages', async () => {
    const oversize = shopifyProduct(600, (page, data) => {
      if (page === 4)
        (data.product as { variants: { nodes: unknown[] } }).variants.nodes.push(...variantNodes(900, 50));
    });
    await expect(oversize.reader.get(id)).rejects.toThrow('Invalid catalog product');
    expect(oversize.bodies[3]?.variables.first).toBe(100);
  });

  it('rejects a continuation page larger than requested, a changed product or a vanished product', async () => {
    const oversize = shopifyProduct(250, (page, data) => {
      if (page === 2) (data.product as { variants: { nodes: unknown[] } }).variants.nodes.push(...variantNodes(900, 1));
    });
    await expect(oversize.reader.get(id)).rejects.toThrow('Invalid catalog product');
    const renamed = shopifyProduct(250, (page, data) => {
      if (page === 2) (data.product as { title: string }).title = 'Renamed';
    });
    await expect(renamed.reader.get(id)).rejects.toThrow('identity mismatch');
    const vanished = shopifyProduct(250, (page, data) => {
      if (page === 2) data.product = null;
    });
    await expect(vanished.reader.get(id)).rejects.toThrow('disappeared');
    const repeated = shopifyProduct(250, (page, data) => {
      const first = (data.product as { variants: { nodes: { id: string }[] } }).variants.nodes[0];
      if (page === 2 && first) first.id = 'gid://shopify/ProductVariant/1';
    });
    await expect(repeated.reader.get(id)).rejects.toThrow('Duplicate catalog variant identity');
  });
});

it('stops after four calls when Shopify keeps answering empty variant pages (#913)', async () => {
  let calls = 0;
  const reader = createCatalogReader({
    async read<T>(): Promise<T> {
      calls += 1;
      return {
        product: { ...product, variants: { nodes: [], pageInfo: { hasNextPage: true, endCursor: `fresh-${calls}` } } },
      } as T;
    },
  });
  expect((await reader.get(id))?.variantsTruncated).toBe(true);
  expect(calls).toBe(4);
});

describe('#945 product presence read', () => {
  const shopGid = 'gid://shopify/Shop/7';
  const ids = ['101', '9007199254740993'];
  it('asks once for the shop id and the product nodes, and splits missing from present products', async () => {
    const bodies: { query: string; variables: Record<string, unknown> }[] = [];
    const urls: string[] = [];
    const transport = createCatalogTransport({
      shop: 'example.myshopify.com',
      accessToken: 'synthetic',
      fetchImpl: async (url, init) => {
        urls.push(String(url));
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            data: { shop: { id: shopGid }, nodes: [null, { id: 'gid://shopify/Product/9007199254740993' }] },
          }),
        );
      },
    });
    expect(await createCatalogReader(transport).productPresence(shopGid, ids)).toEqual({
      deleted: ['101'],
      present: ['9007199254740993'],
    });
    expect(bodies).toHaveLength(1);
    expect(urls[0]).toMatch(/^https:\/\/example\.myshopify\.com\/admin\/api\/2026-(07|10)\/graphql\.json$/);
    expect(bodies[0]?.variables).toEqual({
      ids: ['gid://shopify/Product/101', 'gid://shopify/Product/9007199254740993'],
    });
    expect(bodies[0]?.query.replace(/\s+/g, ' ')).toBe(
      'query M5945ProductPresence($ids: [ID!]!) { shop { id } nodes(ids: $ids) { ... on Product { id } } }',
    );
  });

  it('refuses another shop, a reordered, short or non-product answer, and GraphQL errors', async () => {
    const reader = (data: unknown) =>
      createCatalogReader({ read: async <T>() => data as T }).productPresence(shopGid, ids);
    await expect(
      reader({ shop: { id: 'gid://shopify/Shop/8' }, nodes: [null, { id: 'gid://shopify/Product/9007199254740993' }] }),
    ).rejects.toThrow('shop');
    await expect(
      reader({ shop: { id: shopGid }, nodes: [{ id: 'gid://shopify/Product/9007199254740993' }, null] }),
    ).rejects.toThrow('Invalid product presence');
    await expect(reader({ shop: { id: shopGid }, nodes: [null] })).rejects.toThrow('Invalid product presence');
    await expect(reader({ shop: { id: shopGid }, nodes: [null, {}] })).rejects.toThrow('Invalid product presence');
    await expect(reader({ shop: { id: shopGid } })).rejects.toThrow('Invalid product presence');
    const partial = createCatalogTransport({
      shop: 'example.myshopify.com',
      accessToken: 'synthetic',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }],
            data: { shop: { id: shopGid }, nodes: [null, null] },
          }),
        ),
    });
    await expect(createCatalogReader(partial).productPresence(shopGid, ids)).rejects.toMatchObject({
      kind: 'graphql_error',
    });
  });

  it('accepts at most 100 distinct product numbers', async () => {
    const reader = createCatalogReader({ read: async <T>() => ({}) as T });
    const many = Array.from({ length: 101 }, (_, index) => String(index + 1));
    await expect(reader.productPresence(shopGid, many)).rejects.toThrow('Invalid product presence request');
    await expect(reader.productPresence(shopGid, ['1', '1'])).rejects.toThrow('Invalid product presence request');
    await expect(reader.productPresence(shopGid, ['01'])).rejects.toThrow('Invalid product presence request');
    await expect(reader.productPresence('gid://shopify/Shop/x', ['1'])).rejects.toThrow(
      'Invalid product presence request',
    );
  });
});

describe('configured products by number', () => {
  const nodes = [
    {
      id: 'gid://shopify/Product/101',
      title: 'Crème Hoodie',
      status: 'ARCHIVED',
      vendor: 'Acme',
      productType: 'Sweaters',
      tags: ['winter'],
      isGiftCard: true,
      featuredMedia: null,
      variantsCount: { count: 42, precision: 'EXACT' },
    },
    null,
  ];
  const bodies: { query: string; variables: Record<string, unknown> }[] = [];
  const reader = (data: unknown) =>
    createCatalogReader(
      createCatalogTransport({
        shop: 'example.myshopify.com',
        accessToken: 'synthetic',
        fetchImpl: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ data }));
        },
      }),
    );
  it('reads rows in one request without nested connections and leaves a deleted product out', async () => {
    bodies.length = 0;
    const rows = await reader({ nodes }).rows(['101', '102']);
    expect(rows).toEqual([
      {
        id: 'gid://shopify/Product/101',
        title: 'Crème Hoodie',
        status: 'ARCHIVED',
        image: null,
        variants: [],
        variantsTruncated: true,
        variantsCount: { count: 42, precision: 'EXACT' },
        tags: ['winter'],
        isGiftCard: true,
      },
    ]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.variables).toEqual({ ids: ['gid://shopify/Product/101', 'gid://shopify/Product/102'] });
    expect(bodies[0]?.query).not.toMatch(/first:/);
    expect(await reader({ nodes }).rows([])).toEqual([]);
    expect(bodies, 'nothing to read, no request').toHaveLength(1);
    await reader({ products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }).list();
    expect(bodies[1]?.query, 'nor does the whole catalog').not.toMatch(/variants|media\(|tags|collections|options/);
  });
  it('matches every word in title, vendor, type or tags, whatever the case or accents', async () => {
    for (const query of ['hoodie', 'CREME hood', 'acme winter', 'crème sweaters'])
      expect([...(await reader({ nodes }).matching(['101', '102'], query))], query).toEqual(['101']);
    for (const query of ['polo', 'hoodie polo'])
      expect([...(await reader({ nodes }).matching(['101', '102'], query))], query).toEqual([]);
  });
  it('refuses a short, reordered or foreign answer and an unbounded request', async () => {
    await expect(reader({ nodes: [null] }).rows(['101', '102'])).rejects.toThrow('Invalid catalog products');
    await expect(reader({ nodes: [...nodes].reverse() }).rows(['101', '102'])).rejects.toThrow(
      'Invalid catalog products',
    );
    await expect(reader({ nodes: [] }).rows(Array.from({ length: 21 }, (_, i) => String(i + 1)))).rejects.toThrow(
      'Invalid product numbers',
    );
  });
});
