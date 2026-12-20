import { createHash, randomUUID } from 'node:crypto';
import { type DatabaseExecutor, withTransaction } from '../../../../packages/database/dist/client/database.js';
import { PgAcceptedQuoteRepository } from '../../../../packages/database/dist/repositories/accepted-quote.js';
import {
  CONFIG_DRAFT_STORAGE_VERSION,
  createConfigRepositoryInternal,
} from '../../../../packages/database/dist/repositories/config.js';
import { createPublicationRepository } from '../../../../packages/database/dist/repositories/publication.js';
import { createTenantRepository } from '../../../../packages/database/dist/repositories/tenant.js';
import {
  publishShop,
  purchaseOffer,
  purchaseQuote,
} from '../../../../packages/database/test/support/purchase-setup.ts';
import { canonicalDesignIdentity } from '../../../../packages/domain/dist/index.js';

const repositories = {
  withTransaction,
  CONFIG_DRAFT_STORAGE_VERSION,
  createConfigRepositoryInternal,
  createPublicationRepository,
};

/** The database tests' accepted purchase on the built package, for a real design `group` the worker can compare.
 * Setup runs only as the isolated database owner. */
export async function purchaseFixture(db: DatabaseExecutor) {
  const shopId = randomUUID();
  await withTransaction(db, (tx) =>
    createTenantRepository(tx).createShop(tx, { shopId, shopDomain: `${shopId}.myshopify.com` }),
  );
  const shop = await publishShop(repositories, db, { shopId, generation: '1' }, { productId: '101' });
  const group: Parameters<typeof canonicalDesignIdentity>[0] = {
    version: 'm2-customization-group-v1',
    shopId,
    productId: shop.productId,
    configRevisionId: shop.revisionId,
    revisionContentHash: shop.contentHash,
    design: {
      placements: [
        {
          placementId: 'front',
          methodId: 'method',
          stepId: 'step',
          artwork: { kind: 'revision', revisionId: randomUUID() },
        },
      ],
      options: [],
    },
    variants: [
      { variantId: '1', quantity: 1 },
      { variantId: '2', quantity: 1 },
    ],
  };
  const quote = purchaseQuote(shop, createHash('sha256').update(canonicalDesignIdentity(group)).digest('hex'));
  const { input, authorization } = purchaseOffer(shop, quote);
  await new PgAcceptedQuoteRepository(db).accept(input, async () => ({ quote, authorization }));
  return { ...shop, quote, authorization, group };
}
