-- migrate:up
-- The worker says in its usage events which features a store has (specification §13.3), so it reads the settings and the
-- exceptions. It reads `test_stores` and `store_plans` already.
-- Additive: images before this migration don't use the grants. They are also in scripts/worker/queue-roles.sql.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT ON public.feature_settings, public.store_exceptions TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    REVOKE SELECT ON public.feature_settings, public.store_exceptions FROM insignia_queue_consume;
  END IF;
END $$;
