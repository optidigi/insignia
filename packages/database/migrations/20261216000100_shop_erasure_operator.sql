-- insignia:manual-apply
-- Isolated rehearsal only. The compatible restore format is a separate change.
-- migrate:up
-- #1032 admission is available only in the isolated PostgreSQL rehearsal.
CREATE SCHEMA shop_erasure_operator;

CREATE TABLE shop_erasure_operator.approvals (
 approval_id uuid PRIMARY KEY,
 case_ref uuid NOT NULL,
 operator_name name NOT NULL,
 approved_by name NOT NULL,
 privacy_inbox_id uuid NOT NULL,
 uninstall_inbox_id uuid NOT NULL,
 evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
 review_digest text NOT NULL CHECK (review_digest ~ '^[0-9a-f]{64}$'),
 ceilings jsonb NOT NULL,
 lock_ms integer NOT NULL CHECK (lock_ms BETWEEN 1 AND 100),
 statement_ms integer NOT NULL CHECK (statement_ms BETWEEN lock_ms AND 3000),
 transaction_ms integer NOT NULL CHECK (transaction_ms BETWEEN statement_ms AND 5000),
 approved_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK (expires_at > approved_at AND expires_at <= approved_at + interval '15 minutes')
);

-- A named login can submit its approval reference, but this row grants no
-- erasure effects. The isolated owner runner sees only committed requests.
CREATE TABLE shop_erasure_operator.requests (
 approval_id uuid PRIMARY KEY REFERENCES shop_erasure_operator.approvals(approval_id),
 requested_at timestamptz NOT NULL CHECK (isfinite(requested_at))
);

-- This is the committed authority and restore record. No FK to raw transport
-- or to the execution approval: neither can be recreated by restore.
CREATE TABLE shop_erasure_operator.decisions (
 approval_id uuid PRIMARY KEY,
 case_ref uuid NOT NULL UNIQUE,
 shop_id text NOT NULL,
 installation_generation bigint NOT NULL CHECK (installation_generation > 1),
 installation_token text NOT NULL CHECK (installation_token ~ '^erased:[0-9a-f]{64}$'),
 privacy_inbox_id uuid NOT NULL REFERENCES public.customer_privacy_receipts(inbox_id),
 uninstall_inbox_id uuid NOT NULL,
 scope_observed_at timestamptz NOT NULL CHECK (isfinite(scope_observed_at)),
 operator_name name NOT NULL,
 approved_by name NOT NULL,
 evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
 review_digest text NOT NULL CHECK (review_digest ~ '^[0-9a-f]{64}$'),
 counts jsonb NOT NULL CHECK (jsonb_typeof(counts) = 'object'),
 reason text NOT NULL CHECK (reason = 'EARLY_BLOCKED_SHOP_REDACT'),
 approved_at timestamptz NOT NULL CHECK (isfinite(approved_at)),
 decided_at timestamptz NOT NULL CHECK (isfinite(decided_at)),
 expires_at timestamptz NOT NULL CHECK (decided_at < expires_at AND isfinite(expires_at)),
 UNIQUE (shop_id,installation_generation),
 FOREIGN KEY (shop_id,installation_generation) REFERENCES public.installation_generations(shop_id,generation)
);
CREATE TRIGGER approval_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON shop_erasure_operator.approvals
 FOR EACH STATEMENT EXECUTE FUNCTION public.reject_quote_mutation();
CREATE TRIGGER request_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON shop_erasure_operator.requests
 FOR EACH STATEMENT EXECUTE FUNCTION public.reject_quote_mutation();
CREATE TRIGGER decision_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON shop_erasure_operator.decisions
 FOR EACH STATEMENT EXECUTE FUNCTION public.reject_quote_mutation();

CREATE FUNCTION shop_erasure_operator.require_fixture() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF current_database()<>'insignia_local' OR current_setting('listen_addresses')<>'' OR inet_server_addr() IS NOT NULL
    OR (SELECT max(version) FROM public.schema_migrations)<>'20261216000100'
 THEN RAISE EXCEPTION 'isolated PostgreSQL rehearsal required'; END IF;
 -- Named operator and owner must authenticate independently, even in a fixture.
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_hba_file_rules WHERE type='local' AND auth_method='scram-sha-256')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL OR (type='local' AND auth_method<>'scram-sha-256'))
 THEN RAISE EXCEPTION 'SCRAM-authenticated rehearsal required'; END IF;
 IF to_regclass('pgboss.version') IS NULL OR (SELECT array_agg(version) FROM pgboss.version) IS DISTINCT FROM ARRAY[48]
 THEN RAISE EXCEPTION 'reviewed queue schema required'; END IF;
END $$;

-- Owner read-only snapshot. Admission calls it again after taking the locks.
-- Reason codes, counts and keyed evidence only. Keep body/route data here.
CREATE FUNCTION shop_erasure_operator.preflight(p_privacy uuid,p_uninstall uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp SET timezone='UTC' AS $$
DECLARE
 receipt public.customer_privacy_receipts%ROWTYPE;
 request public.inbox_messages%ROWTYPE;
 callback public.inbox_messages%ROWTYPE;
 target public.shops%ROWTYPE;
 installed public.installation_generations%ROWTYPE;
 scope public.uninstall_privacy_scopes%ROWTYPE;
 destination public.uninstall_destinations%ROWTYPE;
 domain_key text;
 routed_inboxes uuid[];
 counts jsonb;
BEGIN
 PERFORM shop_erasure_operator.require_fixture();
 SELECT * INTO receipt FROM public.customer_privacy_receipts WHERE inbox_id=p_privacy;
 SELECT * INTO request FROM public.inbox_messages WHERE id=p_privacy;
 IF receipt.operation IS DISTINCT FROM 'SHOP_ERASURE_BLOCKED'
    OR request.source IS DISTINCT FROM 'shopify' OR request.retention_class IS DISTINCT FROM 'shopify-webhook'
    OR request.state IS DISTINCT FROM 'processed' OR request.erasure_state IS DISTINCT FROM 'erased'
    OR request.payload IS DISTINCT FROM ''::bytea OR request.payload_sha256 IS DISTINCT FROM receipt.raw_body_sha256
    OR (request.shop_id IS NOT NULL AND request.shop_id<>receipt.shop_id)
    OR EXISTS (SELECT 1 FROM public.webhook_obligation_facts WHERE inbox_id=p_privacy AND facts_erased_at IS NULL)
 THEN RAISE EXCEPTION 'verified blocked privacy receipt required'; END IF;
 SELECT * INTO target FROM public.shops WHERE shop_id=receipt.shop_id;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=target.shop_id AND generation=target.current_generation;
 IF installed.generation IS NULL OR installed.generation<2 OR installed.deactivated_at IS NULL
    OR installed.external_installation_id IS NULL OR installed.external_installation_id LIKE 'erased:%'
    OR target.shopify_shop_id IS NULL OR request.collected_at<installed.activated_at
 THEN RAISE EXCEPTION 'exact inactive current successor required'; END IF;
 IF installed.deactivated_at>clock_timestamp()-interval '48 hours'
 THEN RAISE EXCEPTION 'successor uninstall grace period has not elapsed'; END IF;

 SELECT * INTO scope FROM public.uninstall_privacy_scopes WHERE privacy_inbox_id=p_privacy;
 IF scope.observation_kind IS DISTINCT FROM 'original_processing' OR scope.shop_id IS DISTINCT FROM target.shop_id
    OR scope.generation_ceiling IS DISTINCT FROM installed.generation OR scope.observed_at<request.collected_at
 THEN RAISE EXCEPTION 'original exact frozen scope required'; END IF;
 -- A live route must agree. Compacted receipts retain their own shop binding.
 IF EXISTS (SELECT 1 FROM public.shopify_webhook_deliveries d WHERE d.inbox_id=p_privacy
                AND (d.topic<>'shop/redact' OR d.shop_domain<>target.shop_domain))
    OR EXISTS (SELECT 1 FROM public.shopify_expired_transport x WHERE x.inbox_id=p_privacy AND x.topic<>'shop/redact')
 THEN RAISE EXCEPTION 'blocked receipt routing conflict'; END IF;

 SELECT d.* INTO destination FROM public.uninstall_delivery_authority a
  JOIN public.uninstall_destinations d USING(capability_digest) WHERE a.inbox_id=p_uninstall;
 SELECT * INTO callback FROM public.inbox_messages WHERE id=p_uninstall;
 IF destination.shop_id IS DISTINCT FROM target.shop_id OR destination.installation_generation IS DISTINCT FROM installed.generation
    OR destination.external_installation_id IS DISTINCT FROM installed.external_installation_id
    OR destination.state NOT IN ('dispatched','registered','retired')
    OR callback.source IS DISTINCT FROM 'shopify' OR callback.retention_class IS DISTINCT FROM 'shopify-webhook'
    OR callback.state IS DISTINCT FROM 'processed' OR callback.shop_id IS DISTINCT FROM target.shop_id
    OR callback.installation_generation IS DISTINCT FROM installed.generation
    OR callback.collected_at<destination.dispatched_at
    OR NOT EXISTS (
      SELECT 1 FROM public.shopify_webhook_deliveries d WHERE d.inbox_id=p_uninstall AND d.topic='app/uninstalled'
        AND d.shop_domain=target.shop_domain
      UNION ALL SELECT 1 FROM public.shopify_expired_transport x WHERE x.inbox_id=p_uninstall AND x.topic='app/uninstalled')
 THEN RAISE EXCEPTION 'settled exact private uninstall proof required'; END IF;
 IF EXISTS (
    SELECT 1 FROM public.uninstall_delivery_authority a JOIN public.uninstall_destinations d USING(capability_digest)
    JOIN public.inbox_messages u ON u.id=a.inbox_id
    WHERE d.shop_id=target.shop_id AND d.installation_generation=installed.generation
      AND d.external_installation_id=installed.external_installation_id AND d.state IN ('dispatched','registered','retired')
      AND u.collected_at<=request.collected_at)
 THEN RAISE EXCEPTION 'normal successor collection order qualifies'; END IF;
 IF EXISTS (
    SELECT 1 FROM public.customer_privacy_receipts r JOIN public.inbox_messages e ON e.id=r.inbox_id
    WHERE r.shop_id=target.shop_id AND r.inbox_id<>p_privacy
      AND r.operation IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED') AND e.collected_at>=request.collected_at)
 THEN RAISE EXCEPTION 'another potentially qualifying shop receipt requires normal review'; END IF;
 IF EXISTS (SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=target.shop_id AND f.installation_generation=installed.generation)
    OR EXISTS (SELECT 1 FROM public.shop_privacy_successor_decisions d WHERE d.shop_id=target.shop_id AND d.installation_generation=installed.generation)
 THEN RAISE EXCEPTION 'existing successor fence or decision requires review'; END IF;
 IF EXISTS (
    SELECT 1 FROM public.installation_generations i WHERE i.shop_id=target.shop_id AND i.generation<installed.generation
     AND (i.deactivated_at IS NULL OR NOT (
       EXISTS (SELECT 1 FROM public.shop_privacy_finalization_targets t
         WHERE t.shop_id=i.shop_id AND t.installation_generation=i.generation)
       OR EXISTS (SELECT 1 FROM public.shop_privacy_finalization f
         WHERE f.shop_id=i.shop_id AND f.installation_generation=i.generation AND f.drained_at IS NOT NULL))))
 THEN RAISE EXCEPTION 'predecessor erasure authority required'; END IF;
 IF public.shop_privacy_has_open_data_request(target.shop_id)
    OR EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.shop_id=target.shop_id AND r.request_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM public.customer_order_erasure_fences f WHERE f.shop_id=target.shop_id)
    OR EXISTS (SELECT 1 FROM public.customer_privacy_order_links l JOIN public.customer_privacy_receipts r USING(inbox_id) WHERE r.shop_id=target.shop_id)
 THEN RAISE EXCEPTION 'customer privacy obligation requires resolution'; END IF;

 domain_key:=public.shop_privacy_digest(jsonb_build_array('shop-domain',target.shop_domain));
 -- Match pending verified privacy by signed shop as well as routing. An unknown
 -- signed shop after expiry cannot safely be ruled out based on headers alone.
 IF EXISTS (
    SELECT 1 FROM public.inbox_messages e
    LEFT JOIN public.shopify_webhook_deliveries d ON d.inbox_id=e.id
    LEFT JOIN public.shopify_expired_transport x ON x.inbox_id=e.id
    LEFT JOIN public.webhook_obligation_facts w ON w.inbox_id=e.id
    WHERE e.state<>'processed' AND e.source='shopify'
      AND (e.shop_id=target.shop_id OR d.shop_domain=target.shop_domain OR x.domain_digest=domain_key
        OR (coalesce(d.topic,x.topic,'unsupported') IN ('shop/redact','customers/data_request','customers/redact','unsupported')
          AND coalesce(w.captured_fields->>'shop_id',public.privacy_webhook_identity(e.payload)->>'shop',
                       target.shopify_shop_id)=target.shopify_shop_id)))
    OR EXISTS (
      SELECT 1 FROM public.shopify_webhook_deliveries d JOIN public.inbox_messages e ON e.id=d.inbox_id
      WHERE e.installation_generation IS NULL AND (e.shop_id=target.shop_id OR d.shop_domain=target.shop_domain)
        AND NOT EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=d.inbox_id AND r.shop_id=target.shop_id)
        AND NOT EXISTS (SELECT 1 FROM public.generic_uninstall_scopes g WHERE g.inbox_id=d.inbox_id AND g.shop_id=target.shop_id))
    OR EXISTS (
      SELECT 1 FROM public.shopify_expired_transport x JOIN public.inbox_messages e ON e.id=x.inbox_id
      LEFT JOIN public.webhook_obligation_facts w ON w.inbox_id=e.id
      WHERE x.topic IN ('shop/redact','customers/data_request','customers/redact','unsupported')
        AND NOT EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=e.id)
        AND (e.shop_id=target.shop_id OR x.domain_digest=domain_key
          OR (w.facts_erased_at IS NULL AND coalesce(w.captured_fields->>'shop_id',target.shopify_shop_id)=target.shopify_shop_id)))
    OR EXISTS (
      SELECT 1 FROM public.generic_uninstall_scopes g JOIN public.inbox_messages e ON e.id=g.inbox_id
      WHERE g.shop_id=target.shop_id AND e.state<>'processed')
 THEN RAISE EXCEPTION 'unresolved verified transport'; END IF;

 -- Limit the queue ID array even if a reviewed ceiling would be exceeded.
 SELECT ARRAY(SELECT d.inbox_id FROM public.shopify_webhook_deliveries d JOIN public.inbox_messages e ON e.id=d.inbox_id
    WHERE d.shop_domain=target.shop_domain OR e.shop_id=target.shop_id ORDER BY d.inbox_id LIMIT 101)
 INTO routed_inboxes;
 IF cardinality(routed_inboxes)>100 OR EXISTS (
    SELECT 1 FROM pgboss.job WHERE name='insignia.shopify-webhook.v1' AND id=ANY(routed_inboxes)
      AND data IS DISTINCT FROM jsonb_build_object('inboxId',id))
 THEN RAISE EXCEPTION 'transport budget or queue identity conflict'; END IF;

 -- Price every immediate mutation, including the four fence triggers and the
 -- purchase payload trigger. Shared and storage counts also pin the reviewed
 -- residual scope. When quote/asset helpers could follow payload references or
 -- scan drafts outside the target, require that fan-out to be empty.
 IF (EXISTS (SELECT 1 FROM public.accepted_quotes WHERE shop_id=target.shop_id AND installation_generation=installed.generation)
      OR EXISTS (SELECT 1 FROM public.artwork_assets WHERE shop_id=target.shop_id AND installation_generation=installed.generation))
    AND (EXISTS (SELECT 1 FROM public.quote_proposals WHERE shop_id=target.shop_id)
      OR EXISTS (SELECT 1 FROM public.design_drafts WHERE shop_id=target.shop_id))
    OR (EXISTS (SELECT 1 FROM public.accepted_quotes WHERE shop_id=target.shop_id AND installation_generation=installed.generation)
      AND (EXISTS (SELECT 1 FROM public.purchase_design_payloads WHERE shop_id=target.shop_id)
        OR EXISTS (SELECT 1 FROM public.purchase_offer_payloads WHERE shop_id=target.shop_id)))
 THEN RAISE EXCEPTION 'quote or artwork staging fan-out requires review'; END IF;

 SELECT jsonb_object_agg(category,amount) INTO counts FROM (VALUES
   ('quotes',(SELECT count(*) FROM public.accepted_quotes WHERE shop_id=target.shop_id AND installation_generation=installed.generation)),
   ('artwork',(SELECT count(*) FROM public.artwork_assets WHERE shop_id=target.shop_id AND installation_generation=installed.generation)),
   ('previews',(SELECT count(*) FROM public.merchant_preview_assets WHERE shop_id=target.shop_id)),
   ('offer_payloads',(SELECT count(*) FROM public.purchase_offer_payloads WHERE shop_id=target.shop_id AND installation_generation=installed.generation AND erased_at IS NULL)),
   ('design_payloads',(SELECT count(*) FROM public.purchase_design_payloads WHERE shop_id=target.shop_id AND installation_generation=installed.generation AND erased_at IS NULL)),
   ('artwork_events',(SELECT count(*) FROM public.purchase_artwork_events WHERE shop_id=target.shop_id AND installation_generation=installed.generation AND kind='ATTACH' AND erased_at IS NULL)),
   ('purchase_labels',(SELECT count(*) FROM public.purchase_order_labels l JOIN public.purchase_orders o USING(shop_id,purchase_id)
                         WHERE o.shop_id=target.shop_id AND o.installation_generation=installed.generation)),
   ('artwork_grants',(SELECT count(*) FROM public.customer_artwork_grants WHERE shop_id=target.shop_id AND installation_generation=installed.generation)),
   ('artwork_submissions',(SELECT count(*) FROM public.customer_artwork_submissions s JOIN public.customer_artwork_grants g USING(capability_hash)
                             WHERE g.shop_id=target.shop_id AND g.installation_generation=installed.generation)),
   ('artwork_notifications',(SELECT count(*) FROM public.customer_artwork_notifications WHERE shop_id=target.shop_id AND installation_generation=installed.generation)),
   ('method_catalog',(SELECT count(*) FROM public.method_catalog WHERE shop_id=target.shop_id)),
   ('merchant_preferences',(SELECT count(*) FROM public.merchant_preferences WHERE shop_id=target.shop_id)),
   ('idempotency_records',(SELECT count(*) FROM public.idempotency_records WHERE shop_id=target.shop_id)),
   ('product_configs',(SELECT count(*) FROM public.product_configs WHERE shop_id=target.shop_id)),
   ('config_revisions',(SELECT count(*) FROM public.config_revisions WHERE shop_id=target.shop_id)),
   ('config_revision_geometry',(SELECT count(*) FROM public.config_revision_geometry WHERE shop_id=target.shop_id)),
   ('config_revision_presentation',(SELECT count(*) FROM public.config_revision_presentation WHERE shop_id=target.shop_id)),
   ('webhook_routes',cardinality(routed_inboxes)),
   ('queue_jobs',(SELECT count(*) FROM pgboss.job WHERE name='insignia.shopify-webhook.v1' AND id=ANY(routed_inboxes)))
 ) AS category_count(category,amount);
 RETURN jsonb_build_object('counts',counts,'digest',public.shop_privacy_digest(jsonb_build_array(
   'operator-shop-erasure-v1',current_database(),(SELECT jsonb_agg(version ORDER BY version) FROM public.schema_migrations),
   to_jsonb(target),to_jsonb(installed),to_jsonb(receipt),request.collected_at,request.purge_after,to_jsonb(scope),
   to_jsonb(destination),p_uninstall,callback.payload_sha256,callback.collected_at,callback.purge_after,counts)));
END $$;

-- The review digest references the private case record: release/app/environment,
-- reason (early blocked receipt), backup/replica disposition, object inventory,
-- legal-hold clearance and rehearsal restore preflight. Those are owner-attested
-- facts outside this DB. This issuer has no application or named-operator grant.
CREATE FUNCTION shop_erasure_operator.approve(
 p_approval uuid,p_case uuid,p_operator name,p_privacy uuid,p_uninstall uuid,p_evidence text,
 p_review text,p_attestation jsonb,p_ceilings jsonb,p_expiry timestamptz,p_lock_ms integer,p_statement_ms integer,p_transaction_ms integer
) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE live jsonb;
BEGIN
 IF p_attestation IS DISTINCT FROM
    '{"backupDisposition":"DISPOSABLE","objectCustody":"DISPOSABLE","legalHold":"CLEAR","restorePreflight":"ISOLATED_PASSED"}'::jsonb
 THEN RAISE EXCEPTION 'reviewed isolated restore and hold clearance required'; END IF;
 live:=shop_erasure_operator.preflight(p_privacy,p_uninstall);
 IF live->>'digest' IS DISTINCT FROM p_evidence THEN RAISE EXCEPTION 'preflight evidence changed'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=p_operator AND rolcanlogin AND NOT rolsuper
    AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls AND NOT pg_has_role(oid,current_user,'MEMBER'))
 THEN RAISE EXCEPTION 'independent named operator login required'; END IF;
 IF jsonb_typeof(p_ceilings) IS DISTINCT FROM 'object'
    OR ARRAY(SELECT jsonb_object_keys(p_ceilings) ORDER BY 1)
        IS DISTINCT FROM ARRAY(SELECT jsonb_object_keys(live->'counts') ORDER BY 1)
    OR EXISTS (SELECT 1 FROM jsonb_each_text(p_ceilings) v
       WHERE jsonb_typeof(p_ceilings->v.key)<>'number' OR v.value !~ '^(0|[1-9][0-9]?|100)$'
          OR (live->'counts'->>v.key)::integer > CASE WHEN v.value ~ '^(0|[1-9][0-9]?|100)$' THEN v.value::integer END)
 THEN RAISE EXCEPTION 'reviewed row budget required'; END IF;
 INSERT INTO shop_erasure_operator.approvals VALUES (
   p_approval,p_case,p_operator,session_user,p_privacy,p_uninstall,p_evidence,p_review,p_ceilings,
   p_lock_ms,p_statement_ms,p_transaction_ms,clock_timestamp(),p_expiry);
END $$;

-- The named operator can submit a request or read back its own committed
-- result. Even an operator who controls this transaction has no staging path.
CREATE FUNCTION shop_erasure_operator.request(p_approval uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET timezone='UTC' AS $$
DECLARE
 a shop_erasure_operator.approvals%ROWTYPE;
 result shop_erasure_operator.decisions%ROWTYPE;
 requested_at timestamptz;
BEGIN
 PERFORM shop_erasure_operator.require_fixture();
 SELECT * INTO a FROM shop_erasure_operator.approvals WHERE approval_id=p_approval AND operator_name=session_user;
 IF NOT FOUND THEN RAISE EXCEPTION 'named operator approval required'; END IF;
 SELECT * INTO result FROM shop_erasure_operator.decisions WHERE approval_id=p_approval;
 IF FOUND THEN
   RETURN jsonb_build_object('kind','GENERATION_ERASURE_STAGED','approvalId',result.approval_id,'decidedAt',result.decided_at);
 END IF;
 requested_at:=clock_timestamp();
 IF requested_at>=a.expires_at THEN RAISE EXCEPTION 'operator approval expired'; END IF;
 INSERT INTO shop_erasure_operator.requests VALUES(a.approval_id,requested_at) ON CONFLICT DO NOTHING;
 RETURN jsonb_build_object('kind','APPROVAL_REQUESTED','approvalId',a.approval_id);
END $$;

-- Invoker rights and owner ACL only. The reviewed fixture runner owns the
-- connection and submits one parameterized statement in an implicit transaction.
CREATE FUNCTION shop_erasure_operator.admit(p_approval uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp SET timezone='UTC' AS $$
DECLARE
 a shop_erasure_operator.approvals%ROWTYPE;
 result shop_erasure_operator.decisions%ROWTYPE;
 live jsonb;
 installed public.installation_generations%ROWTYPE;
 item record;
BEGIN
 IF current_user<>session_user OR current_user<>pg_get_userbyid((
    SELECT relowner FROM pg_catalog.pg_class WHERE oid='shop_erasure_operator.decisions'::regclass))
 THEN RAISE EXCEPTION 'schema-owner runner required' USING ERRCODE='insufficient_privilege'; END IF;
 PERFORM shop_erasure_operator.require_fixture();
 SELECT approved.* INTO a FROM shop_erasure_operator.approvals approved
 JOIN shop_erasure_operator.requests submitted USING(approval_id)
 WHERE approved.approval_id=p_approval AND submitted.requested_at<approved.expires_at
 FOR UPDATE OF approved NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'committed named operator request required'; END IF;
 SELECT * INTO result FROM shop_erasure_operator.decisions WHERE approval_id=p_approval;
 IF FOUND THEN
   RETURN jsonb_build_object('kind','GENERATION_ERASURE_STAGED','approvalId',result.approval_id,'decidedAt',result.decided_at);
 END IF;
 IF clock_timestamp()>=a.expires_at THEN RAISE EXCEPTION 'operator approval expired'; END IF;
 -- The owner runner sets these before PostgreSQL starts the transaction.
 -- Validate the actual server budgets against the locked immutable approval.
 IF current_setting('transaction_isolation')<>'read committed' OR EXISTS (
   SELECT 1 FROM pg_catalog.pg_settings s JOIN (VALUES
      ('lock_timeout',a.lock_ms),('statement_timeout',a.statement_ms),('transaction_timeout',a.transaction_ms)
   ) AS budget(name,ms) USING(name) WHERE s.setting::integer NOT BETWEEN 1 AND budget.ms)
 THEN RAISE EXCEPTION 'read committed and approved timeouts required'; END IF;

 PERFORM 1 FROM public.shops s JOIN public.customer_privacy_receipts r USING(shop_id)
    WHERE r.inbox_id=a.privacy_inbox_id FOR UPDATE OF s NOWAIT;
 SELECT i.* INTO installed FROM public.installation_generations i JOIN public.shops s
    ON i.shop_id=s.shop_id AND i.generation=s.current_generation
    JOIN public.customer_privacy_receipts r ON r.shop_id=s.shop_id
    WHERE r.inbox_id=a.privacy_inbox_id FOR UPDATE OF i NOWAIT;
 -- Ingress commits the immutable collection time in inbox_messages before any
 -- routing or tenant lock. NOWAIT refuses in-flight writes, including unrelated
 -- ones. The locked read sees all earlier commits under READ COMMITTED.
 LOCK TABLE public.inbox_messages,public.shopify_webhook_deliveries,public.shopify_expired_transport,
   public.webhook_obligation_facts,public.customer_privacy_receipts,public.uninstall_privacy_scopes,
   public.uninstall_delivery_authority,public.uninstall_destinations,public.generic_uninstall_scopes,
   public.customer_privacy_order_links,public.customer_order_erasure_fences,pgboss.job,
   public.accepted_quotes,public.artwork_assets,public.merchant_preview_assets,public.quote_proposals,public.design_drafts,
   public.purchase_design_payloads,public.purchase_offer_payloads,public.purchase_artwork_events,
   public.purchase_orders,public.purchase_order_labels,public.customer_artwork_notifications,
   public.customer_artwork_submissions,public.customer_artwork_grants,public.method_catalog,
   public.merchant_preferences,public.idempotency_records,public.product_configs,public.config_revisions,
   public.config_revision_geometry,public.config_revision_presentation
   IN SHARE ROW EXCLUSIVE MODE NOWAIT;
 live:=shop_erasure_operator.preflight(a.privacy_inbox_id,a.uninstall_inbox_id);
 IF EXISTS (SELECT 1 FROM jsonb_each_text(live->'counts') v WHERE v.value::integer>(a.ceilings->>v.key)::integer)
 THEN RAISE EXCEPTION 'reviewed row budget exceeded'; END IF;
 IF live->>'digest' IS DISTINCT FROM a.evidence_digest THEN RAISE EXCEPTION 'preflight evidence changed'; END IF;
 IF clock_timestamp()>=least(a.expires_at,transaction_timestamp()+a.transaction_ms*interval '1 ms')
 THEN RAISE EXCEPTION 'operator transaction deadline exceeded'; END IF;

 INSERT INTO shop_erasure_operator.decisions
 SELECT a.approval_id,a.case_ref,installed.shop_id,installed.generation,
   public.shop_privacy_installation_token(installed.shop_id,installed.external_installation_id),
   a.privacy_inbox_id,a.uninstall_inbox_id,s.observed_at,a.operator_name,a.approved_by,
   a.evidence_digest,a.review_digest,live->'counts','EARLY_BLOCKED_SHOP_REDACT',a.approved_at,clock_timestamp(),a.expires_at
 FROM public.uninstall_privacy_scopes s WHERE s.privacy_inbox_id=a.privacy_inbox_id
 RETURNING * INTO result;
 INSERT INTO public.shop_privacy_fences(shop_id,installation_generation,source_inbox_id)
 VALUES(installed.shop_id,installed.generation,a.privacy_inbox_id);
 FOR item IN SELECT quote_id FROM public.accepted_quotes WHERE shop_id=installed.shop_id AND installation_generation=installed.generation ORDER BY quote_id
 LOOP PERFORM public.customer_privacy_fence_quote(installed.shop_id,item.quote_id,a.privacy_inbox_id); END LOOP;
 FOR item IN SELECT asset_id FROM public.artwork_assets WHERE shop_id=installed.shop_id AND installation_generation=installed.generation ORDER BY asset_id
 LOOP PERFORM public.customer_privacy_fence_asset(installed.shop_id,item.asset_id,a.privacy_inbox_id); END LOOP;
 UPDATE public.purchase_design_payloads SET payload=NULL,erased_at=result.decided_at
 WHERE shop_id=installed.shop_id AND installation_generation=installed.generation AND erased_at IS NULL;
 UPDATE public.purchase_offer_payloads SET payload=NULL,erased_at=result.decided_at
 WHERE shop_id=installed.shop_id AND installation_generation=installed.generation AND erased_at IS NULL;
 UPDATE public.purchase_artwork_events SET asset_id=NULL,placement_id=NULL,group_index=NULL,erased_at=result.decided_at
 WHERE shop_id=installed.shop_id AND installation_generation=installed.generation AND kind='ATTACH' AND erased_at IS NULL;
 IF clock_timestamp()>=least(a.expires_at,transaction_timestamp()+a.transaction_ms*interval '1 ms')
 THEN RAISE EXCEPTION 'operator transaction deadline exceeded'; END IF;
 RETURN jsonb_build_object('kind','GENERATION_ERASURE_STAGED','approvalId',result.approval_id,'decidedAt',result.decided_at);
END $$;

-- A private schema also protects helpers if a deployment has broad default
-- privileges. Strip any object-level default grants before a named login may
-- separately receive USAGE and EXECUTE on request alone.
DO $$
DECLARE grantee record;
BEGIN
 REVOKE ALL ON SCHEMA shop_erasure_operator FROM PUBLIC;
 REVOKE ALL ON ALL TABLES IN SCHEMA shop_erasure_operator FROM PUBLIC;
 REVOKE ALL ON ALL FUNCTIONS IN SCHEMA shop_erasure_operator FROM PUBLIC;
 FOR grantee IN
   SELECT DISTINCT r.rolname FROM pg_catalog.pg_roles r
   JOIN (
     SELECT a.grantee FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE c.relnamespace='shop_erasure_operator'::regnamespace
     UNION SELECT a.grantee FROM pg_catalog.pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
       WHERE p.pronamespace='shop_erasure_operator'::regnamespace
     UNION SELECT a.grantee FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
       WHERE n.oid='shop_erasure_operator'::regnamespace
   ) grants ON grants.grantee=r.oid WHERE r.rolname<>current_user
 LOOP
   EXECUTE format('REVOKE ALL ON SCHEMA shop_erasure_operator FROM %I CASCADE',grantee.rolname);
   EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA shop_erasure_operator FROM %I CASCADE',grantee.rolname);
   EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA shop_erasure_operator FROM %I CASCADE',grantee.rolname);
 END LOOP;
END $$;

-- Recognize operator decisions only as exact-generation fence backing.
CREATE OR REPLACE FUNCTION public.erase_method_catalog_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target public.shops%ROWTYPE; installed public.installation_generations%ROWTYPE;
 saved public.customer_privacy_receipts%ROWTYPE; collected timestamptz;
BEGIN
 SELECT * INTO target FROM public.shops WHERE shop_id=NEW.shop_id FOR UPDATE;
 IF NEW.installation_generation<>target.current_generation THEN RETURN NEW; END IF;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=NEW.shop_id AND generation=target.current_generation;
 SELECT * INTO saved FROM public.customer_privacy_receipts WHERE inbox_id=NEW.source_inbox_id;
 SELECT collected_at INTO collected FROM public.inbox_messages WHERE id=NEW.source_inbox_id;
 IF installed.deactivated_at IS NULL OR saved.shop_id IS DISTINCT FROM NEW.shop_id OR
  (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM shop_erasure_operator.decisions d
     WHERE d.privacy_inbox_id=NEW.source_inbox_id AND d.shop_id=NEW.shop_id
       AND d.installation_generation=NEW.installation_generation
       AND d.installation_token=public.shop_privacy_installation_token(installed.shop_id,installed.external_installation_id)) AND
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.method_catalog WHERE shop_id=NEW.shop_id;
 -- This namespace owns mutable method-command metadata only. Preserve command
 -- dedup identity and all unrelated namespaces/economic/historical records.
 UPDATE public.idempotency_records SET result_ref='{"kind":"conflict","message":"Method library erased. Reload before making a new change."}'
 WHERE shop_id=NEW.shop_id AND namespace LIKE 'merchant-method-%' AND status='completed';
 RETURN NEW;
END $$;

-- The other two AFTER INSERT fence triggers apply the same backing check
-- (20261105000200, 20261105000500); a successor decision now also backs a fence.
CREATE OR REPLACE FUNCTION public.erase_merchant_preferences_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target public.shops%ROWTYPE; installed public.installation_generations%ROWTYPE;
 saved public.customer_privacy_receipts%ROWTYPE; collected timestamptz;
BEGIN
 SELECT * INTO target FROM public.shops WHERE shop_id=NEW.shop_id FOR UPDATE;
 IF NEW.installation_generation<>target.current_generation THEN RETURN NEW; END IF;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=NEW.shop_id AND generation=target.current_generation;
 SELECT * INTO saved FROM public.customer_privacy_receipts WHERE inbox_id=NEW.source_inbox_id;
 SELECT collected_at INTO collected FROM public.inbox_messages WHERE id=NEW.source_inbox_id;
 IF installed.deactivated_at IS NULL OR saved.shop_id IS DISTINCT FROM NEW.shop_id OR
  (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM shop_erasure_operator.decisions d
     WHERE d.privacy_inbox_id=NEW.source_inbox_id AND d.shop_id=NEW.shop_id
       AND d.installation_generation=NEW.installation_generation
       AND d.installation_token=public.shop_privacy_installation_token(installed.shop_id,installed.external_installation_id)) AND
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.merchant_preferences WHERE shop_id=NEW.shop_id;
 UPDATE public.idempotency_records SET result_ref='{"kind":"conflict","message":"Store preferences erased. Reload before making a new change."}'
 WHERE shop_id=NEW.shop_id AND namespace LIKE 'merchant-preferences-%' AND status='completed';
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.erase_purchase_labels_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target public.shops%ROWTYPE; installed public.installation_generations%ROWTYPE;
 saved public.customer_privacy_receipts%ROWTYPE; collected timestamptz;
BEGIN
 SELECT * INTO target FROM public.shops WHERE shop_id=NEW.shop_id FOR UPDATE;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=NEW.shop_id AND generation=NEW.installation_generation;
 SELECT * INTO saved FROM public.customer_privacy_receipts WHERE inbox_id=NEW.source_inbox_id;
 SELECT collected_at INTO collected FROM public.inbox_messages WHERE id=NEW.source_inbox_id;
 IF installed.deactivated_at IS NULL OR saved.shop_id IS DISTINCT FROM NEW.shop_id OR
  (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM shop_erasure_operator.decisions d
     WHERE d.privacy_inbox_id=NEW.source_inbox_id AND d.shop_id=NEW.shop_id
       AND d.installation_generation=NEW.installation_generation
       AND d.installation_token=public.shop_privacy_installation_token(installed.shop_id,installed.external_installation_id)) AND
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.purchase_order_labels l USING public.purchase_orders o
 WHERE l.shop_id=NEW.shop_id AND o.shop_id=l.shop_id AND o.purchase_id=l.purchase_id
  AND o.installation_generation=NEW.installation_generation;
 RETURN NEW;
END $$;

-- Generation-1 branches unchanged from 20261123000100. A successor fence
-- qualifies only with a matching successor decision for the same request.
CREATE OR REPLACE VIEW public.shop_privacy_finalization_targets AS
 SELECT f.shop_id,f.installation_generation,f.source_inbox_id
 FROM public.shop_privacy_fences f
 JOIN public.installation_generations i ON i.shop_id=f.shop_id AND i.generation=f.installation_generation
 JOIN public.customer_privacy_receipts r ON r.inbox_id=f.source_inbox_id AND r.shop_id=f.shop_id
 JOIN public.inbox_messages e ON e.id=r.inbox_id AND e.payload_sha256=r.raw_body_sha256
 LEFT JOIN public.uninstall_privacy_scopes s ON s.privacy_inbox_id=r.inbox_id AND s.shop_id=r.shop_id
 WHERE i.deactivated_at IS NOT NULL AND e.source='shopify' AND e.retention_class='shopify-webhook'
   AND e.erasure_state='erased' AND e.payload=''::bytea AND e.state='processed'
   AND r.operation IN ('SHOP_ERASURE_STAGED','SHOP_ERASURE_BLOCKED')
   AND ((f.installation_generation=1 AND (
         (r.operation='SHOP_ERASURE_STAGED' AND i.deactivated_at<=e.collected_at
          AND (s.privacy_inbox_id IS NULL OR f.installation_generation<=s.generation_ceiling))
      OR (f.installation_generation<=s.generation_ceiling AND EXISTS (
          SELECT 1 FROM public.uninstall_privacy_recoveries u
          WHERE u.privacy_inbox_id=f.source_inbox_id AND u.shop_id=f.shop_id
            AND u.installation_generation=f.installation_generation
            AND u.external_installation_id=i.external_installation_id))))
     OR (f.installation_generation>1 AND f.installation_generation<=s.generation_ceiling AND EXISTS (
          SELECT 1 FROM public.shop_privacy_successor_decisions u
          WHERE u.privacy_inbox_id=f.source_inbox_id AND u.shop_id=f.shop_id
            AND u.installation_generation=f.installation_generation
            AND u.external_installation_id=i.external_installation_id))
     OR (r.operation='SHOP_ERASURE_BLOCKED' AND s.observation_kind='original_processing'
         AND f.installation_generation=s.generation_ceiling AND EXISTS (
       SELECT 1 FROM shop_erasure_operator.decisions d
       WHERE d.privacy_inbox_id=f.source_inbox_id AND d.shop_id=f.shop_id
         AND d.installation_generation=f.installation_generation AND d.scope_observed_at=s.observed_at
         AND d.installation_token=CASE WHEN i.external_installation_id LIKE 'erased:%' THEN i.external_installation_id
           ELSE public.shop_privacy_installation_token(i.shop_id,i.external_installation_id) END)));

-- migrate:down
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM shop_erasure_operator.decisions)
 THEN RAISE EXCEPTION 'committed operator shop erasure prevents rollback'; END IF;
END $$;
CREATE OR REPLACE FUNCTION public.erase_method_catalog_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target public.shops%ROWTYPE; installed public.installation_generations%ROWTYPE;
 saved public.customer_privacy_receipts%ROWTYPE; collected timestamptz;
BEGIN
 SELECT * INTO target FROM public.shops WHERE shop_id=NEW.shop_id FOR UPDATE;
 IF NEW.installation_generation<>target.current_generation THEN RETURN NEW; END IF;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=NEW.shop_id AND generation=target.current_generation;
 SELECT * INTO saved FROM public.customer_privacy_receipts WHERE inbox_id=NEW.source_inbox_id;
 SELECT collected_at INTO collected FROM public.inbox_messages WHERE id=NEW.source_inbox_id;
 IF installed.deactivated_at IS NULL OR saved.shop_id IS DISTINCT FROM NEW.shop_id OR
  (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.method_catalog WHERE shop_id=NEW.shop_id;
 -- This namespace owns mutable method-command metadata only. Preserve command
 -- dedup identity and all unrelated namespaces/economic/historical records.
 UPDATE public.idempotency_records SET result_ref='{"kind":"conflict","message":"Method library erased. Reload before making a new change."}'
 WHERE shop_id=NEW.shop_id AND namespace LIKE 'merchant-method-%' AND status='completed';
 RETURN NEW;
END $$;

-- The other two AFTER INSERT fence triggers apply the same backing check
-- (20261105000200, 20261105000500); a successor decision now also backs a fence.
CREATE OR REPLACE FUNCTION public.erase_merchant_preferences_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target public.shops%ROWTYPE; installed public.installation_generations%ROWTYPE;
 saved public.customer_privacy_receipts%ROWTYPE; collected timestamptz;
BEGIN
 SELECT * INTO target FROM public.shops WHERE shop_id=NEW.shop_id FOR UPDATE;
 IF NEW.installation_generation<>target.current_generation THEN RETURN NEW; END IF;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=NEW.shop_id AND generation=target.current_generation;
 SELECT * INTO saved FROM public.customer_privacy_receipts WHERE inbox_id=NEW.source_inbox_id;
 SELECT collected_at INTO collected FROM public.inbox_messages WHERE id=NEW.source_inbox_id;
 IF installed.deactivated_at IS NULL OR saved.shop_id IS DISTINCT FROM NEW.shop_id OR
  (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.merchant_preferences WHERE shop_id=NEW.shop_id;
 UPDATE public.idempotency_records SET result_ref='{"kind":"conflict","message":"Store preferences erased. Reload before making a new change."}'
 WHERE shop_id=NEW.shop_id AND namespace LIKE 'merchant-preferences-%' AND status='completed';
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.erase_purchase_labels_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target public.shops%ROWTYPE; installed public.installation_generations%ROWTYPE;
 saved public.customer_privacy_receipts%ROWTYPE; collected timestamptz;
BEGIN
 SELECT * INTO target FROM public.shops WHERE shop_id=NEW.shop_id FOR UPDATE;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=NEW.shop_id AND generation=NEW.installation_generation;
 SELECT * INTO saved FROM public.customer_privacy_receipts WHERE inbox_id=NEW.source_inbox_id;
 SELECT collected_at INTO collected FROM public.inbox_messages WHERE id=NEW.source_inbox_id;
 IF installed.deactivated_at IS NULL OR saved.shop_id IS DISTINCT FROM NEW.shop_id OR
  (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions r WHERE r.privacy_inbox_id=NEW.source_inbox_id AND r.shop_id=NEW.shop_id AND r.installation_generation=NEW.installation_generation) AND
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.purchase_order_labels l USING public.purchase_orders o
 WHERE l.shop_id=NEW.shop_id AND o.shop_id=l.shop_id AND o.purchase_id=l.purchase_id
  AND o.installation_generation=NEW.installation_generation;
 RETURN NEW;
END $$;

-- Generation-1 branches unchanged from 20261123000100. A successor fence
-- qualifies only with a matching successor decision for the same request.
CREATE OR REPLACE VIEW public.shop_privacy_finalization_targets AS
 SELECT f.shop_id,f.installation_generation,f.source_inbox_id
 FROM public.shop_privacy_fences f
 JOIN public.installation_generations i ON i.shop_id=f.shop_id AND i.generation=f.installation_generation
 JOIN public.customer_privacy_receipts r ON r.inbox_id=f.source_inbox_id AND r.shop_id=f.shop_id
 JOIN public.inbox_messages e ON e.id=r.inbox_id AND e.payload_sha256=r.raw_body_sha256
 LEFT JOIN public.uninstall_privacy_scopes s ON s.privacy_inbox_id=r.inbox_id AND s.shop_id=r.shop_id
 WHERE i.deactivated_at IS NOT NULL AND e.source='shopify' AND e.retention_class='shopify-webhook'
   AND e.erasure_state='erased' AND e.payload=''::bytea AND e.state='processed'
   AND r.operation IN ('SHOP_ERASURE_STAGED','SHOP_ERASURE_BLOCKED')
   AND ((f.installation_generation=1 AND (
         (r.operation='SHOP_ERASURE_STAGED' AND i.deactivated_at<=e.collected_at
          AND (s.privacy_inbox_id IS NULL OR f.installation_generation<=s.generation_ceiling))
      OR (f.installation_generation<=s.generation_ceiling AND EXISTS (
          SELECT 1 FROM public.uninstall_privacy_recoveries u
          WHERE u.privacy_inbox_id=f.source_inbox_id AND u.shop_id=f.shop_id
            AND u.installation_generation=f.installation_generation
            AND u.external_installation_id=i.external_installation_id))))
     OR (f.installation_generation>1 AND f.installation_generation<=s.generation_ceiling AND EXISTS (
          SELECT 1 FROM public.shop_privacy_successor_decisions u
          WHERE u.privacy_inbox_id=f.source_inbox_id AND u.shop_id=f.shop_id
            AND u.installation_generation=f.installation_generation
            AND u.external_installation_id=i.external_installation_id)));
DROP SCHEMA shop_erasure_operator CASCADE;
