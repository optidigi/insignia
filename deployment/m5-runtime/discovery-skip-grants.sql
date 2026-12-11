-- Existing installation delta for migration 82 (#865): schema owner only, no role creation, no revocation.
-- Lets the worker's NOLOGIN queue capability record an order discovery skipped and resolve it after a
-- later successful read. A fresh installation gets the same grant from scripts/database/purchase-runtime-grants.sql.
BEGIN;
SET LOCAL search_path=public,pg_catalog;
DO $$ BEGIN
  IF to_regclass('public.purchase_discovery_skips') IS NULL
    OR (SELECT relowner FROM pg_class WHERE oid='public.purchase_discovery_skips'::regclass)<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
  THEN RAISE EXCEPTION 'migration 82 and the schema owner are required'; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='insignia_queue_consume' AND NOT
      (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'qualified_existing_queue_consume_role_required';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE ON public.purchase_discovery_skips TO insignia_queue_consume;
DO $$ BEGIN
  IF NOT has_table_privilege('insignia_queue_consume','public.purchase_discovery_skips','SELECT,INSERT,UPDATE') THEN
    RAISE EXCEPTION 'discovery_skip_grant_missing';
  END IF;
  -- A skip stays a reviewable exception: the runtime resolves it and never deletes it.
  IF has_table_privilege('insignia_queue_consume','public.purchase_discovery_skips','DELETE')
    OR has_table_privilege('insignia_queue_consume','public.purchase_discovery_skips','TRUNCATE') THEN
    RAISE EXCEPTION 'unqualified_discovery_skip_mutation';
  END IF;
END $$;
COMMIT;
