import type { Kysely } from 'kysely';
import { type Database, withTransaction } from '../../src/client/database.js';
import { PgAcceptedQuoteRepository } from '../../src/repositories/accepted-quote.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../../src/repositories/config.js';
import { createPublicationRepository } from '../../src/repositories/publication.js';
import { createTestShop } from './postgres.js';
import { publishShop, purchaseOffer, purchaseQuote } from './purchase-setup.js';

const repositories = {
  withTransaction,
  CONFIG_DRAFT_STORAGE_VERSION,
  createConfigRepositoryInternal,
  createPublicationRepository,
};

/** A new shop, or the given one, with one published product and an active signing key. */
export async function publishedShop(
  db: Kysely<Database>,
  options?: Parameters<typeof publishShop>[3],
  shop?: Parameters<typeof publishShop>[2],
) {
  return publishShop(repositories, db, shop ?? (await createTestShop(db)), options);
}

/** A published shop with one signed, accepted quote. */
export async function purchaseFixture(
  db: Kysely<Database>,
  options?: Parameters<typeof publishShop>[3],
  target?: Parameters<typeof publishShop>[2],
) {
  const shop = await publishedShop(db, options, target);
  const quote = purchaseQuote(shop);
  const { input, authorization } = purchaseOffer(shop, quote);
  await new PgAcceptedQuoteRepository(db).accept(input, async () => ({ quote, authorization }));
  return { ...shop, quote, authorization };
}

/**
 * One order line carrying an Insignia marker that verification could not bind. The store records
 * only orders with markers (or an existing purchase), so fixtures of failed verification need one.
 */
export function unverifiedCustomizedLine() {
  return {
    lineId: 'gid://shopify/LineItem/1',
    productId: 'gid://shopify/Product/1',
    variantId: 'gid://shopify/ProductVariant/1',
    quantity: 1,
    currentQuantity: 1,
    originalUnitPriceMinor: '0',
    sellingPlanId: null,
    attributes: [{ key: '_insignia_line_v3', value: 'unverified-carrier' }],
  };
}
