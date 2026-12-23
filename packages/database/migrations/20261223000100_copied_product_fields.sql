-- migrate:up
-- Shopify's Duplicate copies Insignia's product fields too, and they keep the copy from being bought. The worker now
-- removes those as well (docs/architecture/publication-flow.md), so leftover_product_fields has a row for a first
-- installation too, and a shop is never done: its last page of products is read again every few minutes.
--   * after_cursor: at the end it stays where the last page starts, because new products come last.
--   * watching: all products were read, so only the last page is checked. Shops that are not that far go first.
--   * reread_at: when all products are read once more, because a page left out one with an open publication.
--   * next_at: NULL, as an older worker leaves a finished shop, now means due.
-- Older images keep working: they never see the new columns, and have nothing to remove for a first installation.
ALTER TABLE public.leftover_product_fields
  DROP CONSTRAINT leftover_product_fields_installation_generation_check,
  ADD CONSTRAINT leftover_product_fields_installation_generation_check CHECK (installation_generation > 0),
  ADD COLUMN reread_at timestamptz,
  ADD COLUMN watching boolean NOT NULL DEFAULT false;

-- migrate:down
-- Run only after images that use it are gone.
DELETE FROM public.leftover_product_fields WHERE installation_generation = 1;
ALTER TABLE public.leftover_product_fields
  DROP COLUMN reread_at,
  DROP COLUMN watching,
  DROP CONSTRAINT leftover_product_fields_installation_generation_check,
  ADD CONSTRAINT leftover_product_fields_installation_generation_check CHECK (installation_generation > 1);
