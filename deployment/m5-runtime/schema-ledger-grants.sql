-- #802 schema ledger drift warning: schema owner only, no role creation. Idempotent.
-- Lets the worker's NOLOGIN queue capability read the applied migration versions, nothing else.
-- dbmate creates schema_migrations owner-only, so without this the worker logs schema_ledger_unavailable.
BEGIN;
SET LOCAL search_path=public,pg_catalog;
DO $$ BEGIN
  IF to_regclass('public.schema_migrations') IS NULL
    OR (SELECT relowner FROM pg_class WHERE oid='public.schema_migrations'::regclass)<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
  THEN RAISE EXCEPTION 'schema_migrations and the schema owner are required'; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='insignia_queue_consume' AND NOT
      (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'qualified_existing_queue_consume_role_required';
  END IF;
END $$;
GRANT SELECT(version) ON public.schema_migrations TO insignia_queue_consume;
DO $$ BEGIN
  IF NOT has_column_privilege('insignia_queue_consume','public.schema_migrations','version','SELECT') THEN
    RAISE EXCEPTION 'schema_ledger_grant_missing';
  END IF;
  IF has_table_privilege('insignia_queue_consume','public.schema_migrations','INSERT,UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'unqualified_schema_ledger_mutation';
  END IF;
END $$;
COMMIT;
