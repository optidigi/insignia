-- migrate:up
-- Which products a plan with a limited number of products includes (#1332). The choice is stored per number, so a choice
-- for a plan that starts later never changes what the current plan sells:
--   {"3": {"products": ["101","102","103"], "chosen": true, "at": "2026-12-24T10:00:00.000Z"}}
--   * chosen: the store owner chose them; otherwise Insignia did (the first publishes, or the best sellers).
--   * at: when they were stored.
-- Additive, with a constant default: images before this one never see the columns. They know only free_product_id, one
-- product for one place. The current image writes it together with "1", and reads it first, so a choice made by an older
-- image running beside it or after a rollback counts. No backfill for the same reason.
ALTER TABLE public.merchant_preferences
  ADD COLUMN included_products jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN included_products_generation bigint,
  ADD CONSTRAINT merchant_preferences_included_products CHECK (
    jsonb_typeof(included_products) = 'object' AND octet_length(included_products::text) <= 262144
    AND (included_products = '{}'::jsonb OR included_products_generation > 0) IS TRUE
  );

-- migrate:down
-- Run only after images that use it are gone. The choice for one place stays in free_product_id.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.merchant_preferences WHERE included_products - '1' <> '{}'::jsonb) THEN
    RAISE EXCEPTION 'Retain included product selections during rollback';
  END IF;
END
$$;
ALTER TABLE public.merchant_preferences
  DROP CONSTRAINT merchant_preferences_included_products,
  DROP COLUMN included_products_generation,
  DROP COLUMN included_products;
