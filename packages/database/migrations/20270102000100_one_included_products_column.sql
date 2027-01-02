-- migrate:up
-- The one product of a plan with one place moves from `free_product_id` into `included_products`, where every other number
-- of places already is (#1332). Apply it before the new images, which read only `included_products`. Images from before it
-- keep working: to them an empty `free_product_id` means that `included_products` has the answer, and they write both.
-- They let a `free_product_id` that differs win, as a choice of the owner, so that is what moves.
UPDATE public.merchant_preferences p SET
  included_products = CASE
    WHEN p.included_products_generation > p.free_product_generation
      OR (p.included_products_generation = p.free_product_generation
        AND p.included_products #>> '{1,products,0}' = p.free_product_id)
      THEN p.included_products
    ELSE CASE WHEN p.included_products_generation = p.free_product_generation
        THEN p.included_products ELSE '{}'::jsonb END
      || jsonb_build_object('1', jsonb_build_object(
        'products', jsonb_build_array(p.free_product_id), 'chosen', true, 'at', p.updated_at))
  END,
  included_products_generation = greatest(p.included_products_generation, p.free_product_generation),
  free_product_id = NULL,
  free_product_generation = NULL
WHERE p.free_product_id IS NOT NULL;

-- migrate:down
UPDATE public.merchant_preferences SET
  free_product_id = included_products #>> '{1,products,0}',
  free_product_generation = included_products_generation
WHERE included_products ? '1';
