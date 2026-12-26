/** Data stored or observed at any accepted version stays valid: never check it against one literal.
 * The Partner API stays on 2026-07 until it is requalified. */
export const SHOPIFY_ADMIN_API_VERSION = '2026-10' as const;
export const ACCEPTED_SHOPIFY_API_VERSIONS = Object.freeze(['2026-07', '2026-10'] as const);
export type AcceptedShopifyApiVersion = (typeof ACCEPTED_SHOPIFY_API_VERSIONS)[number];

export function isAcceptedShopifyApiVersion(value: unknown): value is AcceptedShopifyApiVersion {
  return (ACCEPTED_SHOPIFY_API_VERSIONS as readonly unknown[]).includes(value);
}
