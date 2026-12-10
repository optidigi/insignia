-- Owner operation for the existing Staging 5 database at schema 81.
-- Apply only this ACL delta. Fresh installs use web-runtime-grants.sql.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

DO $$
DECLARE
  web_role constant name := 'insignia_runtime';
  renewals constant regclass := 'public.quote_authorization_renewals'::regclass;
  ledger constant regclass := 'public.schema_migrations'::regclass;
  insert_columns constant name[] := ARRAY[
    'set_id','quote_id','shop_id','installation_generation','owner_binding','idempotency_key','request_digest',
    'material_hash','issued_at','issued_date','issued_day','shop_timezone','valid_through_day'
  ];
  schema_owner oid := (SELECT oid FROM pg_roles WHERE rolname=current_user);
  ledger_digest text;
BEGIN
  IF (SELECT count(*) FROM pg_class WHERE oid IN (renewals,ledger) AND relowner=schema_owner) <> 2 THEN
    RAISE EXCEPTION 'quote_renewal_schema_owner_required';
  END IF;
  SELECT encode(sha256(convert_to(string_agg(version,E'\n' ORDER BY version) || E'\n','UTF8')),'hex')
    INTO ledger_digest FROM public.schema_migrations;
  IF ledger_digest IS DISTINCT FROM '2ab71788127e097bd65b2a561a6791ec42f64085db30f2bbbfc2a4e5313688bb' THEN
    RAISE EXCEPTION 'quote_renewal_schema_81_required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=web_role AND rolcanlogin
    AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'qualified_existing_web_login_required';
  END IF;
  IF NOT has_table_privilege(web_role,renewals,'SELECT')
    OR has_table_privilege(web_role,renewals,'INSERT,DELETE,TRUNCATE')
    OR has_any_column_privilege(web_role,renewals,'UPDATE,INSERT WITH GRANT OPTION')
    OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=renewals AND attnum>0 AND NOT attisdropped
      AND attname<>ALL(insert_columns) AND has_column_privilege(web_role,renewals,attnum,'INSERT')) THEN
    RAISE EXCEPTION 'unqualified_web_quote_renewal_authority';
  END IF;

  EXECUTE format('GRANT INSERT (%s) ON public.quote_authorization_renewals TO %I',
    array_to_string(insert_columns,', '), web_role);

  IF (SELECT count(*) FROM pg_attribute WHERE attrelid=renewals AND attnum>0 AND NOT attisdropped
    AND attname=ANY(insert_columns) AND has_column_privilege(web_role,renewals,attnum,'INSERT'))
    <> cardinality(insert_columns) THEN
    RAISE EXCEPTION 'web_quote_renewal_grant_missing';
  END IF;
END $$;
COMMIT;
