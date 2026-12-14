/**
 * Shopify API version policy (spec §6.10).
 *
 * - Admin GraphQL requests use {@link SHOPIFY_ADMIN_API_VERSION}.
 * - Data stored or observed at an earlier supported version stays valid: snapshots, order reads, webhook
 *   deliveries and Function identities are checked against {@link ACCEPTED_SHOPIFY_API_VERSIONS}, never
 *   against one literal. A Function's version is compared with the release build that names it.
 * - The Partner API (`PARTNER_API_VERSION`) and the app events endpoint (`SHOPIFY_USAGE_EVENT_URL`) stay on
 *   2026-07 until they are requalified; their stored identifiers (for example `partner-2026-07:` cycle IDs)
 *   are records and never renamed.
 */
export const SHOPIFY_ADMIN_API_VERSION = '2026-10' as const;
/** Versions whose stored or observed Admin data and Function identities this server accepts. */
export const ACCEPTED_SHOPIFY_API_VERSIONS = Object.freeze(['2026-07', '2026-10'] as const);
export type AcceptedShopifyApiVersion = (typeof ACCEPTED_SHOPIFY_API_VERSIONS)[number];

export function isAcceptedShopifyApiVersion(value: unknown): value is AcceptedShopifyApiVersion {
  return (ACCEPTED_SHOPIFY_API_VERSIONS as readonly unknown[]).includes(value);
}
