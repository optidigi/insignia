import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { type Database, withTransaction } from '../../src/client/database.js';
import { createCustomerPrivacyRepository } from '../../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../../src/repositories/tenant.js';

/** A shop that Shopify can ask to erase: it has a Shopify ID and a real shop domain. */
export async function createErasableShop(db: Kysely<Database>) {
  const shopId = randomUUID();
  const shopDomain = `s${shopId.replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 12)}`).toString();
  await withTransaction(db, (tx) =>
    createTenantRepository(tx).createShop(tx, {
      shopId,
      shopDomain,
      shopifyShopId,
      externalInstallationId: 'installation-1',
    }),
  );
  return { shopId, shopDomain, shopifyShopId };
}
export type ErasableShop = Awaited<ReturnType<typeof createErasableShop>>;
export const uninstallShop = (db: Kysely<Database>, shop: ErasableShop) =>
  withTransaction(db, (tx) => createTenantRepository(tx).deactivateCurrent(tx, shop.shopId, '1'));
export const reinstallShop = (db: Kysely<Database>, shop: ErasableShop) =>
  withTransaction(db, (tx) => createTenantRepository(tx).startInstallation(tx, shop.shopId, 'installation-2'));
/** Shopify's `shop/redact` for an uninstalled shop. */
export async function eraseShop(db: Kysely<Database>, shop: ErasableShop) {
  const inbox = await createShopifyWebhookRepository(db).receive({
    shopDomain: shop.shopDomain,
    topic: 'shop/redact',
    apiVersion: '2026-07',
    deliveryId: randomUUID(),
    triggeredAt: new Date(),
    eventId: null,
    name: null,
    rawBody: Buffer.from(JSON.stringify({ shop_id: shop.shopifyShopId, shop_domain: shop.shopDomain })),
  });
  return createCustomerPrivacyRepository(db).processInbox(inbox.id);
}
