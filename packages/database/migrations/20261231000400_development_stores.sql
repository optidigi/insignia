-- migrate:up
-- What Shopify says about a store when its app opens: is it a development store? Null until it said so. The row outlives
-- the store's erasure, which also keeps our own mark (`test_stores`) in it.
-- Additive: images before this migration never read or write the column. The grants of web and the worker cover the whole
-- table; the dashboard's are per column, and also in scripts/database/dashboard-role.sql.
ALTER TABLE public.installation_generations ADD COLUMN development_store boolean;

CREATE OR REPLACE FUNCTION public.erase_store_switches_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_generation bigint;
BEGIN
  SELECT s.current_generation INTO current_generation FROM public.shops s WHERE s.shop_id = NEW.shop_id FOR UPDATE;
  IF NEW.installation_generation <> current_generation THEN RETURN NEW; END IF;
  UPDATE public.installation_generations i SET development_store = true WHERE i.shop_id = NEW.shop_id
    AND EXISTS (SELECT 1 FROM public.test_stores t WHERE t.shop_id = NEW.shop_id);
  DELETE FROM public.store_exceptions WHERE shop_id = NEW.shop_id;
  DELETE FROM public.test_stores WHERE shop_id = NEW.shop_id;
  DELETE FROM public.operator_changes WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_plans WHERE shop_id = NEW.shop_id;
  RETURN NEW;
END $$;

-- Insignia was never in the App Store before this migration, so every store that has left by now was a test store.
UPDATE public.installation_generations i SET development_store = true
FROM public.shops s JOIN public.installation_generations c ON c.shop_id = s.shop_id AND c.generation = s.current_generation
WHERE i.shop_id = s.shop_id AND c.deactivated_at IS NOT NULL;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_dashboard') THEN
    GRANT SELECT (development_store) ON public.installation_generations TO insignia_dashboard;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.installation_generations i
      JOIN public.shops s ON s.shop_id = i.shop_id
      JOIN public.shop_privacy_fences f ON f.shop_id = s.shop_id AND f.installation_generation = s.current_generation
      WHERE i.development_store) THEN
    RAISE EXCEPTION 'without this column nobody knows which erased stores were test stores';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.erase_store_switches_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_generation bigint;
BEGIN
  SELECT s.current_generation INTO current_generation FROM public.shops s WHERE s.shop_id = NEW.shop_id FOR UPDATE;
  IF NEW.installation_generation <> current_generation THEN RETURN NEW; END IF;
  DELETE FROM public.store_exceptions WHERE shop_id = NEW.shop_id;
  DELETE FROM public.test_stores WHERE shop_id = NEW.shop_id;
  DELETE FROM public.operator_changes WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_plans WHERE shop_id = NEW.shop_id;
  RETURN NEW;
END $$;
ALTER TABLE public.installation_generations DROP COLUMN development_store;
