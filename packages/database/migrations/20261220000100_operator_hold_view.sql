-- migrate:up
-- The held products an operator must act on, for the production monitor: the rows the gauge
-- insignia_publication_holds_flagged counts. An OPERATOR_HOLD without a hold never took a product offline and
-- no command can end it, so it stays out. The monitor role may not read the hold JSON; the view keeps it private.
CREATE VIEW public.m5_operator_holds WITH (security_barrier=true) AS
 SELECT shop_id, config_id, operation_id, kind, updated_at FROM public.m5_activation_state
 WHERE kind='OPERATOR_HOLD' AND hold IS NOT NULL;
REVOKE ALL ON public.m5_operator_holds FROM PUBLIC;

-- Same grant as deployment/alerts/monitor-grants.sql, which provisions the role on a fresh installation.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    GRANT SELECT (kind) ON public.m5_operator_holds TO insignia_monitor;
  END IF;
END $$;

-- migrate:down
DROP VIEW public.m5_operator_holds;
