-- migrate:up
-- After a reinstall, the product fields an earlier installation wrote in Shopify stay there. They keep the
-- product from being bought, so the worker removes them (docs/architecture/publication-flow.md). One row per
-- shop holds how far that is for its current installation:
--   * next_at: when the next page of products is due; NULL once every product was seen.
--   * after_cursor: Shopify's cursor of the last page finished; NULL starts at the first product.
--   * skipped: a page left out a product with an open publication, so the products are read once more later.
--   * rereads: how often that happened. Each time waits longer.
--   * fenced_products, fenced_until: the products whose fields are being removed. Shopify's delete has no
--     compare-and-set, so a request that timed out could still land after a newer publication wrote its fields.
--     A publication of these products is not recorded before fenced_until. fenced_until also names the fence:
--     only the worker that set it lifts it.
-- Additive: images before this migration never read or write the table.
CREATE TABLE public.leftover_product_fields (
  shop_id text PRIMARY KEY REFERENCES public.shops(shop_id),
  installation_generation bigint NOT NULL CHECK (installation_generation > 1),
  next_at timestamptz DEFAULT clock_timestamp(),
  after_cursor text CHECK (length(after_cursor) BETWEEN 1 AND 512),
  skipped boolean NOT NULL DEFAULT false,
  rereads integer NOT NULL DEFAULT 0 CHECK (rereads >= 0),
  fenced_products text[] NOT NULL DEFAULT '{}' CHECK (cardinality(fenced_products) <= 100),
  fenced_until timestamptz,
  CHECK ((fenced_until IS NULL) = (cardinality(fenced_products) = 0))
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT, INSERT, UPDATE ON public.leftover_product_fields TO insignia_queue_consume;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT ON public.leftover_product_fields TO insignia_runtime;
  END IF;
END $$;

-- The row names products, so it goes when the installation ends, whatever the worker does. The next installation
-- needs no fence of it: its first publish waits at least 30 minutes for its new Functions.
CREATE FUNCTION public.forget_leftover_product_fields() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public.leftover_product_fields WHERE shop_id = NEW.shop_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.forget_leftover_product_fields() FROM PUBLIC;
CREATE TRIGGER forget_leftover_product_fields AFTER UPDATE OF deactivated_at ON public.installation_generations
  FOR EACH ROW WHEN (NEW.deactivated_at IS NOT NULL) EXECUTE FUNCTION public.forget_leftover_product_fields();

-- Whether a product's effective publication is still the live one: it is the latest request, or every later request
-- was abandoned and the product put back exactly as it was, before any of its product fields were written
-- (ABANDON_RESTORED). A request support resolved by hand does not count: it may have written some.
CREATE FUNCTION public.publication_is_live(p_shop_id text, p_config_id text, p_effective bigint, p_latest bigint)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT p_effective = p_latest OR (p_effective < p_latest AND p_latest - p_effective = (
    SELECT count(*) FROM public.publication_operations o
    JOIN public.m5_activation_state a USING (shop_id, config_id, operation_id)
    WHERE o.shop_id = p_shop_id AND o.config_id = p_config_id
      AND o.operation_sequence > p_effective AND o.operation_sequence <= p_latest
      AND o.status = 'failed' AND o.availability_resolved_at IS NOT NULL AND a.kind = 'ABANDON_RESTORED'))
$$;
-- The same body as 20260929000400, with that check instead of the equal sequences.
DO $$
DECLARE before text := pg_get_functiondef('public.enforce_accepted_quote_insert()'::regprocedure);
DECLARE after text := replace(before, 'p.operation_sequence = c.publication_sequence',
  'public.publication_is_live(c.shop_id, c.config_id, p.operation_sequence, c.publication_sequence)');
BEGIN
  IF after = before THEN RAISE EXCEPTION 'unexpected accepted quote guard'; END IF;
  EXECUTE after;
END $$;

-- migrate:down
-- Run only after images that use these are gone. The next version starts the removal again.
DO $$ BEGIN
  EXECUTE replace(pg_get_functiondef('public.enforce_accepted_quote_insert()'::regprocedure),
    'public.publication_is_live(c.shop_id, c.config_id, p.operation_sequence, c.publication_sequence)',
    'p.operation_sequence = c.publication_sequence');
END $$;
DROP FUNCTION public.publication_is_live(text, text, bigint, bigint);
DROP TRIGGER forget_leftover_product_fields ON public.installation_generations;
DROP FUNCTION public.forget_leftover_product_fields();
DROP TABLE public.leftover_product_fields;
