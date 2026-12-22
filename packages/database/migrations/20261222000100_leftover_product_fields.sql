-- migrate:up
-- After a reinstall, the product fields an earlier installation wrote in Shopify stay there. They keep the
-- product from being bought, so the worker removes them (docs/architecture/publication-flow.md). One row per
-- shop holds how far that is for its current installation:
--   * next_at: when the next page of products is due; NULL once every product was seen.
--   * after_cursor: Shopify's cursor of the last page finished; NULL starts at the first product.
--   * skipped: a page left out a product with an open publication, so the products are read once more later.
--   * fenced_products, fenced_until: the products whose fields are being removed. Shopify's delete has no
--     compare-and-set, so a request that timed out could still land after a newer publication wrote its fields.
--     A publication of these products is not recorded before fenced_until.
-- The worker deletes the row of a shop that uninstalled, so shop erasure has nothing to do here.
-- Additive: images before this migration never read or write the table.
CREATE TABLE public.leftover_product_fields (
  shop_id text PRIMARY KEY REFERENCES public.shops(shop_id),
  installation_generation bigint NOT NULL CHECK (installation_generation > 1),
  next_at timestamptz DEFAULT clock_timestamp(),
  after_cursor text CHECK (length(after_cursor) BETWEEN 1 AND 512),
  skipped boolean NOT NULL DEFAULT false,
  fenced_products text[] NOT NULL DEFAULT '{}' CHECK (cardinality(fenced_products) <= 100),
  fenced_until timestamptz,
  CHECK ((fenced_until IS NULL) = (cardinality(fenced_products) = 0))
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.leftover_product_fields TO insignia_queue_consume;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT ON public.leftover_product_fields TO insignia_runtime;
  END IF;
END $$;

-- migrate:down
-- Run only after images that use the table are gone. The next version starts the removal again.
DROP TABLE public.leftover_product_fields;
