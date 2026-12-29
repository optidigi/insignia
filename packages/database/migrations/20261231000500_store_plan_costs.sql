-- migrate:up
-- Whether a store's plan costs money, and when web last looked at the plan by itself. Additive: images from before this
-- leave both alone. Apply it before the new images, which write them.
--   * paid: null until web has looked.
--   * plan_checked_at: claims the daily look for one web process. It is about the installation, so an erasure keeps it.
ALTER TABLE public.store_plans ADD COLUMN paid boolean;
ALTER TABLE public.installation_generations ADD COLUMN plan_checked_at timestamptz;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT UPDATE(paid) ON public.store_plans TO insignia_runtime;
    GRANT UPDATE(plan_checked_at) ON public.installation_generations TO insignia_runtime;
  END IF;
END $$;

-- migrate:down
ALTER TABLE public.installation_generations DROP COLUMN plan_checked_at;
ALTER TABLE public.store_plans DROP COLUMN paid;
