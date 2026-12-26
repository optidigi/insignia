import { SHOP_DOMAIN } from '@insignia/application';

/**
 * Shopify requires the shop's own domain plus unified admin. A non-canonical `shop` could inject a
 * source, so it yields unified admin only.
 */
export function adminFrameAncestors(url: URL): string {
  const [shop, ...ambiguous] = url.searchParams.getAll('shop');
  return shop !== undefined && !ambiguous.length && SHOP_DOMAIN.test(shop)
    ? `frame-ancestors https://${shop} https://admin.shopify.com`
    : 'frame-ancestors https://admin.shopify.com';
}
