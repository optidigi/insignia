import type { DurableCore } from '@insignia/database';
import {
  createCatalogReader,
  createCatalogTransport,
  type CatalogProduct as ShopifyCatalogProduct,
} from '@insignia/shopify';
import { type CatalogListInput, filteredCatalogPage } from './catalog-query.js';
import type { AdminActor, CatalogProduct } from './contracts.js';
import { productSummary } from './product-summary.js';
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
    ...(value.tags === undefined ? {} : { tags: value.tags }),
    ...(value.collections === undefined
      ? {}
      : { collections: value.collections, collectionsTruncated: value.collectionsTruncated }),
  };
}
/** Reads the store's products with the actor's own online grant, between two checks of the installation. */
export function createMerchantCatalog(
  { active, grant }: Pick<StaffSessions, 'active' | 'grant'>,
  configs: Pick<DurableCore['configs'], 'summaries'>,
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
  return {
    async list(actor: AdminActor, input: CatalogListInput) {
      return filteredCatalogPage(
        `${actor.tenantShopId}:${actor.installationGeneration}`,
        input,
        async (cursor, limit) => {
          await active(actor);
          const result = await reader(actor).list({ search: input.query, after: cursor ?? undefined, first: limit });
          await active(actor);
          const summaries = await configs.summaries(
            actor.tenantShopId,
            result.products.map((product) => product.id.split('/').at(-1)!),
          );
          await active(actor);
          const byProduct = new Map(summaries.map((summary) => [summary.productId, summary]));
          return {
            products: result.products.map((product) =>
              productSummary(project(product), byProduct.get(product.id.split('/').at(-1)!)),
            ),
            nextCursor: result.nextCursor,
            ...(result.shopCurrency === undefined ? {} : { shopCurrency: result.shopCurrency }),
          };
        },
      );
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
    async shopCurrency(actor: AdminActor) {
      await active(actor);
      const currency = await reader(actor).shopCurrency();
      await active(actor);
      return currency;
    },
  };
}
export type MerchantCatalog = ReturnType<typeof createMerchantCatalog>;
