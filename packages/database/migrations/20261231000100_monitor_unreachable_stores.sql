-- migrate:up
-- The monitor counts the stores for which Shopify can't be reached (deployment/alerts/README.md). Additive.
DO $$ BEGIN
  -- Same grant as deployment/alerts/monitor-grants.sql.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    GRANT SELECT (shop_id, installation_generation, window_until, next_attempt_at, last_error_class)
      ON public.purchase_reconciliation_cursors TO insignia_monitor;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    REVOKE SELECT (shop_id, installation_generation, window_until, next_attempt_at, last_error_class)
      ON public.purchase_reconciliation_cursors FROM insignia_monitor;
  END IF;
END $$;
