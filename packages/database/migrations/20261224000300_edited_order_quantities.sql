-- migrate:up
-- An order that staff edited in Shopify keeps its recorded lines. This is what each of them counts now, by order line ID,
-- as the read that found the edit saw it. Only such a read has it; one stored before a rollback of this lost it.
-- Additive: images before this migration never write that exception, and show it as an order that needs review.
ALTER TABLE public.purchase_observations
  ADD COLUMN current_quantities jsonb,
  ADD CONSTRAINT purchase_observations_current_quantities
    CHECK (current_quantities IS NULL OR exception IS NOT DISTINCT FROM 'ORDER_EDITED');

-- migrate:down
-- Run only after images that use it are gone. These orders then need review again, as before.
ALTER TABLE public.purchase_observations
  DROP CONSTRAINT purchase_observations_current_quantities,
  DROP COLUMN current_quantities;
