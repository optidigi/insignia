-- Step 5 of README.md: bring a restored copy up to date with what Shopify, buyers' carts and the artwork
-- bucket already hold. Reads the saved database through postgres_fdw over the local socket and writes only to
-- the restored copy, in one transaction. Prints table names and counts, never a row. Run as the schema owner:
--   psql -X -v saved=<saved database> -v skip=<none|config|orders|config,orders> -U insignia \
--     -d insignia_recovery_<time> -f carry-forward.sql
-- A skipped group stays as it is in the copy: only for the group that went wrong. The others cannot be skipped.
-- Dry run: pipe it through sed 's/^COMMIT;$/ROLLBACK;/'.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set QUIET on
\pset format unaligned
\pset tuples_only on
\o /dev/null
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SET LOCAL jit = off; -- one query is costed high enough to load the compiler, for milliseconds of work
SELECT set_config('carry.skip', :'skip', true), set_config('carry.saved', :'saved', true);
DO $$ BEGIN
  IF current_database() !~ '^insignia_recovery_[a-z0-9_]{1,40}$' OR current_setting('carry.saved') = current_database()
    OR NOT string_to_array(current_setting('carry.skip'), ',') <@ ARRAY['none', 'config', 'orders'] THEN
    RAISE EXCEPTION 'run on an insignia_recovery_ database, with saved= another database and skip= none, config or orders';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_stat_activity
      WHERE datname IN (current_database(), current_setting('carry.saved')) AND pid <> pg_backend_pid()
        AND backend_type = 'client backend') THEN
    RAISE EXCEPTION 'another session uses the copy or the saved database';
  END IF;
END $$;

SELECT split_part(current_setting('unix_socket_directories'), ',', 1) AS socket,
  current_setting('port') AS port \gset
CREATE SCHEMA carry;
CREATE EXTENSION postgres_fdw WITH SCHEMA carry;
CREATE SERVER carry FOREIGN DATA WRAPPER postgres_fdw
  OPTIONS (host :'socket', port :'port', dbname :'saved', fetch_size '1000');
-- Without a user, it would connect as the server process's operating system user.
CREATE USER MAPPING FOR CURRENT_USER SERVER carry OPTIONS (user :'USER');
IMPORT FOREIGN SCHEMA public FROM SERVER carry INTO carry;
DO $$ BEGIN
  IF (SELECT array_agg(version ORDER BY version) FROM carry.schema_migrations)
    IS DISTINCT FROM (SELECT array_agg(version ORDER BY version) FROM public.schema_migrations) THEN
    RAISE EXCEPTION 'the copy and the saved database are on different migrations: migrate the copy first';
  END IF;
END $$;

-- A shop whose current installation is erased keeps its rows from the copy: the exclusions import (step 6)
-- checks that identity and erases them. Every other shop in the saved database is carried.
CREATE TEMP TABLE erased_shop ON COMMIT DROP AS
  SELECT s.shop_id FROM carry.shops s WHERE s.shop_domain = s.shop_id || '.erased.invalid'
    OR EXISTS (SELECT 1 FROM carry.shop_privacy_fences f
      WHERE f.shop_id = s.shop_id AND f.installation_generation = s.current_generation);
CREATE TEMP TABLE live_shop ON COMMIT DROP AS
  SELECT shop_id FROM carry.shops EXCEPT SELECT shop_id FROM erased_shop;
-- Installed again after an earlier installation was erased. The import erases only what belongs to the erased
-- installation, not the shop's setups and methods from that time, so whatever the saved database no longer has goes.
CREATE TEMP TABLE returned_shop ON COMMIT DROP AS
  SELECT DISTINCT f.shop_id FROM carry.shop_privacy_fences f JOIN live_shop USING (shop_id);

-- replace: the saved row wins; a row that only the copy has stays. add: only rows the copy does not have.
-- A table that is not listed stays as it is in the copy.
CREATE TEMP TABLE carried (position serial, grp text, tbl text, mode text) ON COMMIT DROP;
INSERT INTO carried (grp, tbl, mode) VALUES
  ('authority', 'shops', 'replace'), ('authority', 'installation_generations', 'replace'),
  ('authority', 'shop_credentials', 'replace'), ('authority', 'shop_credential_acquisitions', 'replace'),
  ('authority', 'signing_keys', 'replace'), ('authority', 'authorization_epoch_commands', 'replace'),
  ('authority', 'owner_lifecycle_decisions', 'replace'), ('authority', 'uninstall_destinations', 'replace'),
  ('authority', 'uninstall_destination_events', 'add'), ('authority', 'shop_privacy_identity', 'add'),
  ('authority', 'store_analytics', 'replace'), ('authority', 'analytics_deletions', 'add'),
  ('authority', 'site_visitors', 'replace'),
  ('authority', 'store_groups', 'add'), ('authority', 'store_group_members', 'add'),
  ('authority', 'designer_days', 'add'), ('authority', 'feature_settings', 'add'), ('authority', 'store_exceptions', 'add'),
  ('authority', 'test_stores', 'add'), ('authority', 'operator_changes', 'add'), ('authority', 'store_plans', 'replace'),
  ('authority', 'plan_changes', 'add'),
  ('artwork', 'artwork_assets', 'replace'), ('artwork', 'merchant_preview_assets', 'replace'),
  ('config', 'product_configs', 'replace'), ('config', 'config_revisions', 'replace'),
  ('config', 'config_revision_geometry', 'replace'), ('config', 'config_revision_presentation', 'replace'),
  ('config', 'config_revision_preview_assets', 'replace'), ('config', 'publication_operations', 'replace'),
  ('config', 'm4_publication_progress', 'replace'), ('config', 'm5_current_publication_pointer', 'replace'), ('config', 'method_catalog', 'replace'),
  ('config', 'merchant_preferences', 'replace'),
  ('quotes', 'accepted_quotes', 'add'), ('quotes', 'quote_authorization_sets', 'add'),
  ('quotes', 'quote_authorization_renewals', 'add'),
  ('quotes', 'purchase_offer_payloads', 'replace'), ('quotes', 'buyer_quote_ownership', 'add'),
  ('orders', 'purchase_orders', 'replace'), ('orders', 'purchase_bindings', 'replace'),
  ('orders', 'purchase_lines', 'replace'), ('orders', 'purchase_design_payloads', 'replace'),
  ('orders', 'purchase_observations', 'replace'), ('orders', 'purchase_paid_facts', 'replace'),
  ('orders', 'purchase_refund_facts', 'replace'), ('orders', 'purchase_artwork_events', 'replace'),
  ('orders', 'purchase_order_labels', 'replace'), ('orders', 'm9_order_usage', 'replace'),
  ('orders', 'm9_usage_delivery_intents', 'replace'),
  ('receipts', 'inbox_messages', 'add'), ('receipts', 'shopify_webhook_deliveries', 'add'),
  ('receipts', 'webhook_obligation_facts', 'add'), ('receipts', 'shopify_expired_transport', 'add'),
  ('receipts', 'uninstall_delivery_authority', 'add'), ('receipts', 'generic_uninstall_scopes', 'add'),
  ('receipts', 'generic_uninstall_dispositions', 'add');
-- Absent before migrations 109, 111, 112, 121, 123 and 124. Any other missing table must stop the carry.
DELETE FROM carried WHERE tbl IN ('store_analytics', 'analytics_deletions', 'designer_days', 'feature_settings', 'store_exceptions',
  'test_stores', 'operator_changes', 'store_plans', 'store_groups', 'store_group_members', 'site_visitors',
  'plan_changes') AND to_regclass('public.' || tbl) IS NULL;
DELETE FROM carried WHERE grp = ANY (string_to_array(current_setting('carry.skip'), ','));

CREATE TEMP TABLE report (tbl text, grp text, copy bigint, saved bigint, only_saved bigint, only_copy bigint, result bigint)
  ON COMMIT DROP;
CREATE FUNCTION carry.same_key(p_table text, p_left text, p_right text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT string_agg(format('%s.%I=%s.%I', p_left, a.attname, p_right, a.attname), ' AND ')
  FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
  WHERE k.contype = 'p' AND k.conrelid = format('public.%I', p_table)::regclass
$$;
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT c.relname, coalesce(r.grp, 'not carried') AS grp FROM pg_class c LEFT JOIN carried r ON r.tbl = c.relname
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'schema_migrations' LOOP
    EXECUTE format('INSERT INTO report SELECT %1$L, %2$L, (SELECT count(*) FROM public.%1$I), (SELECT count(*) FROM carry.%1$I),
      (SELECT count(*) FROM carry.%1$I s WHERE NOT EXISTS (SELECT 1 FROM public.%1$I c WHERE %3$s)),
      (SELECT count(*) FROM public.%1$I c WHERE NOT EXISTS (SELECT 1 FROM carry.%1$I s WHERE %3$s))',
      t.relname, t.grp, carry.same_key(t.relname, 'c', 's'));
  END LOOP;
END $$;
CREATE TEMP TABLE new_artwork ON COMMIT DROP AS
  SELECT asset_id FROM carry.artwork_assets EXCEPT SELECT asset_id FROM public.artwork_assets;

-- Deactivate erased shops with the normal triggers on, so the copy's signing keys of that installation are destroyed.
UPDATE public.installation_generations c SET deactivated_at = s.deactivated_at
  FROM carry.installation_generations s JOIN erased_shop USING (shop_id)
  WHERE c.shop_id = s.shop_id AND c.generation = s.generation AND c.deactivated_at IS NULL AND s.deactivated_at IS NOT NULL;

-- Row guards check how a live row may change, not a copy of a finished one. The foreign keys are checked below.
SET LOCAL session_replication_role = replica;
DO $$ DECLARE t record; names text; scope text; BEGIN
  FOR t IN SELECT c.relname AS tbl FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'shop_id'
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'inbox_messages' LOOP
    EXECUTE format('DELETE FROM public.%1$I c WHERE shop_id IN (SELECT shop_id FROM returned_shop)
      AND NOT EXISTS (SELECT 1 FROM carry.%1$I s WHERE %2$s)', t.tbl, carry.same_key(t.tbl, 'c', 's'));
  END LOOP;
  -- The same for what belongs to those rows but names no shop itself.
  DELETE FROM public.uninstall_destination_events WHERE capability_digest NOT IN (SELECT capability_digest FROM public.uninstall_destinations);
  DELETE FROM public.uninstall_delivery_authority WHERE capability_digest NOT IN (SELECT capability_digest FROM public.uninstall_destinations);
  DELETE FROM public.customer_artwork_submissions WHERE capability_hash NOT IN (SELECT capability_hash FROM public.customer_artwork_grants)
    OR event_id NOT IN (SELECT event_id FROM public.purchase_artwork_events);
  -- An erasure finds these only through the orders deleted above, so it could never remove them, nor finish.
  DELETE FROM public.customer_privacy_order_links c USING public.customer_privacy_receipts r WHERE r.inbox_id = c.inbox_id
    AND r.shop_id IN (SELECT shop_id FROM returned_shop) AND NOT EXISTS (SELECT 1 FROM carry.customer_privacy_order_links s
      WHERE s.inbox_id = c.inbox_id AND s.order_id = c.order_id);
  -- A day that only the copy has was sent or removed since: it must not be sent again.
  IF to_regclass('public.designer_days') IS NOT NULL THEN DELETE FROM public.designer_days; END IF;
  -- Nor a feature given or taken that was changed back since.
  IF to_regclass('public.store_exceptions') IS NOT NULL THEN
    DELETE FROM public.store_exceptions; DELETE FROM public.test_stores; DELETE FROM public.feature_settings;
  END IF;
  -- Nor a group, or a store in it, that was taken away since.
  IF to_regclass('public.store_groups') IS NOT NULL THEN
    DELETE FROM public.store_group_members; DELETE FROM public.store_groups;
    UPDATE public.operator_changes SET group_id = NULL WHERE group_id NOT IN (SELECT group_id FROM carry.store_groups);
  END IF;
  -- Nor a plan change from before its store was erased, or from deactivating it above.
  IF to_regclass('public.plan_changes') IS NOT NULL THEN DELETE FROM public.plan_changes; END IF;
  FOR t IN SELECT * FROM carried ORDER BY position LOOP
    SELECT string_agg(format('%I', attname), ',' ORDER BY attnum) INTO names FROM pg_attribute
      WHERE attrelid = format('public.%I', t.tbl)::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '';
    scope := CASE
      WHEN t.tbl = 'uninstall_destination_events' THEN 'capability_digest IN (SELECT capability_digest FROM public.uninstall_destinations)'
      WHEN t.tbl = 'uninstall_delivery_authority' THEN 'inbox_id IN (SELECT id FROM public.inbox_messages)
        AND capability_digest IN (SELECT capability_digest FROM public.uninstall_destinations)'
      WHEN t.tbl = 'inbox_messages' THEN '(shop_id IS NULL OR shop_id IN (SELECT shop_id FROM live_shop))'
      -- Only what fits the copy's own receipt. One that expired since is still whole there: step 7 expires it again.
      WHEN t.tbl = 'webhook_obligation_facts' THEN 'inbox_id IN (SELECT id FROM public.inbox_messages WHERE erasure_state = ''erased'')'
      WHEN t.tbl = 'shopify_expired_transport' THEN 'inbox_id IN (SELECT id FROM public.inbox_messages)
        AND inbox_id NOT IN (SELECT inbox_id FROM public.shopify_webhook_deliveries)'
      -- It names the shop, also an erased one; its receipt does not. The erasure finds the receipt only through it.
      WHEN t.tbl = 'generic_uninstall_scopes' THEN 'inbox_id IN (SELECT id FROM public.inbox_messages)'
      WHEN t.tbl = 'shop_privacy_identity' THEN 'shop_id NOT IN (SELECT e.shop_id FROM erased_shop e JOIN public.shops USING (shop_id))'
      -- A plan change names no store once that is erased.
      WHEN t.tbl IN ('analytics_deletions', 'feature_settings', 'store_groups', 'plan_changes') THEN 'true'
      WHEN t.tbl = 'site_visitors' THEN 'visitor_id IS NOT NULL'
      WHEN t.tbl = 'operator_changes' THEN '(shop_id IS NULL OR shop_id IN (SELECT shop_id FROM live_shop))'
      WHEN EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = format('public.%I', t.tbl)::regclass AND attname = 'shop_id')
        THEN 'shop_id IN (SELECT shop_id FROM live_shop)'
      ELSE 'inbox_id IN (SELECT id FROM public.inbox_messages)' END;
    IF t.mode = 'replace' THEN
      EXECUTE format('DELETE FROM public.%1$I c USING carry.%1$I s WHERE %2$s AND s.%3$s', t.tbl, carry.same_key(t.tbl, 'c', 's'), scope);
    END IF;
    EXECUTE format('INSERT INTO public.%1$I (%2$s) OVERRIDING SYSTEM VALUE SELECT %2$s FROM carry.%1$I WHERE %3$s %4$s',
      t.tbl, names, scope, CASE t.mode WHEN 'add' THEN 'ON CONFLICT DO NOTHING' ELSE '' END);
  END LOOP;
  -- An erased shop that the copy does not know, or knows with fewer installations, and its files not yet deleted.
  FOR t IN SELECT * FROM (VALUES ('shops', 'true'), ('installation_generations', 'true'),
      ('artwork_assets', 'state<>''DELETED'''), ('merchant_preview_assets', 'state<>''DELETED''')) v (tbl, wanted) LOOP
    SELECT string_agg(format('%I', attname), ',' ORDER BY attnum) INTO names FROM pg_attribute
      WHERE attrelid = format('public.%I', t.tbl)::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '';
    EXECUTE format('INSERT INTO public.%1$I (%2$s) SELECT %2$s FROM carry.%1$I
      WHERE shop_id IN (SELECT shop_id FROM erased_shop) AND %3$s ON CONFLICT DO NOTHING', t.tbl, names, t.wanted);
  END LOOP;
  -- Its erasure kept whether it was a test store. Absent before migration 116.
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.installation_generations'::regclass
      AND attname = 'development_store' AND NOT attisdropped) THEN
    UPDATE public.installation_generations c SET development_store = s.development_store
      FROM carry.installation_generations s JOIN erased_shop USING (shop_id)
      WHERE c.shop_id = s.shop_id AND c.generation = s.generation;
  END IF;
  -- And why it left. Absent before migration 124.
  IF to_regclass('public.plan_changes') IS NOT NULL THEN
    UPDATE public.installation_generations c SET uninstall_reason = s.uninstall_reason
      FROM carry.installation_generations s JOIN erased_shop USING (shop_id)
      WHERE c.shop_id = s.shop_id AND c.generation = s.generation;
  END IF;
END $$;
-- A store that turned usage statistics off stays off, also without the config group. Absent before migration 110.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.merchant_preferences'::regclass
      AND attname = 'usage_statistics' AND NOT attisdropped) THEN
    INSERT INTO public.merchant_preferences (shop_id, usage_statistics)
      SELECT shop_id, false FROM carry.merchant_preferences JOIN live_shop USING (shop_id) WHERE NOT usage_statistics
      ON CONFLICT (shop_id) DO UPDATE SET usage_statistics = false;
  END IF;
END $$;
UPDATE public.shops c SET current_generation = s.current_generation
  FROM carry.shops s JOIN erased_shop USING (shop_id) WHERE c.shop_id = s.shop_id AND c.current_generation < s.current_generation;
-- Without the orders, nothing in the copy refers to artwork uploaded since, so a later customer erasure could not
-- find it. Keep it at most 7 days then; recording its order again gives it the order's own deadline back.
UPDATE public.artwork_assets SET expires_at = least(expires_at, clock_timestamp() + interval '7 days')
  WHERE NOT EXISTS (SELECT 1 FROM carried WHERE grp = 'orders')
    AND asset_id IN (SELECT asset_id FROM new_artwork) AND state NOT IN ('DELETING', 'DELETED')
    AND collected_at < clock_timestamp();
SET LOCAL session_replication_role = origin;
SELECT setval('public.uninstall_destination_events_event_id_seq', max(event_id)) FROM public.uninstall_destination_events;
DO $$ BEGIN
  IF to_regclass('public.operator_changes') IS NOT NULL THEN
    PERFORM setval(pg_get_serial_sequence('public.operator_changes', 'change_id'), max(change_id)) FROM public.operator_changes;
  END IF;
END $$;

-- The guards were off, so prove every foreign key of the whole schema.
DO $$ DECLARE f record; broken bigint; failures text := ''; BEGIN
  FOR f IN SELECT k.conname, k.conrelid::regclass AS child, k.confrelid::regclass AS parent,
      string_agg(format('p.%I=c.%I', pa.attname, ca.attname), ' AND ') AS same,
      string_agg(format('c.%I IS NOT NULL', ca.attname), ' AND ') AS given
    FROM pg_constraint k CROSS JOIN LATERAL unnest(k.conkey, k.confkey) AS u (child_no, parent_no)
    JOIN pg_attribute ca ON ca.attrelid = k.conrelid AND ca.attnum = u.child_no
    JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.parent_no
    WHERE k.contype = 'f' AND k.connamespace = 'public'::regnamespace GROUP BY k.oid LOOP
    EXECUTE format('SELECT count(*) FROM %s c WHERE %s AND NOT EXISTS (SELECT 1 FROM %s p WHERE %s)', f.child, f.given, f.parent, f.same)
      INTO broken;
    IF broken > 0 THEN failures := failures || format(' %s=%s', f.conname, broken); END IF;
  END LOOP;
  IF failures <> '' THEN RAISE EXCEPTION 'rows without their parent:%', failures; END IF;
END $$;
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT tbl FROM report LOOP
    EXECUTE format('UPDATE report SET result = (SELECT count(*) FROM public.%1$I) WHERE tbl = %1$L', t.tbl);
  END LOOP;
END $$;
DROP SCHEMA carry CASCADE;
\o
SELECT 'table|group|in copy|in saved|only in saved|only in copy|after';
SELECT concat_ws('|', tbl, grp, copy, saved, only_saved, only_copy, result) FROM report
  WHERE only_saved > 0 OR only_copy > 0 OR result <> copy ORDER BY grp = 'not carried', grp, tbl;
COMMIT;
SELECT 'carry forward finished; extensions: ' || string_agg(extname, ',') FROM pg_extension;
