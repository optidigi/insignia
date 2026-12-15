-- migrate:up
-- Stores the installation's Storefront API access token (#962). Buyer proposals, acceptances and renewals read
-- variant availability in the buyer's country with it (@inContext(country:)). The web process creates the token
-- lazily with storefrontAccessTokenCreate once the shop has granted unauthenticated_read_product_listings, and
-- replaces it after Shopify rejects it. It is sealed like the Admin pair (AES-256-GCM envelope with its key id,
-- bound to shop, generation and the 'storefront' kind), never stored in plaintext.
--   * It lives on the credential row, so shop erasure deletes it with the row, and the uninstall and
--     new-generation revocations clear it with the Admin pair.
--   * Unlike the Admin pair it does not expire and does not change with a refresh or an exchange; storing it
--     changes neither credential_version nor updated_at (the refresh claim and #790/#912 markers read them).
--   * NULL means no token: the buyer path then keeps the shop-wide Admin availability check.
-- storefront_attempted_at and storefront_attempts lease token creation across web processes: one creation (or
-- reuse of a listed token) per installation at most every 10 minutes and at most 5 per UTC day, counted in the
-- day of storefront_attempted_at. Shopify allows 100 Storefront tokens per shop.
-- Nullable columns and one constant default: no table rewrite, no backfill, no constraint. Running images, which
-- never read or write them, keep working (their revocations leave a NULL envelope NULL). Existing grants on
-- shop_credentials are table-level (worker, web, publication hold command), so they cover the columns; no grant
-- delta and no ACL digest change.
ALTER TABLE public.shop_credentials
  ADD COLUMN storefront_envelope jsonb,
  ADD COLUMN storefront_attempted_at timestamptz,
  ADD COLUMN storefront_attempts smallint NOT NULL DEFAULT 0;

-- migrate:down
-- Run only after images that use the columns are gone; it drops the stored Storefront tokens. Shopify keeps the
-- tokens themselves until the app is uninstalled; the next image that uses them lists and reuses or deletes them.
ALTER TABLE public.shop_credentials
  DROP COLUMN storefront_attempts,
  DROP COLUMN storefront_attempted_at,
  DROP COLUMN storefront_envelope;
