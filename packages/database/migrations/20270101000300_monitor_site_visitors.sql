-- migrate:up
-- The monitor counts visitors of the website whom PostHog should have deleted (deployment/alerts/README.md). Additive.
DO $$ BEGIN
  -- Same grant as deployment/alerts/monitor-grants.sql.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    GRANT SELECT (agreed_at, withdrawn_at, deleted_at) ON public.site_visitors TO insignia_monitor;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    REVOKE SELECT (agreed_at, withdrawn_at, deleted_at) ON public.site_visitors FROM insignia_monitor;
  END IF;
END $$;
