-- migrate:up
-- Bounds forced refreshes after Admin 401s (#912). After a 401 on an unexpired access token the worker
-- forces one refresh per credential version (#790). If Shopify keeps issuing new pairs but rejects every
-- new access token, each discovery pass would force another refresh and the credential would never reach
-- reauth-required. This column records a forced refresh:
--   * on a version whose access token a 401 expired, when it was expired (then forced_refresh_at equals
--     access_expires_at);
--   * on the version that refresh stored, when it was stored (then it is earlier than access_expires_at).
-- An ordinary refresh, an install and an exchange store NULL. A 401 on a version a forced refresh stored
-- under an hour ago marks the credential reauth-required through the refusal fleet guard instead of
-- forcing again. Nullable with no default and no backfill: no table rewrite, and running images, which
-- never read or write it, keep working. Existing grants on shop_credentials are table-level (worker, web,
-- publication hold command), so they cover the column; no grant delta and no ACL digest change.
ALTER TABLE public.shop_credentials
  ADD COLUMN forced_refresh_at timestamptz CHECK (isfinite(forced_refresh_at));

-- migrate:down
-- Run only after images that use the column are gone; it drops the forced-refresh records.
ALTER TABLE public.shop_credentials DROP COLUMN forced_refresh_at;
