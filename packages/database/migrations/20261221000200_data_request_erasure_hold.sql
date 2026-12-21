-- migrate:up
-- A staged customer data request no longer holds shop erasure. Its receipt is
-- immutable and nothing closes it, so one customers/data_request held the
-- erasure of its shop for ever, past Shopify's 30 days.
--
-- No shorter hold keeps an export possible. read_customer_privacy_requests is
-- the only way to a request, and answers only for the current, active
-- installation that received it; export_customer_privacy_order returns only that
-- installation's orders. Erasure of a generation needs that generation inactive,
-- and nothing reactivates one: a reinstall is a new generation. So the export
-- has already ended when erasure may start, and an active installation's own
-- requests and orders are outside the erasure of an earlier one.
--
-- One accepted cost: after a reinstall, a request can name an order of the
-- earlier installation. The merchant could still open that order in Insignia
-- until it was erased; the hold kept it, without artwork, and could keep it past
-- the deadline. The deadline comes first.
--
-- A delivery that is not processed yet still holds: until its body is read,
-- it is not known which shop and orders it names.
CREATE OR REPLACE FUNCTION public.shop_privacy_has_open_data_request(p_shop text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS (SELECT 1 FROM public.shopify_webhook_deliveries d
             JOIN public.inbox_messages e ON e.id=d.inbox_id JOIN public.shops s ON s.shop_id=p_shop
             WHERE d.topic='customers/data_request' AND e.state<>'processed'
               AND (e.shop_id=s.shop_id OR d.shop_domain=s.shop_domain))
 OR EXISTS (SELECT 1 FROM public.shopify_expired_transport r
             JOIN public.inbox_messages e ON e.id=r.inbox_id JOIN public.shops s ON s.shop_id=p_shop
             LEFT JOIN public.shop_privacy_identity p ON p.shop_id=s.shop_id
             WHERE e.state<>'processed' AND (e.shop_id=s.shop_id OR r.domain_digest=coalesce(
               p.domain_digest,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)))))
$$;

-- Same as 20261208000100, and the finalizer may also delete a data request's links.
CREATE OR REPLACE FUNCTION public.reject_quote_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND TG_TABLE_SCHEMA='public' AND TG_TABLE_NAME IN ('uninstall_privacy_recoveries','shop_privacy_successor_decisions')
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF public.shop_privacy_delete_scope(OLD.shop_id,OLD.installation_generation::text)
     AND (to_jsonb(NEW)-'external_installation_id')=(to_jsonb(OLD)-'external_installation_id')
     AND NEW.external_installation_id=public.shop_privacy_installation_token(OLD.shop_id,OLD.external_installation_id)
   THEN RETURN NEW; END IF;
 END IF;
 IF TG_OP='DELETE' AND TG_TABLE_SCHEMA='public'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF TG_TABLE_NAME IN ('accepted_quotes','quote_authorization_sets','quote_authorization_renewals',
     'purchase_design_payloads','purchase_offer_payloads','purchase_orders','purchase_bindings',
     'purchase_lines','purchase_observations','purchase_paid_facts','purchase_refund_facts','purchase_artwork_events')
   THEN
     IF public.shop_privacy_delete_scope(OLD.shop_id,OLD.installation_generation::text) THEN RETURN OLD; END IF;
   ELSIF TG_TABLE_NAME IN ('uninstall_delivery_authority','uninstall_destination_events') THEN
     IF EXISTS (SELECT 1 FROM public.uninstall_destinations d WHERE d.capability_digest=OLD.capability_digest
       AND public.shop_privacy_delete_scope(d.shop_id,d.installation_generation::text)) THEN RETURN OLD; END IF;
   ELSIF TG_TABLE_NAME='customer_privacy_order_links' THEN
     IF EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=OLD.inbox_id
       AND r.operation IN ('SHOP_ERASURE_STAGED','DATA_REQUEST_PENDING_EXPORT') AND public.shop_privacy_delete_scope(r.shop_id)) THEN RETURN OLD; END IF;
   ELSIF TG_TABLE_NAME='customer_order_erasure_fences' THEN
     IF EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=OLD.source_inbox_id
       AND r.shop_id=OLD.shop_id AND r.operation='SHOP_ERASURE_STAGED'
       AND public.shop_privacy_delete_scope(r.shop_id)) THEN RETURN OLD; END IF;
   END IF;
 END IF;
 RAISE EXCEPTION 'accepted quote and authorization rows are immutable' USING ERRCODE='integrity_constraint_violation';
END $$;

-- Same as 20261123000100 except for data requests: it deletes the order IDs of
-- those that can no longer be exported, and none keeps the erasure open. The
-- receipt stays as proof: Shopify's request ID and counts, no customer or order.
CREATE OR REPLACE FUNCTION public.finalize_shop_privacy_generation(p_shop text,p_generation bigint,p_limit integer) RETURNS text
-- Legacy publication and signing triggers resolve relations in public.
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
SET insignia.shop_privacy_shop='' SET insignia.shop_privacy_generation='' SET insignia.shop_privacy_current='no' AS $$
DECLARE current_generation bigint; exact_current boolean;
        at_time timestamptz:=clock_timestamp(); target record; n integer;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
   RAISE EXCEPTION 'invalid shop privacy row budget' USING ERRCODE='check_violation';
 END IF;
 -- Same lock order as reinstall, original staging and recovery. Shop-wide work
 -- gets a fresh equality check on every batch and never follows a reinstall.
 SELECT s.current_generation INTO current_generation
 FROM public.shops s WHERE s.shop_id=p_shop FOR UPDATE NOWAIT;
 PERFORM 1 FROM public.installation_generations i
 WHERE i.shop_id=p_shop AND i.generation=p_generation AND i.deactivated_at IS NOT NULL FOR UPDATE;
 IF NOT FOUND THEN RETURN 'no_authority'; END IF;
 PERFORM 1 FROM public.shop_privacy_finalization_targets t
 WHERE t.shop_id=p_shop AND t.installation_generation=p_generation;
 IF NOT FOUND THEN RETURN 'no_authority'; END IF;
 IF EXISTS (SELECT 1 FROM public.shop_privacy_finalization f
   WHERE f.shop_id=p_shop AND f.installation_generation=p_generation AND f.drained_at IS NOT NULL)
 THEN RETURN 'drained'; END IF;

 exact_current:=current_generation=p_generation;
 PERFORM set_config('insignia.shop_privacy_shop',p_shop,true);
 PERFORM set_config('insignia.shop_privacy_generation',p_generation::text,true);
 PERFORM set_config('insignia.shop_privacy_current',CASE WHEN exact_current THEN 'yes' ELSE 'no' END,true);
 INSERT INTO public.shop_privacy_finalization VALUES(p_shop,p_generation,at_time,NULL)
 ON CONFLICT (shop_id,installation_generation) DO UPDATE SET attempted_at=EXCLUDED.attempted_at;
 IF public.shop_privacy_has_open_data_request(p_shop) THEN RETURN 'dependency_pending'; END IF;

 -- Migration 71 handles future deactivations. Scrub legacy envelopes before
 -- any FK, storage or accounting dependency can defer completion.
 WITH batch AS (
  SELECT key_id FROM public.signing_keys WHERE shop_id=p_shop AND installation_generation=p_generation
   AND state<>'destroyed' ORDER BY key_id LIMIT p_limit
 )
 UPDATE public.signing_keys k SET state='destroyed',private_envelope=NULL,wrapping_key_id=NULL,destroyed_at=at_time
 FROM batch b WHERE k.shop_id=p_shop AND k.installation_generation=p_generation AND k.key_id=b.key_id;
 IF FOUND THEN RETURN 'progress'; END IF;

 -- Preserve empty receipt provenance and schedule the ordinary queue cleanup.
 -- A null-generation transport is eligible only on an exact inactive current
 -- shop and only if collected by the authorized fence's observation.
 WITH batch AS (
   SELECT e.id FROM public.shop_privacy_transport_scope t JOIN public.inbox_messages e ON e.id=t.inbox_id
   WHERE t.shop_id=p_shop AND t.installation_generation=p_generation
     AND NOT EXISTS(SELECT 1 FROM public.shopify_webhook_deliveries d
                    WHERE d.inbox_id=e.id AND d.topic='customers/data_request')
     AND (e.erasure_state<>'erased' OR e.payload<>''::bytea OR e.state<>'processed'
       OR EXISTS(SELECT 1 FROM public.webhook_obligation_facts w
                   WHERE w.inbox_id=e.id AND w.facts_erased_at IS NULL))
   ORDER BY e.id LIMIT p_limit FOR UPDATE OF e NOWAIT
 ), erased AS (
   UPDATE public.inbox_messages e SET payload=''::bytea,erasure_state='erased',state='processed',
     last_error_class=NULL,lease_owner=NULL,lease_until=NULL,next_attempt_at=NULL
   FROM batch WHERE e.id=batch.id RETURNING e.id
 ), facts AS (
   UPDATE public.webhook_obligation_facts w SET captured_fields='{}',facts_erased_at=coalesce(facts_erased_at,at_time)
   FROM erased WHERE w.inbox_id=erased.id
 ), handoff AS (
   UPDATE public.shopify_webhook_deliveries d SET queue_cleanup_pending=true
   FROM erased WHERE d.inbox_id=erased.id
 ) SELECT count(*) INTO n FROM erased;
 IF n>0 THEN RETURN 'progress'; END IF;

 -- Compact each proved inbox after the queue confirms removal. Hold completion
 -- below while any scoped routing remains, but keep draining independent data.
 WITH batch AS (
   SELECT e.id FROM public.shop_privacy_transport_scope t JOIN public.inbox_messages e ON e.id=t.inbox_id
   JOIN public.shopify_webhook_deliveries d ON d.inbox_id=e.id
   WHERE t.shop_id=p_shop AND t.installation_generation=p_generation
     AND e.erasure_state='erased' AND NOT d.queue_cleanup_pending
   ORDER BY e.id LIMIT p_limit FOR UPDATE OF e NOWAIT
 )
 SELECT count(*) FILTER (WHERE public.compact_erased_shopify_delivery(id)) INTO n FROM batch;
 IF n>0 THEN RETURN 'progress'; END IF;

 IF exact_current THEN
   WITH batch AS (
     SELECT c.ctid FROM public.product_configs c JOIN public.publication_operations o
       ON o.shop_id=c.shop_id AND o.config_id=c.config_id AND o.operation_id=c.effective_operation_id
     WHERE c.shop_id=p_shop AND (o.installation_generation=p_generation OR EXISTS (
       SELECT 1 FROM public.shop_privacy_finalization_targets t
       WHERE t.shop_id=o.shop_id AND t.installation_generation=o.installation_generation))
     ORDER BY c.config_id LIMIT p_limit
   )
   UPDATE public.product_configs c SET effective_revision_id=NULL,effective_operation_id=NULL
   FROM batch WHERE c.ctid=batch.ctid;
   IF FOUND THEN RETURN 'progress'; END IF;
 END IF;

 -- Fixed leaf-to-root order. Each iteration either removes at most p_limit
 -- rows from one table or advances to the next independent table. Statements
 -- that cap session deletion also bound the large existing session cascades.
 FOR target IN SELECT * FROM (VALUES
   ('shop_credentials', 'exact', 'true'),
   ('shop_credential_acquisitions', 'exact', 'true'),
   ('authorization_epoch_commands', 'exact', 'true'),
   ('owner_lifecycle_decisions', 'exact', 'true'),
   ('buyer_sessions', 'exact', 'true'),
   ('buyer_admission', 'exact', 'true'),
   ('buyer_visitor_admission', 'exact', 'true'),
   ('buyer_quote_ownership', 'exact', 'true'),
   ('outbox_events', 'exact', 'true'),
   ('uninstall_delivery_authority', 'destination', 'NOT EXISTS(SELECT 1 FROM public.shopify_webhook_deliveries d WHERE d.inbox_id=a.inbox_id)'),
   ('uninstall_destination_events', 'destination', 'true'),
   ('uninstall_destinations', 'exact', 'NOT EXISTS(SELECT 1 FROM public.uninstall_delivery_authority u WHERE u.capability_digest=a.capability_digest)'),
   ('purchase_reconciliation_cursors', 'exact', 'true'),
   ('customer_artwork_notifications', 'exact', 'true'),
   ('customer_artwork_submissions', 'linked', 'EXISTS(SELECT 1 FROM public.customer_artwork_grants g WHERE g.capability_hash=a.capability_hash AND g.shop_id=$1 AND g.installation_generation=$2)'),
   ('customer_artwork_grants', 'exact', 'true'),
   ('purchase_order_labels', 'shared_match', 'EXISTS(SELECT 1 FROM public.purchase_orders o WHERE o.purchase_id=a.purchase_id AND o.shop_id=$1 AND o.installation_generation=$2)'),
   ('purchase_artwork_events', 'exact', 'true'),
   ('purchase_design_payloads', 'exact', 'true'),
   ('purchase_offer_payloads', 'exact', 'true'),
   ('purchase_lines', 'exact', 'true'),
   ('purchase_bindings', 'exact', 'true'),
   ('purchase_observations', 'exact', 'true'),
   ('purchase_refund_facts', 'exact', 'true'),
   ('purchase_paid_facts', 'exact', 'true'),
   -- The generation fence now blocks purchase reingestion. Drop order IDs
   -- staged as part of shop erasure, while leaving independent customer grants
   -- and fences intact. Match the receipt and the purchase's original generation.
   ('customer_privacy_order_links', 'linked', 'EXISTS(SELECT 1 FROM public.customer_privacy_receipts r JOIN public.purchase_orders o ON o.shop_id=r.shop_id AND o.order_id=a.order_id WHERE r.inbox_id=a.inbox_id AND r.operation=''SHOP_ERASURE_STAGED'' AND o.shop_id=$1 AND o.installation_generation=$2)'),
   -- The order IDs of a data request go once the merchant can no longer export it.
   ('customer_privacy_order_links', 'linked', 'a.inbox_id IN (SELECT r.inbox_id FROM public.customer_privacy_receipts r WHERE r.shop_id=$1 AND r.operation=''DATA_REQUEST_PENDING_EXPORT'' AND NOT EXISTS(SELECT 1 FROM public.shops s CROSS JOIN LATERAL public.read_customer_privacy_requests(s.shop_id,s.current_generation,r.inbox_id) WHERE s.shop_id=$1))'),
   ('customer_order_erasure_fences', 'shared_match', 'EXISTS(SELECT 1 FROM public.customer_privacy_receipts r JOIN public.purchase_orders o ON o.shop_id=r.shop_id AND o.order_id=a.order_id WHERE r.inbox_id=a.source_inbox_id AND r.operation=''SHOP_ERASURE_STAGED'' AND o.shop_id=$1 AND o.installation_generation=$2)'),
   ('m9_usage_delivery_intents', 'exact', 'true'),
   ('m9_order_usage', 'exact', 'true'),
   ('purchase_orders', 'exact', 'true'),
   ('quote_authorization_renewals', 'exact', 'true'),
   ('quote_authorization_sets', 'exact', 'true'),
   ('accepted_quotes', 'exact', 'true'),
   ('trusted_release_records', 'exact', 'true'),
   ('m5_current_publication_pointer', 'exact', 'true'),
   ('m5_activation_state', 'operation', 'true'),
   ('m5_activation_evidence', 'exact', 'true'),
   ('m5_availability_resolutions', 'operation', 'true'),
   ('m5_publication_abandonment_audit', 'operation', 'true'),
   ('m4_publication_progress', 'operation', 'true'),
   ('publication_operations', 'exact', 'NOT EXISTS(SELECT 1 FROM public.product_configs c WHERE c.shop_id=a.shop_id AND c.config_id=a.config_id AND c.effective_operation_id=a.operation_id)'),
   ('signing_keys', 'exact', 'true'),
   ('config_revision_preview_assets', 'exact', 'true'),
   -- Match artwork tombstonePending: ARTWORK_POLICY.leaseMs plus 30 seconds.
   -- The timestamp records when a successful, all-key sweep was issued.
   ('artwork_assets', 'exact', 'state=''DELETED'' AND quarantine_cleaned_at>=greatest(updated_at,upload_until)+interval ''390 seconds'''),
   ('merchant_preview_assets', 'exact', 'state=''DELETED'''),
   ('merchant_preferences', 'current', 'true'),
   ('method_catalog', 'current', 'true'),
   ('idempotency_records', 'current', 'true'),
   ('outbox_events', 'current', 'installation_generation IS NULL'),
   ('config_revision_geometry', 'current', 'NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.revision_id=a.revision_id)'),
   ('config_revision_presentation', 'current', 'NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.revision_id=a.revision_id)'),
   ('config_revisions', 'current', 'NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.revision_id=a.revision_id) AND NOT EXISTS(SELECT 1 FROM public.product_configs c WHERE c.shop_id=a.shop_id AND c.config_id=a.config_id AND c.effective_revision_id=a.revision_id) AND NOT EXISTS(SELECT 1 FROM public.config_revision_preview_assets p WHERE p.shop_id=a.shop_id AND p.config_id=a.config_id AND p.revision_id=a.revision_id) AND NOT EXISTS(SELECT 1 FROM public.m5_current_publication_pointer p WHERE p.shop_id=a.shop_id AND p.config_id=a.config_id AND p.revision_id=a.revision_id)'),
   ('product_configs', 'current', 'NOT EXISTS(SELECT 1 FROM public.config_revisions r WHERE r.shop_id=a.shop_id AND r.config_id=a.config_id) AND NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id)')
 ) AS targets(relation,scope,eligible)
 LOOP
   IF target.scope='current' AND NOT exact_current THEN CONTINUE; END IF;
   EXECUTE format('WITH batch AS (SELECT a.ctid FROM public.%1$I a WHERE (%2$s) AND (%3$s)
                      ORDER BY a.ctid LIMIT $3 FOR UPDATE OF a)
                   DELETE FROM public.%1$I a USING batch WHERE a.ctid=batch.ctid',
     target.relation,
     CASE target.scope
       WHEN 'exact' THEN 'a.shop_id=$1 AND a.installation_generation=$2'
       WHEN 'linked' THEN 'true'
       WHEN 'operation' THEN 'a.shop_id=$1 AND EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.operation_id=a.operation_id AND o.installation_generation=$2)'
       WHEN 'destination' THEN 'EXISTS(SELECT 1 FROM public.uninstall_destinations d WHERE d.capability_digest=a.capability_digest AND d.shop_id=$1 AND d.installation_generation=$2)'
       ELSE 'a.shop_id=$1'
     END, target.eligible)
   USING p_shop,p_generation,CASE WHEN target.relation='buyer_sessions' THEN least(p_limit,10) ELSE p_limit END;
   GET DIAGNOSTICS n=ROW_COUNT;
   IF n>0 THEN RETURN 'progress'; END IF;
 END LOOP;

 IF EXISTS(SELECT 1 FROM public.artwork_assets WHERE shop_id=p_shop AND installation_generation=p_generation)
   OR EXISTS(SELECT 1 FROM public.merchant_preview_assets WHERE shop_id=p_shop AND installation_generation=p_generation)
 THEN RETURN 'storage_pending'; END IF;
 IF EXISTS(SELECT 1 FROM public.purchase_orders WHERE shop_id=p_shop AND installation_generation=p_generation)
   OR EXISTS(SELECT 1 FROM public.publication_operations WHERE shop_id=p_shop AND installation_generation=p_generation)
   OR (exact_current AND EXISTS(SELECT 1 FROM public.product_configs WHERE shop_id=p_shop))
 THEN RETURN 'dependency_pending'; END IF;
 -- A successor may already be using shop-wide data which has no generation
 -- owner. Preserve it and keep the deletion open until scope is established.
 IF NOT exact_current AND (
    EXISTS(SELECT 1 FROM public.product_configs WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.merchant_preferences WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.method_catalog WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.idempotency_records WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.outbox_events WHERE shop_id=p_shop AND installation_generation IS NULL)
 ) THEN RETURN 'dependency_pending'; END IF;
 IF EXISTS(SELECT 1 FROM public.shop_privacy_transport_scope t
   JOIN public.shopify_webhook_deliveries d ON d.inbox_id=t.inbox_id
   WHERE t.shop_id=p_shop AND t.installation_generation=p_generation)
 THEN RETURN 'dependency_pending'; END IF;
 -- Headers can identify unresolved routing for accounting, but cannot assign
 -- an unresolved body to a generation. Keep residual routing visible.
 IF EXISTS(SELECT 1 FROM public.shopify_webhook_deliveries d
   JOIN public.inbox_messages e ON e.id=d.inbox_id
   JOIN public.shops s ON s.shop_id=p_shop
   JOIN public.shop_privacy_fences f ON f.shop_id=p_shop AND f.installation_generation=p_generation
   WHERE e.installation_generation IS NULL AND (e.shop_id=p_shop OR d.shop_domain=s.shop_domain)
     AND (exact_current OR e.collected_at<=f.created_at))
 THEN RETURN 'dependency_pending'; END IF;
 -- Expired routes retain only the correlation needed to keep unresolved work visible.
 IF EXISTS(SELECT 1 FROM public.shopify_expired_transport r
   JOIN public.inbox_messages e ON e.id=r.inbox_id
   JOIN public.shops s ON s.shop_id=p_shop
   JOIN public.shop_privacy_fences f ON f.shop_id=p_shop AND f.installation_generation=p_generation
   LEFT JOIN public.shop_privacy_identity p ON p.shop_id=s.shop_id
   WHERE e.state<>'processed' AND (e.shop_id=p_shop OR r.domain_digest=coalesce(
     p.domain_digest,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))))
     AND (exact_current OR e.collected_at<=f.created_at))
 THEN RETURN 'dependency_pending'; END IF;

 -- An order link or fence without an installation owner cannot be assigned by
 -- its shop ID after a reinstall. Keep the erasure open. The links of a data
 -- request that are still here belong to the active installation, not this one.
 IF EXISTS (SELECT 1 FROM public.customer_privacy_order_links l
     JOIN public.customer_privacy_receipts r USING(inbox_id) WHERE r.shop_id=p_shop AND r.operation<>'DATA_REQUEST_PENDING_EXPORT')
   OR EXISTS (SELECT 1 FROM public.customer_order_erasure_fences WHERE shop_id=p_shop)
 THEN RETURN 'dependency_pending'; END IF;

 -- The generation keys are used by existing runtime fences. Replace only the
 -- provider ID, including the matching historical decision backing this fence.
 UPDATE public.uninstall_privacy_recoveries r
 SET external_installation_id=public.shop_privacy_installation_token(r.shop_id,r.external_installation_id)
 WHERE r.shop_id=p_shop AND r.installation_generation=p_generation AND r.external_installation_id NOT LIKE 'erased:%';
 UPDATE public.installation_generations i
 SET external_installation_id=public.shop_privacy_installation_token(i.shop_id,i.external_installation_id)
 WHERE i.shop_id=p_shop AND i.generation=p_generation AND i.external_installation_id NOT LIKE 'erased:%';
 IF exact_current THEN
   IF EXISTS(
     SELECT 1 FROM public.installation_generations i LEFT JOIN public.shop_privacy_finalization f
       ON f.shop_id=i.shop_id AND f.installation_generation=i.generation
     WHERE i.shop_id=p_shop AND i.generation<p_generation AND f.drained_at IS NULL
   ) THEN RETURN 'dependency_pending'; END IF;
   INSERT INTO public.shop_privacy_identity(shop_id,domain_digest,provider_digest)
    SELECT s.shop_id,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)),
      CASE WHEN s.shopify_shop_id IS NOT NULL THEN public.shop_privacy_digest(jsonb_build_array('shop-provider',s.shopify_shop_id)) END
    FROM public.shops s WHERE s.shop_id=p_shop AND s.shop_domain<>s.shop_id||'.erased.invalid'
   ON CONFLICT(shop_id) DO UPDATE SET domain_digest=EXCLUDED.domain_digest,provider_digest=EXCLUDED.provider_digest;
   UPDATE public.shops SET shop_domain=shop_id||'.erased.invalid',shopify_shop_id=NULL WHERE shop_id=p_shop;
 END IF;
 UPDATE public.shop_privacy_finalization SET drained_at=clock_timestamp()
 WHERE shop_id=p_shop AND installation_generation=p_generation;
 RETURN 'drained';
END $$;

-- migrate:down
-- What was erased stays erased. A shop with a staged data request is held again.
CREATE OR REPLACE FUNCTION public.shop_privacy_has_open_data_request(p_shop text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS (SELECT 1 FROM public.customer_privacy_receipts r
               WHERE r.shop_id=p_shop AND r.operation='DATA_REQUEST_PENDING_EXPORT')
 OR EXISTS (SELECT 1 FROM public.shopify_webhook_deliveries d
             JOIN public.inbox_messages e ON e.id=d.inbox_id JOIN public.shops s ON s.shop_id=p_shop
             WHERE d.topic='customers/data_request' AND e.state<>'processed'
               AND (e.shop_id=s.shop_id OR d.shop_domain=s.shop_domain))
 OR EXISTS (SELECT 1 FROM public.shopify_expired_transport r
             JOIN public.inbox_messages e ON e.id=r.inbox_id JOIN public.shops s ON s.shop_id=p_shop
             LEFT JOIN public.shop_privacy_identity p ON p.shop_id=s.shop_id
             WHERE e.state<>'processed' AND (e.shop_id=s.shop_id OR r.domain_digest=coalesce(
               p.domain_digest,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)))))
$$;
CREATE OR REPLACE FUNCTION public.reject_quote_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND TG_TABLE_SCHEMA='public' AND TG_TABLE_NAME IN ('uninstall_privacy_recoveries','shop_privacy_successor_decisions')
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF public.shop_privacy_delete_scope(OLD.shop_id,OLD.installation_generation::text)
     AND (to_jsonb(NEW)-'external_installation_id')=(to_jsonb(OLD)-'external_installation_id')
     AND NEW.external_installation_id=public.shop_privacy_installation_token(OLD.shop_id,OLD.external_installation_id)
   THEN RETURN NEW; END IF;
 END IF;
 IF TG_OP='DELETE' AND TG_TABLE_SCHEMA='public'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF TG_TABLE_NAME IN ('accepted_quotes','quote_authorization_sets','quote_authorization_renewals',
     'purchase_design_payloads','purchase_offer_payloads','purchase_orders','purchase_bindings',
     'purchase_lines','purchase_observations','purchase_paid_facts','purchase_refund_facts','purchase_artwork_events')
   THEN
     IF public.shop_privacy_delete_scope(OLD.shop_id,OLD.installation_generation::text) THEN RETURN OLD; END IF;
   ELSIF TG_TABLE_NAME IN ('uninstall_delivery_authority','uninstall_destination_events') THEN
     IF EXISTS (SELECT 1 FROM public.uninstall_destinations d WHERE d.capability_digest=OLD.capability_digest
       AND public.shop_privacy_delete_scope(d.shop_id,d.installation_generation::text)) THEN RETURN OLD; END IF;
   ELSIF TG_TABLE_NAME='customer_privacy_order_links' THEN
     IF EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=OLD.inbox_id
       AND r.operation='SHOP_ERASURE_STAGED' AND public.shop_privacy_delete_scope(r.shop_id)) THEN RETURN OLD; END IF;
   ELSIF TG_TABLE_NAME='customer_order_erasure_fences' THEN
     IF EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=OLD.source_inbox_id
       AND r.shop_id=OLD.shop_id AND r.operation='SHOP_ERASURE_STAGED'
       AND public.shop_privacy_delete_scope(r.shop_id)) THEN RETURN OLD; END IF;
   END IF;
 END IF;
 RAISE EXCEPTION 'accepted quote and authorization rows are immutable' USING ERRCODE='integrity_constraint_violation';
END $$;
CREATE OR REPLACE FUNCTION public.finalize_shop_privacy_generation(p_shop text,p_generation bigint,p_limit integer) RETURNS text
-- Legacy publication and signing triggers resolve relations in public.
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
SET insignia.shop_privacy_shop='' SET insignia.shop_privacy_generation='' SET insignia.shop_privacy_current='no' AS $$
DECLARE current_generation bigint; exact_current boolean;
        at_time timestamptz:=clock_timestamp(); target record; n integer;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
   RAISE EXCEPTION 'invalid shop privacy row budget' USING ERRCODE='check_violation';
 END IF;
 -- Same lock order as reinstall, original staging and recovery. Shop-wide work
 -- gets a fresh equality check on every batch and never follows a reinstall.
 SELECT s.current_generation INTO current_generation
 FROM public.shops s WHERE s.shop_id=p_shop FOR UPDATE NOWAIT;
 PERFORM 1 FROM public.installation_generations i
 WHERE i.shop_id=p_shop AND i.generation=p_generation AND i.deactivated_at IS NOT NULL FOR UPDATE;
 IF NOT FOUND THEN RETURN 'no_authority'; END IF;
 PERFORM 1 FROM public.shop_privacy_finalization_targets t
 WHERE t.shop_id=p_shop AND t.installation_generation=p_generation;
 IF NOT FOUND THEN RETURN 'no_authority'; END IF;
 IF EXISTS (SELECT 1 FROM public.shop_privacy_finalization f
   WHERE f.shop_id=p_shop AND f.installation_generation=p_generation AND f.drained_at IS NOT NULL)
 THEN RETURN 'drained'; END IF;

 exact_current:=current_generation=p_generation;
 PERFORM set_config('insignia.shop_privacy_shop',p_shop,true);
 PERFORM set_config('insignia.shop_privacy_generation',p_generation::text,true);
 PERFORM set_config('insignia.shop_privacy_current',CASE WHEN exact_current THEN 'yes' ELSE 'no' END,true);
 INSERT INTO public.shop_privacy_finalization VALUES(p_shop,p_generation,at_time,NULL)
 ON CONFLICT (shop_id,installation_generation) DO UPDATE SET attempted_at=EXCLUDED.attempted_at;
 IF public.shop_privacy_has_open_data_request(p_shop) THEN RETURN 'dependency_pending'; END IF;

 -- Migration 71 handles future deactivations. Scrub legacy envelopes before
 -- any FK, storage or accounting dependency can defer completion.
 WITH batch AS (
  SELECT key_id FROM public.signing_keys WHERE shop_id=p_shop AND installation_generation=p_generation
   AND state<>'destroyed' ORDER BY key_id LIMIT p_limit
 )
 UPDATE public.signing_keys k SET state='destroyed',private_envelope=NULL,wrapping_key_id=NULL,destroyed_at=at_time
 FROM batch b WHERE k.shop_id=p_shop AND k.installation_generation=p_generation AND k.key_id=b.key_id;
 IF FOUND THEN RETURN 'progress'; END IF;

 -- Preserve empty receipt provenance and schedule the ordinary queue cleanup.
 -- A null-generation transport is eligible only on an exact inactive current
 -- shop and only if collected by the authorized fence's observation.
 WITH batch AS (
   SELECT e.id FROM public.shop_privacy_transport_scope t JOIN public.inbox_messages e ON e.id=t.inbox_id
   WHERE t.shop_id=p_shop AND t.installation_generation=p_generation
     AND NOT EXISTS(SELECT 1 FROM public.shopify_webhook_deliveries d
                    WHERE d.inbox_id=e.id AND d.topic='customers/data_request')
     AND (e.erasure_state<>'erased' OR e.payload<>''::bytea OR e.state<>'processed'
       OR EXISTS(SELECT 1 FROM public.webhook_obligation_facts w
                   WHERE w.inbox_id=e.id AND w.facts_erased_at IS NULL))
   ORDER BY e.id LIMIT p_limit FOR UPDATE OF e NOWAIT
 ), erased AS (
   UPDATE public.inbox_messages e SET payload=''::bytea,erasure_state='erased',state='processed',
     last_error_class=NULL,lease_owner=NULL,lease_until=NULL,next_attempt_at=NULL
   FROM batch WHERE e.id=batch.id RETURNING e.id
 ), facts AS (
   UPDATE public.webhook_obligation_facts w SET captured_fields='{}',facts_erased_at=coalesce(facts_erased_at,at_time)
   FROM erased WHERE w.inbox_id=erased.id
 ), handoff AS (
   UPDATE public.shopify_webhook_deliveries d SET queue_cleanup_pending=true
   FROM erased WHERE d.inbox_id=erased.id
 ) SELECT count(*) INTO n FROM erased;
 IF n>0 THEN RETURN 'progress'; END IF;

 -- Compact each proved inbox after the queue confirms removal. Hold completion
 -- below while any scoped routing remains, but keep draining independent data.
 WITH batch AS (
   SELECT e.id FROM public.shop_privacy_transport_scope t JOIN public.inbox_messages e ON e.id=t.inbox_id
   JOIN public.shopify_webhook_deliveries d ON d.inbox_id=e.id
   WHERE t.shop_id=p_shop AND t.installation_generation=p_generation
     AND e.erasure_state='erased' AND NOT d.queue_cleanup_pending
   ORDER BY e.id LIMIT p_limit FOR UPDATE OF e NOWAIT
 )
 SELECT count(*) FILTER (WHERE public.compact_erased_shopify_delivery(id)) INTO n FROM batch;
 IF n>0 THEN RETURN 'progress'; END IF;

 IF exact_current THEN
   WITH batch AS (
     SELECT c.ctid FROM public.product_configs c JOIN public.publication_operations o
       ON o.shop_id=c.shop_id AND o.config_id=c.config_id AND o.operation_id=c.effective_operation_id
     WHERE c.shop_id=p_shop AND (o.installation_generation=p_generation OR EXISTS (
       SELECT 1 FROM public.shop_privacy_finalization_targets t
       WHERE t.shop_id=o.shop_id AND t.installation_generation=o.installation_generation))
     ORDER BY c.config_id LIMIT p_limit
   )
   UPDATE public.product_configs c SET effective_revision_id=NULL,effective_operation_id=NULL
   FROM batch WHERE c.ctid=batch.ctid;
   IF FOUND THEN RETURN 'progress'; END IF;
 END IF;

 -- Fixed leaf-to-root order. Each iteration either removes at most p_limit
 -- rows from one table or advances to the next independent table. Statements
 -- that cap session deletion also bound the large existing session cascades.
 FOR target IN SELECT * FROM (VALUES
   ('shop_credentials', 'exact', 'true'),
   ('shop_credential_acquisitions', 'exact', 'true'),
   ('authorization_epoch_commands', 'exact', 'true'),
   ('owner_lifecycle_decisions', 'exact', 'true'),
   ('buyer_sessions', 'exact', 'true'),
   ('buyer_admission', 'exact', 'true'),
   ('buyer_visitor_admission', 'exact', 'true'),
   ('buyer_quote_ownership', 'exact', 'true'),
   ('outbox_events', 'exact', 'true'),
   ('uninstall_delivery_authority', 'destination', 'NOT EXISTS(SELECT 1 FROM public.shopify_webhook_deliveries d WHERE d.inbox_id=a.inbox_id)'),
   ('uninstall_destination_events', 'destination', 'true'),
   ('uninstall_destinations', 'exact', 'NOT EXISTS(SELECT 1 FROM public.uninstall_delivery_authority u WHERE u.capability_digest=a.capability_digest)'),
   ('purchase_reconciliation_cursors', 'exact', 'true'),
   ('customer_artwork_notifications', 'exact', 'true'),
   ('customer_artwork_submissions', 'linked', 'EXISTS(SELECT 1 FROM public.customer_artwork_grants g WHERE g.capability_hash=a.capability_hash AND g.shop_id=$1 AND g.installation_generation=$2)'),
   ('customer_artwork_grants', 'exact', 'true'),
   ('purchase_order_labels', 'shared_match', 'EXISTS(SELECT 1 FROM public.purchase_orders o WHERE o.purchase_id=a.purchase_id AND o.shop_id=$1 AND o.installation_generation=$2)'),
   ('purchase_artwork_events', 'exact', 'true'),
   ('purchase_design_payloads', 'exact', 'true'),
   ('purchase_offer_payloads', 'exact', 'true'),
   ('purchase_lines', 'exact', 'true'),
   ('purchase_bindings', 'exact', 'true'),
   ('purchase_observations', 'exact', 'true'),
   ('purchase_refund_facts', 'exact', 'true'),
   ('purchase_paid_facts', 'exact', 'true'),
   -- The generation fence now blocks purchase reingestion. Drop order IDs
   -- staged as part of shop erasure, while leaving independent customer grants
   -- and fences intact. Match the receipt and the purchase's original generation.
   ('customer_privacy_order_links', 'linked', 'EXISTS(SELECT 1 FROM public.customer_privacy_receipts r JOIN public.purchase_orders o ON o.shop_id=r.shop_id AND o.order_id=a.order_id WHERE r.inbox_id=a.inbox_id AND r.operation=''SHOP_ERASURE_STAGED'' AND o.shop_id=$1 AND o.installation_generation=$2)'),
   ('customer_order_erasure_fences', 'shared_match', 'EXISTS(SELECT 1 FROM public.customer_privacy_receipts r JOIN public.purchase_orders o ON o.shop_id=r.shop_id AND o.order_id=a.order_id WHERE r.inbox_id=a.source_inbox_id AND r.operation=''SHOP_ERASURE_STAGED'' AND o.shop_id=$1 AND o.installation_generation=$2)'),
   ('m9_usage_delivery_intents', 'exact', 'true'),
   ('m9_order_usage', 'exact', 'true'),
   ('purchase_orders', 'exact', 'true'),
   ('quote_authorization_renewals', 'exact', 'true'),
   ('quote_authorization_sets', 'exact', 'true'),
   ('accepted_quotes', 'exact', 'true'),
   ('trusted_release_records', 'exact', 'true'),
   ('m5_current_publication_pointer', 'exact', 'true'),
   ('m5_activation_state', 'operation', 'true'),
   ('m5_activation_evidence', 'exact', 'true'),
   ('m5_availability_resolutions', 'operation', 'true'),
   ('m5_publication_abandonment_audit', 'operation', 'true'),
   ('m4_publication_progress', 'operation', 'true'),
   ('publication_operations', 'exact', 'NOT EXISTS(SELECT 1 FROM public.product_configs c WHERE c.shop_id=a.shop_id AND c.config_id=a.config_id AND c.effective_operation_id=a.operation_id)'),
   ('signing_keys', 'exact', 'true'),
   ('config_revision_preview_assets', 'exact', 'true'),
   -- Match artwork tombstonePending: ARTWORK_POLICY.leaseMs plus 30 seconds.
   -- The timestamp records when a successful, all-key sweep was issued.
   ('artwork_assets', 'exact', 'state=''DELETED'' AND quarantine_cleaned_at>=greatest(updated_at,upload_until)+interval ''390 seconds'''),
   ('merchant_preview_assets', 'exact', 'state=''DELETED'''),
   ('merchant_preferences', 'current', 'true'),
   ('method_catalog', 'current', 'true'),
   ('idempotency_records', 'current', 'true'),
   ('outbox_events', 'current', 'installation_generation IS NULL'),
   ('config_revision_geometry', 'current', 'NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.revision_id=a.revision_id)'),
   ('config_revision_presentation', 'current', 'NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.revision_id=a.revision_id)'),
   ('config_revisions', 'current', 'NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.revision_id=a.revision_id) AND NOT EXISTS(SELECT 1 FROM public.product_configs c WHERE c.shop_id=a.shop_id AND c.config_id=a.config_id AND c.effective_revision_id=a.revision_id) AND NOT EXISTS(SELECT 1 FROM public.config_revision_preview_assets p WHERE p.shop_id=a.shop_id AND p.config_id=a.config_id AND p.revision_id=a.revision_id) AND NOT EXISTS(SELECT 1 FROM public.m5_current_publication_pointer p WHERE p.shop_id=a.shop_id AND p.config_id=a.config_id AND p.revision_id=a.revision_id)'),
   ('product_configs', 'current', 'NOT EXISTS(SELECT 1 FROM public.config_revisions r WHERE r.shop_id=a.shop_id AND r.config_id=a.config_id) AND NOT EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id)')
 ) AS targets(relation,scope,eligible)
 LOOP
   IF target.scope='current' AND NOT exact_current THEN CONTINUE; END IF;
   EXECUTE format('WITH batch AS (SELECT a.ctid FROM public.%1$I a WHERE (%2$s) AND (%3$s)
                      ORDER BY a.ctid LIMIT $3 FOR UPDATE OF a)
                   DELETE FROM public.%1$I a USING batch WHERE a.ctid=batch.ctid',
     target.relation,
     CASE target.scope
       WHEN 'exact' THEN 'a.shop_id=$1 AND a.installation_generation=$2'
       WHEN 'linked' THEN 'true'
       WHEN 'operation' THEN 'a.shop_id=$1 AND EXISTS(SELECT 1 FROM public.publication_operations o WHERE o.shop_id=a.shop_id AND o.config_id=a.config_id AND o.operation_id=a.operation_id AND o.installation_generation=$2)'
       WHEN 'destination' THEN 'EXISTS(SELECT 1 FROM public.uninstall_destinations d WHERE d.capability_digest=a.capability_digest AND d.shop_id=$1 AND d.installation_generation=$2)'
       ELSE 'a.shop_id=$1'
     END, target.eligible)
   USING p_shop,p_generation,CASE WHEN target.relation='buyer_sessions' THEN least(p_limit,10) ELSE p_limit END;
   GET DIAGNOSTICS n=ROW_COUNT;
   IF n>0 THEN RETURN 'progress'; END IF;
 END LOOP;

 IF EXISTS(SELECT 1 FROM public.artwork_assets WHERE shop_id=p_shop AND installation_generation=p_generation)
   OR EXISTS(SELECT 1 FROM public.merchant_preview_assets WHERE shop_id=p_shop AND installation_generation=p_generation)
 THEN RETURN 'storage_pending'; END IF;
 IF EXISTS(SELECT 1 FROM public.purchase_orders WHERE shop_id=p_shop AND installation_generation=p_generation)
   OR EXISTS(SELECT 1 FROM public.publication_operations WHERE shop_id=p_shop AND installation_generation=p_generation)
   OR (exact_current AND EXISTS(SELECT 1 FROM public.product_configs WHERE shop_id=p_shop))
 THEN RETURN 'dependency_pending'; END IF;
 -- A successor may already be using shop-wide data which has no generation
 -- owner. Preserve it and keep the deletion open until scope is established.
 IF NOT exact_current AND (
    EXISTS(SELECT 1 FROM public.product_configs WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.merchant_preferences WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.method_catalog WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.idempotency_records WHERE shop_id=p_shop)
    OR EXISTS(SELECT 1 FROM public.outbox_events WHERE shop_id=p_shop AND installation_generation IS NULL)
 ) THEN RETURN 'dependency_pending'; END IF;
 IF EXISTS(SELECT 1 FROM public.shop_privacy_transport_scope t
   JOIN public.shopify_webhook_deliveries d ON d.inbox_id=t.inbox_id
   WHERE t.shop_id=p_shop AND t.installation_generation=p_generation)
 THEN RETURN 'dependency_pending'; END IF;
 -- Headers can identify unresolved routing for accounting, but cannot assign
 -- an unresolved body to a generation. Keep residual routing visible.
 IF EXISTS(SELECT 1 FROM public.shopify_webhook_deliveries d
   JOIN public.inbox_messages e ON e.id=d.inbox_id
   JOIN public.shops s ON s.shop_id=p_shop
   JOIN public.shop_privacy_fences f ON f.shop_id=p_shop AND f.installation_generation=p_generation
   WHERE e.installation_generation IS NULL AND (e.shop_id=p_shop OR d.shop_domain=s.shop_domain)
     AND (exact_current OR e.collected_at<=f.created_at))
 THEN RETURN 'dependency_pending'; END IF;
 -- Expired routes retain only the correlation needed to keep unresolved work visible.
 IF EXISTS(SELECT 1 FROM public.shopify_expired_transport r
   JOIN public.inbox_messages e ON e.id=r.inbox_id
   JOIN public.shops s ON s.shop_id=p_shop
   JOIN public.shop_privacy_fences f ON f.shop_id=p_shop AND f.installation_generation=p_generation
   LEFT JOIN public.shop_privacy_identity p ON p.shop_id=s.shop_id
   WHERE e.state<>'processed' AND (e.shop_id=p_shop OR r.domain_digest=coalesce(
     p.domain_digest,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))))
     AND (exact_current OR e.collected_at<=f.created_at))
 THEN RETURN 'dependency_pending'; END IF;

 -- A customer request/export or an order fence without an installation owner
 -- cannot be assigned by its shop ID after a reinstall. Keep the erasure open.
 IF EXISTS (SELECT 1 FROM public.customer_privacy_order_links l
     JOIN public.customer_privacy_receipts r USING(inbox_id) WHERE r.shop_id=p_shop)
   OR EXISTS (SELECT 1 FROM public.customer_order_erasure_fences WHERE shop_id=p_shop)
   OR EXISTS (SELECT 1 FROM public.customer_privacy_receipts WHERE shop_id=p_shop AND request_id IS NOT NULL)
 THEN RETURN 'dependency_pending'; END IF;

 -- The generation keys are used by existing runtime fences. Replace only the
 -- provider ID, including the matching historical decision backing this fence.
 UPDATE public.uninstall_privacy_recoveries r
 SET external_installation_id=public.shop_privacy_installation_token(r.shop_id,r.external_installation_id)
 WHERE r.shop_id=p_shop AND r.installation_generation=p_generation AND r.external_installation_id NOT LIKE 'erased:%';
 UPDATE public.installation_generations i
 SET external_installation_id=public.shop_privacy_installation_token(i.shop_id,i.external_installation_id)
 WHERE i.shop_id=p_shop AND i.generation=p_generation AND i.external_installation_id NOT LIKE 'erased:%';
 IF exact_current THEN
   IF EXISTS(
     SELECT 1 FROM public.installation_generations i LEFT JOIN public.shop_privacy_finalization f
       ON f.shop_id=i.shop_id AND f.installation_generation=i.generation
     WHERE i.shop_id=p_shop AND i.generation<p_generation AND f.drained_at IS NULL
   ) THEN RETURN 'dependency_pending'; END IF;
   INSERT INTO public.shop_privacy_identity(shop_id,domain_digest,provider_digest)
    SELECT s.shop_id,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)),
      CASE WHEN s.shopify_shop_id IS NOT NULL THEN public.shop_privacy_digest(jsonb_build_array('shop-provider',s.shopify_shop_id)) END
    FROM public.shops s WHERE s.shop_id=p_shop AND s.shop_domain<>s.shop_id||'.erased.invalid'
   ON CONFLICT(shop_id) DO UPDATE SET domain_digest=EXCLUDED.domain_digest,provider_digest=EXCLUDED.provider_digest;
   UPDATE public.shops SET shop_domain=shop_id||'.erased.invalid',shopify_shop_id=NULL WHERE shop_id=p_shop;
 END IF;
 UPDATE public.shop_privacy_finalization SET drained_at=clock_timestamp()
 WHERE shop_id=p_shop AND installation_generation=p_generation;
 RETURN 'drained';
END $$;
