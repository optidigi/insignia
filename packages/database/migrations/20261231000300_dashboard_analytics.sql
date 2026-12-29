-- migrate:up
-- The dashboard's Analytics finds a store's numbers in PostHog by its random ID. Never the secret beside it.
-- The same grant is in scripts/database/dashboard-role.sql, for a role that is made later.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_dashboard') THEN
    GRANT SELECT (shop_id, analytics_id) ON public.store_analytics TO insignia_dashboard;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_dashboard') THEN
    REVOKE SELECT (shop_id, analytics_id) ON public.store_analytics FROM insignia_dashboard;
  END IF;
END $$;
