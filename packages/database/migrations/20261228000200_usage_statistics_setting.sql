-- migrate:up
-- A store can turn usage statistics off (specification §13.3). On by default. Constant defaults: no table rewrite.
-- Web's table grant covers the new columns; the worker reads only whether it is on.
ALTER TABLE public.merchant_preferences
  ADD COLUMN usage_statistics_version bigint NOT NULL DEFAULT 0 CHECK (usage_statistics_version >= 0),
  ADD COLUMN usage_statistics boolean NOT NULL DEFAULT true;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT(shop_id, usage_statistics) ON public.merchant_preferences TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.merchant_preferences WHERE NOT usage_statistics) THEN
    RAISE EXCEPTION 'a store turned usage statistics off, and without this column it would be on again';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    REVOKE SELECT(shop_id) ON public.merchant_preferences FROM insignia_queue_consume;
  END IF;
END $$;
ALTER TABLE public.merchant_preferences DROP COLUMN usage_statistics, DROP COLUMN usage_statistics_version;
