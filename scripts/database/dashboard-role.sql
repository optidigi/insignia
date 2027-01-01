-- The database role of the owners' dashboard. The schema owner runs this once, after migration
-- 20270101000200, and again whenever this file changes: it takes back every grant first. The password is set apart.
-- Only columns that the screens show. Never a token, envelope, ciphertext, payload, design, or a shopper's data.
BEGIN;
DO $$ BEGIN
  IF to_regclass('public.plan_changes') IS NULL THEN
    RAISE EXCEPTION 'migration 20270101000200 first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_dashboard') THEN
    CREATE ROLE insignia_dashboard LOGIN;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
      WHERE r.rolname = 'insignia_dashboard') THEN
    RAISE EXCEPTION 'the dashboard role may not be a member of another role';
  END IF;
END $$;
ALTER ROLE insignia_dashboard NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 8;
-- A slow page fails before the app notices it.
ALTER ROLE insignia_dashboard SET statement_timeout = '5s';
ALTER ROLE insignia_dashboard SET lock_timeout = '2s';
ALTER ROLE insignia_dashboard SET idle_in_transaction_session_timeout = '10s';
-- It owns nothing, so this only takes back its grants.
DROP OWNED BY insignia_dashboard;
GRANT USAGE ON SCHEMA public TO insignia_dashboard;

GRANT SELECT (shop_id, shop_domain, current_generation), UPDATE (updated_at) ON public.shops TO insignia_dashboard;
GRANT SELECT (shop_id, generation, activated_at, deactivated_at, development_store, uninstall_reason)
  ON public.installation_generations TO insignia_dashboard;
GRANT SELECT (shop_id, installation_generation, state, updated_at) ON public.shop_credentials TO insignia_dashboard;
GRANT SELECT (shop_id, guidance, usage_statistics) ON public.merchant_preferences TO insignia_dashboard;
GRANT SELECT ON public.dashboard_products, public.unfinished_publications, public.store_plans, public.plan_changes
  TO insignia_dashboard;
GRANT SELECT (shop_id, config_id, operation_id, failure_class) ON public.publication_operations TO insignia_dashboard;
GRANT SELECT (shop_id, config_id, operation_id, phase) ON public.m4_publication_progress TO insignia_dashboard;

GRANT SELECT (purchase_id, shop_id, installation_generation, order_created_at, is_test) ON public.purchase_orders
  TO insignia_dashboard;
GRANT SELECT (purchase_id, observation_id, source_updated_at, observed_at, exception, cancelled_at)
  ON public.purchase_observations TO insignia_dashboard;
GRANT SELECT (shop_id, purchase_id, order_name) ON public.purchase_order_labels TO insignia_dashboard;
GRANT SELECT (shop_id, installation_generation, window_until, next_attempt_at, last_error_class)
  ON public.purchase_reconciliation_cursors TO insignia_dashboard;
GRANT SELECT (notification_id, shop_id, installation_generation, purchase_id, state, claimed_at)
  ON public.customer_artwork_notifications TO insignia_dashboard;
GRANT SELECT (id, shop_id, source, state, received_at, last_error_class, next_attempt_at) ON public.inbox_messages
  TO insignia_dashboard;
GRANT SELECT (inbox_id, topic) ON public.shopify_webhook_deliveries TO insignia_dashboard;

GRANT SELECT (inbox_id, shop_id, operation, matched_purchase_count, staged_at) ON public.customer_privacy_receipts
  TO insignia_dashboard;
GRANT SELECT (privacy_inbox_id, generation_ceiling, observation_kind) ON public.uninstall_privacy_scopes
  TO insignia_dashboard;
GRANT SELECT (shop_id, installation_generation, source_inbox_id) ON public.shop_privacy_fences,
  public.shop_privacy_finalization_targets TO insignia_dashboard;
GRANT SELECT (shop_id, installation_generation, drained_at) ON public.shop_privacy_finalization TO insignia_dashboard;
GRANT SELECT (shop_id, asset_id, source_inbox_id) ON public.customer_asset_erasure_fences TO insignia_dashboard;
GRANT SELECT (shop_id, analytics_id) ON public.store_analytics TO insignia_dashboard;
GRANT SELECT (requested_at) ON public.analytics_deletions TO insignia_dashboard;
GRANT SELECT (version) ON public.schema_migrations TO insignia_dashboard;

-- The changes. The change log is only added to, with the database's own time.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.feature_settings, public.store_exceptions, public.test_stores
  TO insignia_dashboard;
GRANT SELECT, INSERT (operator, shop_id, action, subject, old_value, new_value, reason, group_id)
  ON public.operator_changes TO insignia_dashboard;
-- Groups of stores, which no other role may read.
GRANT SELECT, INSERT (name), UPDATE (name), DELETE ON public.store_groups TO insignia_dashboard;
GRANT SELECT, INSERT, DELETE ON public.store_group_members TO insignia_dashboard;
GRANT EXECUTE ON FUNCTION public.turn_statistics_off(text, boolean) TO insignia_dashboard;
-- Trying again: an order that couldn't be read, and files that couldn't be deleted.
GRANT SELECT (shop_id, installation_generation, order_id, order_updated_at, failure_kind, skipped_at, last_attempt_at,
  resolved_at), UPDATE (skipped_at, last_attempt_at) ON public.purchase_discovery_skips TO insignia_dashboard;
GRANT SELECT (asset_id, shop_id, state, updated_at, cleanup_failure, cleanup_review_at, quarantine_cleanup_failure,
    quarantine_cleanup_review_at),
  UPDATE (cleanup_attempts, cleanup_failure, cleanup_review_at, quarantine_cleanup_attempts, quarantine_cleanup_failure,
    quarantine_cleanup_review_at) ON public.artwork_assets TO insignia_dashboard;
COMMIT;
