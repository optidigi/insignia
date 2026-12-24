-- migrate:up
-- When the store took a file that a shopper sent after ordering: downloaded it, or made a production sheet with it.
-- Until then it is empty and the shopper can change the file. Nothing recorded this before, so the default closes the
-- files sent before this migration, and those that an image without the column still stores.
ALTER TABLE public.customer_artwork_submissions ADD COLUMN taken_at timestamptz DEFAULT now();
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT UPDATE (taken_at) ON public.customer_artwork_submissions TO insignia_runtime;
  END IF;
END $$;

-- migrate:down
-- Run only after images that use it are gone.
ALTER TABLE public.customer_artwork_submissions DROP COLUMN taken_at;
