import type { AcceptedQuote, PurchaseObservation } from '@insignia/application';
import { BUYER_CART_CAPACITY, MAX_PRICE_MINOR } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src/client/database.js';
import { PgAcceptedQuoteRepository } from '../src/repositories/accepted-quote.js';
import { createPurchaseRepository } from '../src/repositories/purchase.js';
import { migrations } from './support/migrated-database.js';
import { openTestDatabase } from './support/postgres.js';
import { publishedShop } from './support/purchase-fixture.js';
import { type PublishedShop, purchaseOffer, purchaseQuote } from './support/purchase-setup.js';

const { variants: LINES, quantity: PIECES } = BUYER_CART_CAPACITY;
const down = migrations.find(({ version }) => version === '20261231001000')?.source.split('-- migrate:down')[1] ?? '';

/** One design in `lines` variants, `pieces` of each. */
function largeQuote(shop: PublishedShop, lines: number, pieces: number, unitMinor: string): AcceptedQuote {
  const quote = purchaseQuote(shop);
  const [physical] = quote.physicalGroups;
  const [group] = quote.economics.groups;
  const [line] = quote.economics.lines;
  if (!physical || !group || !line) throw new Error('fixture');
  const variants = Array.from({ length: lines }, (_, at) => ({ variantId: String(at + 1), quantity: pieces }));
  const lineTotalMinor = String(BigInt(unitMinor) * BigInt(pieces));
  const totalMinor = String(BigInt(lineTotalMinor) * BigInt(lines));
  return {
    ...quote,
    physicalGroups: [{ ...physical, variants }],
    economics: {
      ...quote.economics,
      customizedQuantity: lines * pieces,
      totalMinor,
      groups: [
        {
          ...group,
          quantity: lines * pieces,
          customizationUnitMinor: '0',
          baseTotalMinor: totalMinor,
          totalMinor,
          variants: variants.map((variant) => ({
            ...variant,
            contextualBaseMinor: unitMinor,
            contextId: 'fixture',
            buckets: [],
          })),
        },
      ],
      lines: variants.map(({ variantId }, lineIndex) => ({
        ...line,
        lineIndex,
        variantId,
        quantity: pieces,
        unitOrdinalEnd: pieces,
        unitPriceMinor: unitMinor,
        lineTotalMinor,
      })),
    },
  };
}

describe.runIf(Boolean(process.env.DATABASE_URL))('larger orders', { timeout: 30_000 }, () => {
  let db: Kysely<Database>;
  beforeAll(async () => {
    db = await openTestDatabase();
  });
  afterAll(() => db?.destroy());

  const accept = async (lines: number, pieces: number, unitMinor = '1001') => {
    const shop = await publishedShop(db);
    const quote = largeQuote(shop, lines, pieces, unitMinor);
    const { input, authorization } = purchaseOffer(shop, quote);
    await new PgAcceptedQuoteRepository(db).accept(input, async () => ({ quote, authorization }));
    return { shop, quote, authorization };
  };

  it('stores the largest quote and its order at the highest price, exactly', async () => {
    const { shop, quote, authorization } = await accept(LINES, PIECES, String(MAX_PRICE_MINOR));
    const at = '2026-10-13T10:00:00.000Z';
    const lines = quote.economics.lines.map((line) => ({
      orderLineId: `gid://shopify/LineItem/${line.lineIndex + 1}`,
      lineIndex: line.lineIndex,
      productId: shop.productId,
      variantId: line.variantId,
      quantity: line.quantity,
      unitPriceMinor: line.unitPriceMinor,
    }));
    const observation: PurchaseObservation = {
      order: {
        shopId: shop.shopId,
        installationGeneration: shop.generation,
        orderId: `gid://shopify/Order/${BigInt(`0x${shop.shopId.replaceAll('-', '').slice(0, 12)}`)}`,
        createdAt: at,
        updatedAt: at,
        observedAt: at,
        currency: 'USD',
        country: 'US',
        marketId: '42',
        totalPriceMinor: quote.economics.totalMinor,
        contextVerified: true,
        test: true,
        sourceApiVersion: '2026-07',
        edited: false,
        complete: true,
        financialStatus: 'PAID',
        cancelledAt: null,
        lines: lines.map((line) => ({
          lineId: line.orderLineId,
          productId: line.productId,
          variantId: line.variantId,
          quantity: line.quantity,
          currentQuantity: line.quantity,
          originalUnitPriceMinor: line.unitPriceMinor,
          sellingPlanId: null,
          attributes: [{ key: '_insignia_line_v3', value: 'verified-before-this-repository' }],
        })),
        transactions: [],
        refunds: [],
      },
      bindings: [
        {
          quoteId: quote.quoteId,
          authorizationSetId: authorization.setId,
          quote,
          designPayload: null,
          payloadCollectedAt: at,
          payloadExpiresAt: '2026-10-14T10:00:00.000Z',
          lines,
        },
      ],
      exception: null,
      firstPaidAt: null,
    };
    await sql`UPDATE installation_generations SET activated_at='2026-09-01' WHERE shop_id=${shop.shopId}`.execute(db);
    const purchases = createPurchaseRepository(db);
    const stored = await purchases.reconcile(observation);
    if (!('purchaseId' in stored)) throw new Error('no purchase');
    const read = await purchases.get(observation.order, stored.purchaseId);
    expect(read?.bindings[0]?.lines).toEqual(lines);
    expect(read?.bindings[0]?.economics).toMatchObject({ economics: { totalMinor: '3199999999968000000' } });

    // Going back would refuse this order, so the migration doesn't.
    await expect(db.transaction().execute((tx) => sql.raw(down).execute(tx))).rejects.toThrow(/purchase_lines/);
  });

  it('refuses one line or one piece more', async () => {
    await expect(accept(LINES, PIECES + 1)).rejects.toThrow('invalid accepted quote');
    await expect(accept(LINES + 1, 1)).rejects.toThrow();
  });
});
