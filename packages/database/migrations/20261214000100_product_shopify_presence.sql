-- migrate:up
-- Product presence in Shopify (#945). A stored setup whose Shopify product was deleted is marked here
-- instead of being removed: its revisions, purchases and audit history stay as they are.
--   * shopify_deleted_at: when Insignia learned that Shopify has no such product (the products/delete
--     webhook, the worker's presence sweep, or a Free publish that found the chosen product gone). It is
--     set once and never cleared; live reads (the published-product fact, method reconciliation) skip it.
--   * shopify_checked_at: when the presence sweep last saw the product in Shopify.
-- Writing either column changes nothing else: draft_version and updated_at keep their values, and the
-- row guards (effective activation, inactive generation work, selected merchant uploads) do not fire.
-- Nullable with no default and no backfill: no table rewrite, and running images, which never read or
-- write the columns, keep working. The web role's UPDATE on product_configs is table-level, so it covers
-- the columns; the worker role's UPDATE is column-level and gains these two columns below.
ALTER TABLE public.product_configs
  ADD COLUMN shopify_deleted_at timestamptz,
  ADD COLUMN shopify_checked_at timestamptz;
-- The sweep's selection: unmarked setups, never checked first, then the oldest check.
CREATE INDEX product_configs_presence_due ON public.product_configs (shopify_checked_at NULLS FIRST, shop_id)
  WHERE shopify_deleted_at IS NULL;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT UPDATE(shopify_deleted_at, shopify_checked_at) ON public.product_configs TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
-- Run only after images that use the columns are gone; it drops every presence mark and, with the
-- columns, their grants.
DROP INDEX public.product_configs_presence_due;
ALTER TABLE public.product_configs DROP COLUMN shopify_checked_at, DROP COLUMN shopify_deleted_at;
