-- Owner operation after install-queue.mts, for pg-boss 12.42.1 / schema 49 only.
BEGIN;
DO $$ BEGIN
  IF (SELECT count(*) FROM pgboss.version) <> 1 OR (SELECT version FROM pgboss.version) <> 49 THEN
    RAISE EXCEPTION 'unreviewed_queue_version';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname='pgboss' AND n.nspowner <> (SELECT oid FROM pg_roles WHERE rolname=current_user)) THEN
    RAISE EXCEPTION 'queue_schema_owner_required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='insignia_queue_enqueue') THEN
    CREATE ROLE insignia_queue_enqueue NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='insignia_queue_consume') THEN
    CREATE ROLE insignia_queue_consume NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('insignia_queue_enqueue','insignia_queue_consume')
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'unqualified_queue_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname IN ('insignia_queue_enqueue','insignia_queue_consume')) THEN
    RAISE EXCEPTION 'unqualified_queue_role_membership';
  END IF;
END $$;
REVOKE ALL ON SCHEMA pgboss FROM PUBLIC, insignia_queue_enqueue, insignia_queue_consume;
REVOKE ALL ON ALL TABLES IN SCHEMA pgboss FROM PUBLIC, insignia_queue_enqueue, insignia_queue_consume;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pgboss FROM PUBLIC, insignia_queue_enqueue, insignia_queue_consume;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA pgboss FROM PUBLIC, insignia_queue_enqueue, insignia_queue_consume;
GRANT USAGE ON SCHEMA pgboss TO insignia_queue_enqueue, insignia_queue_consume;
GRANT USAGE ON TYPE pgboss.job_state TO insignia_queue_enqueue, insignia_queue_consume;
GRANT EXECUTE ON FUNCTION pgboss.job_now() TO insignia_queue_enqueue, insignia_queue_consume;
GRANT SELECT ON pgboss.version, pgboss.queue, pgboss.job, pgboss.job_common TO insignia_queue_enqueue, insignia_queue_consume;
-- A queue-schema boundary, not row isolation. The fixed job ID and confirmed handoff prevent new retry budgets.
GRANT INSERT, UPDATE ON pgboss.job, pgboss.job_common TO insignia_queue_enqueue;
GRANT INSERT, UPDATE, DELETE ON pgboss.job, pgboss.job_common TO insignia_queue_consume;
GRANT SELECT, DELETE ON pgboss.job_dependency TO insignia_queue_consume;
GRANT SELECT, INSERT, DELETE ON pgboss.warning TO insignia_queue_consume;
-- Supervision prunes the instance registry even when registration is disabled.
-- UPDATE(id) supplies the row-lock privilege used during pruning.
GRANT DELETE ON pgboss.instance TO insignia_queue_consume;
GRANT SELECT(id, started_on, stopped_on, heartbeat_on, heartbeat_seconds), UPDATE(id)
  ON pgboss.instance TO insignia_queue_consume;
GRANT UPDATE(flow_on, monitor_backoff_on) ON pgboss.version TO insignia_queue_consume;
GRANT UPDATE(deferred_count, queued_count, ready_count, active_count, failed_count, total_count,
  created_delta, completed_delta, failed_delta, delta_on, delta_seconds, ready_history,
  singletons_active, monitor_claim_on, monitor_on, maintain_on, blocked_count,
  retained_count, retained_on) ON pgboss.queue TO insignia_queue_consume;
-- PUBLIC defaults for objects this installer creates later are closed as well.
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- Existing M3 uninstall/credential consumers, through the reviewed durable repositories.
-- Row locks need UPDATE on one column; shop identity and generation can't be rewritten.
GRANT USAGE ON SCHEMA public TO insignia_queue_consume;
GRANT SELECT ON public.shops, public.installation_generations, public.shop_credentials,
  public.inbox_messages, public.shopify_webhook_deliveries, public.product_configs,
  public.publication_operations TO insignia_queue_consume;
-- Also on a fresh install, where this role is created after the credential migration.
GRANT SELECT ON public.shop_credential_acquisitions TO insignia_queue_consume;
GRANT UPDATE(updated_at) ON public.shops TO insignia_queue_consume;
GRANT UPDATE(deactivated_at) ON public.installation_generations TO insignia_queue_consume;
GRANT UPDATE ON public.shop_credentials TO insignia_queue_consume;
GRANT UPDATE(shop_id, installation_generation, state, attempts, last_error_class) ON public.inbox_messages TO insignia_queue_consume;
-- The purchase grant script owns lease updates: replaying this must preserve its grants.
REVOKE UPDATE(payload, erasure_state) ON public.inbox_messages FROM insignia_queue_consume;
GRANT UPDATE(queue_handoff_state, queue_cleanup_pending, queue_recovery_selected_at) ON public.shopify_webhook_deliveries TO insignia_queue_consume;
GRANT UPDATE(effective_revision_id, effective_operation_id, updated_at) ON public.product_configs TO insignia_queue_consume;
-- The products/delete receipt and the presence sweep mark setups whose product is gone.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.product_configs'::regclass
   AND attname='shopify_deleted_at' AND NOT attisdropped) THEN
  GRANT UPDATE(shopify_deleted_at, shopify_checked_at) ON public.product_configs TO insignia_queue_consume;
 END IF;
END $$;
-- After a reinstall the worker removes the earlier installation's product fields.
DO $$ BEGIN
 IF to_regclass('public.leftover_product_fields') IS NOT NULL THEN
  GRANT SELECT, INSERT, UPDATE ON public.leftover_product_fields TO insignia_queue_consume;
 END IF;
END $$;
-- Usage tracking: the store's analytics ID, and what PostHog has to delete after an erasure.
DO $$ BEGIN
 IF to_regclass('public.store_analytics') IS NOT NULL THEN
  GRANT SELECT, INSERT(shop_id, secret) ON public.store_analytics TO insignia_queue_consume;
  GRANT SELECT, UPDATE(next_attempt_at, attempts, person_uuid), DELETE ON public.analytics_deletions TO insignia_queue_consume;
  GRANT SELECT(shop_id, installation_generation) ON public.shop_privacy_fences TO insignia_queue_consume;
 END IF;
END $$;
-- Finished days of Designer use, which it sends and removes.
DO $$ BEGIN
 IF to_regclass('public.designer_days') IS NOT NULL THEN
  GRANT SELECT, DELETE ON public.designer_days TO insignia_queue_consume;
 END IF;
END $$;
-- Visitors of the marketing site whom PostHog has to delete.
DO $$ BEGIN
 IF to_regclass('public.site_visitors') IS NOT NULL THEN
  GRANT SELECT, UPDATE(delete_at, deleted_at), DELETE ON public.site_visitors TO insignia_queue_consume;
 END IF;
END $$;
-- And whether the store has them on.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.merchant_preferences'::regclass
   AND attname='usage_statistics' AND NOT attisdropped) THEN
  GRANT SELECT(shop_id, usage_statistics) ON public.merchant_preferences TO insignia_queue_consume;
 END IF;
END $$;
-- The store's plan, which stores are our own test stores, and who has which feature, for its usage events.
DO $$ BEGIN
 IF to_regclass('public.test_stores') IS NOT NULL THEN
  GRANT SELECT ON public.test_stores, public.store_plans, public.feature_settings, public.store_exceptions
    TO insignia_queue_consume;
 END IF;
END $$;
-- A waiting method price goes live as a new product version, copied from the live one.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.product_configs'::regclass
   AND attname='waiting_prices' AND NOT attisdropped) THEN
  GRANT SELECT ON public.config_revisions, public.config_revision_geometry, public.config_revision_presentation,
    public.config_revision_preview_assets, public.merchant_preview_assets TO insignia_queue_consume;
  GRANT INSERT(shop_id, config_id, revision_id, schema_version, published_value, content_hash, created_by_ref, created_at)
    ON public.config_revisions TO insignia_queue_consume;
  GRANT INSERT(shop_id, config_id, revision_id, schema_version, mode, geometry_value, content_hash)
    ON public.config_revision_geometry TO insignia_queue_consume;
  GRANT INSERT(shop_id, config_id, revision_id, schema_version, presentation_value, content_hash,
    source_draft_version, source_installation_generation) ON public.config_revision_presentation TO insignia_queue_consume;
  GRANT INSERT(shop_id, config_id, revision_id, installation_generation, product_id, image_revision_id, asset_id)
    ON public.config_revision_preview_assets TO insignia_queue_consume;
  GRANT INSERT(shop_id, config_id, operation_id, revision_id, installation_generation, operation_sequence,
    expected_projection, expected_projection_digest, status, acknowledged_at, observed_at, observed_projection,
    observed_projection_digest, activated_at) ON public.publication_operations TO insignia_queue_consume;
  GRANT INSERT(shop_id, config_id, operation_id, phase, mode, last_observed, last_observed_at)
    ON public.m4_publication_progress TO insignia_queue_consume;
  GRANT UPDATE(publication_sequence, waiting_prices) ON public.product_configs TO insignia_queue_consume;
  GRANT UPDATE(revision_id, source_draft_version, updated_at) ON public.m5_current_publication_pointer
    TO insignia_queue_consume;
  -- The trigger that checks a version's photos locks them.
  GRANT UPDATE(updated_at) ON public.merchant_preview_assets TO insignia_queue_consume;
 END IF;
END $$;
-- No direct payload UPDATE or Shop-wide erasure authority is granted.
DO $$ BEGIN
 IF to_regprocedure('public.expire_shopify_webhook_bytes(uuid)') IS NOT NULL THEN
  GRANT EXECUTE ON FUNCTION public.expire_shopify_webhook_bytes(uuid), public.expire_shopify_webhook_facts(integer), public.pending_shopify_webhook_obligations(integer) TO insignia_queue_consume;
 END IF;
END $$;
-- Expired outbox payloads go through a fixed-expiry executor, without access to the table.
DO $$ BEGIN
 IF to_regprocedure('public.expire_outbox_payloads(integer)') IS NOT NULL THEN
  GRANT EXECUTE ON FUNCTION public.expire_outbox_payloads(integer) TO insignia_queue_consume;
 END IF;
END $$;
-- Waiting method prices read whether a publish runs, and copy the live version's record.
GRANT SELECT ON public.m4_publication_progress, public.m5_current_publication_pointer TO insignia_queue_consume;
COMMIT;
