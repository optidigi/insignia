-- migrate:up
-- Removes the guard for provisional signing sets, which nothing creates.
DO $$
DECLARE
  definition text := pg_get_functiondef('public.read_purchase_offer_history(text,bigint,uuid,uuid)'::regprocedure);
  old_text constant text := $old$AND a.set_id=p_set
 AND (a.provisional_issuance_expires_at IS NULL OR clock_timestamp()<a.provisional_issuance_expires_at OR EXISTS(
   SELECT 1 FROM public.quote_issuance_confirmations c WHERE c.set_id=a.set_id))$old$;
BEGIN
  IF strpos(definition, old_text) = 0 THEN RAISE EXCEPTION 'unexpected definition of read_purchase_offer_history'; END IF;
  EXECUTE replace(definition, old_text, $new$AND a.set_id=p_set$new$);
END $$;

DROP POLICY IF EXISTS quote_authorization_confirmed_for_web ON public.quote_authorization_sets;
DROP POLICY quote_authorization_existing_access ON public.quote_authorization_sets;
ALTER TABLE public.quote_authorization_sets DISABLE ROW LEVEL SECURITY;
DROP FUNCTION public.configure_quote_issuance_web_role(name);
DROP TABLE public.quote_issuance_confirmations;
DROP FUNCTION public.observe_quote_issuance_commit();
DROP TRIGGER mark_provisional_quote_issuance_transaction ON public.quote_authorization_sets;
DROP FUNCTION public.mark_provisional_quote_issuance_transaction();
ALTER TABLE public.quote_authorization_sets DROP COLUMN provisional_issuance_expires_at,
  DROP COLUMN provisional_issuance_xid;

-- migrate:down
-- The guard comes back with empty columns: every set counts as an ordinary one.
ALTER TABLE public.quote_authorization_sets
  ADD COLUMN provisional_issuance_expires_at timestamptz CHECK (isfinite(provisional_issuance_expires_at)),
  ADD COLUMN provisional_issuance_xid xid8;

CREATE FUNCTION public.mark_provisional_quote_issuance_transaction() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.provisional_issuance_xid := pg_current_xact_id();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.mark_provisional_quote_issuance_transaction() FROM PUBLIC;
CREATE TRIGGER mark_provisional_quote_issuance_transaction BEFORE INSERT ON public.quote_authorization_sets
 FOR EACH ROW WHEN (NEW.provisional_issuance_expires_at IS NOT NULL)
 EXECUTE FUNCTION public.mark_provisional_quote_issuance_transaction();

CREATE TABLE public.quote_issuance_confirmations (
  set_id uuid PRIMARY KEY REFERENCES public.quote_authorization_sets(set_id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  commit_observed_at timestamptz NOT NULL CHECK (isfinite(commit_observed_at) AND commit_observed_at < expires_at)
);

CREATE FUNCTION public.observe_quote_issuance_commit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  SELECT a.provisional_issuance_expires_at INTO NEW.expires_at
  FROM public.quote_authorization_sets a
  WHERE a.set_id=NEW.set_id AND a.provisional_issuance_xid<>pg_current_xact_id();
  -- Sample after reading a visible set from a different top-level transaction.
  -- This is a witness to an already eligible set. COMMIT may complete later.
  NEW.commit_observed_at := clock_timestamp();
  IF NEW.expires_at IS NULL OR NEW.commit_observed_at>=NEW.expires_at THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.observe_quote_issuance_commit() FROM PUBLIC;
CREATE TRIGGER observe_quote_issuance_commit BEFORE INSERT ON public.quote_issuance_confirmations
 FOR EACH ROW EXECUTE FUNCTION public.observe_quote_issuance_commit();

ALTER TABLE public.quote_authorization_sets ENABLE ROW LEVEL SECURITY;
CREATE POLICY quote_authorization_existing_access ON public.quote_authorization_sets USING (true);

CREATE FUNCTION public.configure_quote_issuance_web_role(web_role name) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=web_role AND rolcanlogin AND NOT
    (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) OR
    has_schema_privilege(web_role,'public','CREATE') OR
    EXISTS (SELECT 1 FROM pg_class WHERE relowner=(SELECT oid FROM pg_roles WHERE rolname=web_role))
  THEN RAISE EXCEPTION 'qualified_existing_web_login_required'; END IF;
  EXECUTE format('GRANT SELECT, INSERT(set_id) ON public.quote_issuance_confirmations TO %I',web_role);
  -- Reapplying setup accommodates a LOGIN created or replaced after the migration.
  DROP POLICY IF EXISTS quote_authorization_confirmed_for_web ON public.quote_authorization_sets;
  EXECUTE format('CREATE POLICY quote_authorization_confirmed_for_web ON public.quote_authorization_sets
    AS RESTRICTIVE FOR SELECT TO %I USING (
      provisional_issuance_expires_at IS NULL OR EXISTS (
        SELECT 1 FROM public.quote_issuance_confirmations c WHERE c.set_id=quote_authorization_sets.set_id
      )
    )',web_role);
END $$;
REVOKE ALL ON FUNCTION public.configure_quote_issuance_web_role(name) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='insignia_runtime') THEN
    PERFORM public.configure_quote_issuance_web_role('insignia_runtime');
  END IF;
END $$;

DO $$
DECLARE
  definition text := pg_get_functiondef('public.read_purchase_offer_history(text,bigint,uuid,uuid)'::regprocedure);
  old_text constant text := $old$AND a.set_id=p_set$old$;
BEGIN
  IF strpos(definition, old_text) = 0 THEN RAISE EXCEPTION 'unexpected definition of read_purchase_offer_history'; END IF;
  EXECUTE replace(definition, old_text, $new$AND a.set_id=p_set
 AND (a.provisional_issuance_expires_at IS NULL OR clock_timestamp()<a.provisional_issuance_expires_at OR EXISTS(
   SELECT 1 FROM public.quote_issuance_confirmations c WHERE c.set_id=a.set_id))$new$);
END $$;
