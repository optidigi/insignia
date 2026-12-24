import type { DurableCore } from '@insignia/database';
import {
  createCatalogReader,
  createCatalogTransport,
  type CatalogProduct as ShopifyCatalogProduct,
} from '@insignia/shopify';
import type { AdminActor, CatalogListInput, CatalogProduct } from './contracts.js';
import { productSummary } from './product-summary.ts';
import type { StaffSessions } from './staff-session.ts';

function project(value: ShopifyCatalogProduct): CatalogProduct {
  const imageRecords: { id: string; image: ShopifyCatalogProduct['image'] }[] = [
    { id: `product_${value.id.split('/').at(-1)}`, image: value.image },
    ...value.variants.map((item) => ({ id: `variant_${item.id.split('/').at(-1)}`, image: item.image })),
    ...(value.images ?? []).map((item) => ({ id: item.revisionId, image: item.image })),
  ];
  const images = imageRecords.flatMap(({ id, image }) =>
    image?.width && image?.height
      ? [{ id, url: image.url, width: image.width, height: image.height, alt: image.alt ?? '' }]
      : [],
  );
  return {
    id: value.id,
    title: value.title,
    status: value.status,
    ...(value.isGiftCard ? { isGiftCard: true as const } : {}),
    imageUrl: value.image?.url ?? null,
    variants: value.variants.map((item) => ({
      id: item.id,
      title: item.title,
      imageUrl: item.image?.url ?? null,
      selectedOptions: item.selectedOptions,
    })),
    variantsTruncated: value.variantsTruncated,
    ...(value.variantsCount === undefined ? {} : { variantsCount: value.variantsCount }),
    ...(images.length || value.images !== undefined ? { images } : {}),
    ...(value.imagesTruncated === undefined ? {} : { imagesTruncated: value.imagesTruncated }),
    ...(value.options === undefined ? {} : { options: value.options }),
    ...(value.onlineStoreUrl === undefined ? {} : { onlineStoreUrl: value.onlineStoreUrl }),
    ...(value.onlineStorePreviewUrl === undefined ? {} : { onlineStorePreviewUrl: value.onlineStorePreviewUrl }),
    ...(value.tags === undefined ? {} : { tags: value.tags }),
    ...(value.collections === undefined
      ? {}
      : { collections: value.collections, collectionsTruncated: value.collectionsTruncated }),
  };
}
/** Reads the store's products with the actor's own online grant, between two checks of the installation. */
export function createMerchantCatalog(
  { active, grant, call }: Pick<StaffSessions, 'active' | 'grant' | 'call'>,
  configs: Pick<DurableCore['configs'], 'summaries' | 'listProducts'>,
) {
  const reader = (actor: AdminActor) =>
    createCatalogReader(createCatalogTransport({ shop: actor.shop, accessToken: grant(actor).accessToken }));
  /** The product as Shopify returned it. */
  async function product(actor: AdminActor, productId: string) {
    await active(actor);
    const found = await reader(actor).get(productId);
    await active(actor);
    return found;
  }
  /** A search reads at most this many batches of 50 setups per request; its cursor continues after them. */
  const searchBatches = 5;
  /** The next setups that match, by product number, from Insignia's own records. */
  async function configuredPage(actor: AdminActor, { query, cursor, limit, configuration }: CatalogListInput) {
    const state = configuration === 'draft' || configuration === 'published' ? configuration : undefined;
    const size = query ? 50 : limit;
    const numbers: string[] = [];
    let after = cursor;
    let more = true;
    for (let batch = 0; batch < searchBatches && more && numbers.length < limit; batch++) {
      await active(actor);
      const found = await configs.listProducts(actor.tenantShopId, { state, after, limit: size + 1 });
      more = found.length > size;
      const scanned = found.slice(0, size);
      const matching = query ? await reader(actor).matching(scanned, query) : null;
      for (const number of scanned) {
        if (numbers.length === limit) {
          more = true;
          break;
        }
        after = number;
        if (!matching || matching.has(number)) numbers.push(number);
      }
    }
    return { numbers, nextCursor: more ? after : null };
  }
  async function withSummaries(actor: AdminActor, products: ShopifyCatalogProduct[]) {
    await active(actor);
    const number = (product: ShopifyCatalogProduct) => product.id.split('/').at(-1)!;
    const summaries = await configs.summaries(actor.tenantShopId, products.map(number));
    await active(actor);
    const byProduct = new Map(summaries.map((summary) => [summary.productId, summary]));
    return products.map((item) => productSummary(project(item), byProduct.get(number(item))));
  }
  return {
    /** With `configuration`, the products that have a setup, newest setup first; without, the store's whole catalog. */
    async list(actor: AdminActor, input: CatalogListInput) {
      if (input.configuration) {
        const { numbers, nextCursor } = await configuredPage(actor, input);
        await active(actor);
        return { products: await withSummaries(actor, await reader(actor).rows(numbers)), nextCursor };
      }
      await active(actor);
      const page = await reader(actor).list({
        search: input.query,
        after: input.cursor ?? undefined,
        first: input.limit,
      });
      return { products: await withSummaries(actor, page.products), nextCursor: page.nextCursor };
    },
    product,
    async get(actor: AdminActor, productId: string) {
      const found = await product(actor, productId);
      return found ? project(found) : null;
    },
    async identity(actor: AdminActor, productId: string) {
      await active(actor);
      const found = await reader(actor).productIdentity(productId);
      await active(actor);
      return found;
    },
    /** Which of up to 100 product numbers Shopify deleted; one read. */
    async presence(actor: AdminActor, productNumbers: readonly string[]) {
      await active(actor);
      const found = await reader(actor).productPresence(actor.shopId, productNumbers);
      await active(actor);
      return found;
    },
    /** These products in this order, without the ones Shopify doesn't have. */
    async rows(actor: AdminActor, productNumbers: readonly string[]) {
      await active(actor);
      const reads = [];
      for (let start = 0; start < productNumbers.length; start += 20)
        reads.push(reader(actor).rows(productNumbers.slice(start, start + 20)));
      const found = (await Promise.all(reads)).flat();
      await active(actor);
      return found;
    },
    /** Which of these product numbers match a search. */
    async matching(actor: AdminActor, productNumbers: readonly string[], query: string) {
      const found = new Set<string>();
      for (let start = 0; start < productNumbers.length; start += 50) {
        await active(actor);
        for (const number of await reader(actor).matching(productNumbers.slice(start, start + 50), query))
          found.add(number);
      }
      return found;
    },
    async shopCurrency(actor: AdminActor) {
      await active(actor);
      const currency = await call(actor, () => reader(actor).shopCurrency());
      await active(actor);
      return currency;
    },
  };
}
export type MerchantCatalog = ReturnType<typeof createMerchantCatalog>;
