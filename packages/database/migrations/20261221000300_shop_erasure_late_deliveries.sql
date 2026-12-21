-- migrate:up
-- After an uninstall and shop/redact, three late deliveries still held the
-- erasure of a shop for ever, past Shopify's 30 days:
--
--  * A customers/data_request whose body was refused until its contents expired.
--  * Any other delivery that arrived after the uninstall: nothing processes it,
--    and once expired it counted as an open data request, whatever its topic.
--  * A customers/redact that names an order. Its order link and fence stayed,
--    and with them the shop's domain and Shopify ID.
--
-- A delivery that can still be read keeps its hold, for at most seven days.
-- An expired one no longer has contents, so waiting resolves nothing.
--
-- An order fence works only together with a stored order. The shop fences of the
-- erased installations are permanent, and reconciliation stores no order that
-- was created before or between them, or while one was installed. So once every
-- installation is being erased and no order is left, the order fence has no
-- further effect. Until then, and for every shop that is installed, it stays.

-- Every installation of the shop has ended and is being erased, or was.
CREATE FUNCTION public.shop_privacy_covers_shop(p_shop text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(bool_and(EXISTS(SELECT 1 FROM public.shop_privacy_finalization_targets t
   WHERE t.shop_id=i.shop_id AND t.installation_generation=i.generation)),false)
 FROM public.installation_generations i WHERE i.shop_id=p_shop
$$;
REVOKE ALL ON FUNCTION public.shop_privacy_covers_shop(text) FROM PUBLIC;

-- Only true inside the finalizer, while it handles the shop's current installation.
CREATE FUNCTION public.shop_privacy_redacted_orders_gone(p_shop text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT public.shop_privacy_delete_scope(p_shop) AND current_setting('insignia.shop_privacy_current',true)='yes'
   AND NOT EXISTS(SELECT 1 FROM public.purchase_orders o WHERE o.shop_id=p_shop)
   AND public.shop_privacy_covers_shop(p_shop)
$$;
REVOKE ALL ON FUNCTION public.shop_privacy_redacted_orders_gone(text) FROM PUBLIC;

-- The routing domain is not signed. A signed body that names another shop wins:
-- such a receipt is not this shop's to erase, and does not hold its erasure.
CREATE FUNCTION public.shop_privacy_receipt_names_other_shop(p_inbox uuid,p_shop text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM public.webhook_obligation_facts w
   JOIN public.shopify_expired_transport r USING(inbox_id)
   JOIN public.shops o ON o.shopify_shop_id=w.captured_fields->>(CASE r.topic WHEN 'app/uninstalled' THEN 'id' ELSE 'shop_id' END)
   WHERE w.inbox_id=p_inbox AND o.shop_id<>p_shop)
$$;
REVOKE ALL ON FUNCTION public.shop_privacy_receipt_names_other_shop(uuid,text) FROM PUBLIC;

-- Same as 20261221000200, but only a data request that can still be read counts.
CREATE OR REPLACE FUNCTION public.shop_privacy_has_open_data_request(p_shop text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS (SELECT 1 FROM public.shopify_webhook_deliveries d
             JOIN public.inbox_messages e ON e.id=d.inbox_id JOIN public.shops s ON s.shop_id=p_shop
             WHERE d.topic='customers/data_request' AND e.state<>'processed'
               AND e.erasure_state<>'erased' AND e.purge_after>statement_timestamp()
               AND (e.shop_id=s.shop_id OR d.shop_domain=s.shop_domain))
$$;

-- Same as 20261221000200, and the finalizer may also delete what customers/redact staged.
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
     IF EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=OLD.inbox_id
       AND r.operation='ERASURE_STAGED' AND public.shop_privacy_redacted_orders_gone(r.shop_id)) THEN RETURN OLD; END IF;
   ELSIF TG_TABLE_NAME='customer_order_erasure_fences' THEN
     IF EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=OLD.source_inbox_id
       AND r.shop_id=OLD.shop_id AND r.operation='SHOP_ERASURE_STAGED'
       AND public.shop_privacy_delete_scope(r.shop_id)) THEN RETURN OLD; END IF;
     IF EXISTS (SELECT 1 FROM public.customer_privacy_receipts r WHERE r.inbox_id=OLD.source_inbox_id
       AND r.shop_id=OLD.shop_id AND r.operation='ERASURE_STAGED'
       AND public.shop_privacy_redacted_orders_gone(r.shop_id)) THEN RETURN OLD; END IF;
   END IF;
 END IF;
 RAISE EXCEPTION 'accepted quote and authorization rows are immutable' USING ERRCODE='integrity_constraint_violation';
END $$;

-- Same as 20261221000200, except that it settles an expired data request like any
-- other delivery and deletes the order links and fences of customers/redact.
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
 -- shop and only if collected by the authorized fence's observation. The check
 -- above leaves no data request here that could still be read.
 WITH batch AS (
   SELECT e.id FROM public.shop_privacy_transport_scope t JOIN public.inbox_messages e ON e.id=t.inbox_id
   WHERE t.shop_id=p_shop AND t.installation_generation=p_generation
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
   -- customers/redact: links first, because the restore exclusions need a fence for every link.
   ('customer_privacy_order_links', 'linked', 'a.inbox_id IN (SELECT r.inbox_id FROM public.customer_privacy_receipts r WHERE r.shop_id=$1 AND r.operation=''ERASURE_STAGED'') AND (SELECT public.shop_privacy_redacted_orders_gone($1))'),
   ('customer_order_erasure_fences', 'shared_match', 'a.source_inbox_id IN (SELECT r.inbox_id FROM public.customer_privacy_receipts r WHERE r.shop_id=$1 AND r.operation=''ERASURE_STAGED'') AND (SELECT public.shop_privacy_redacted_orders_gone($1))'),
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
 -- finalize_pending_shop_privacy settles them once the whole shop is being erased.
 IF EXISTS(SELECT 1 FROM public.shopify_expired_transport r
   JOIN public.inbox_messages e ON e.id=r.inbox_id
   JOIN public.shops s ON s.shop_id=p_shop
   JOIN public.shop_privacy_fences f ON f.shop_id=p_shop AND f.installation_generation=p_generation
   LEFT JOIN public.shop_privacy_identity p ON p.shop_id=s.shop_id
   WHERE e.state<>'processed' AND (e.shop_id=p_shop OR r.domain_digest=coalesce(
     p.domain_digest,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))))
     AND NOT public.shop_privacy_receipt_names_other_shop(r.inbox_id,p_shop)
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

-- Same as 20261123000100, and it settles deliveries that expired unread.
CREATE OR REPLACE FUNCTION public.finalize_pending_shop_privacy(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target record; result text; summary jsonb:='{}';
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 THEN
   RAISE EXCEPTION 'invalid shop privacy generation budget' USING ERRCODE='check_violation';
 END IF;
 WITH expired AS (
   SELECT inbox_id FROM public.shop_privacy_replays WHERE forget_at<=clock_timestamp()
   ORDER BY forget_at,inbox_id LIMIT 100 FOR UPDATE SKIP LOCKED
 )
 DELETE FROM public.shop_privacy_replays r USING expired WHERE r.inbox_id=expired.inbox_id;
 PERFORM public.expire_shopify_webhook_routes(100);
 -- A delivery that expired unread can no longer be processed by anything. When
 -- the whole shop is being erased, or was, its facts go too: they can still
 -- hold a customer ID and the shop domain, and it would hold the erasure for ever.
 WITH shop AS MATERIALIZED (
   SELECT s.shop_id,coalesce(p.domain_digest,public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))) AS domain_digest
   FROM public.shops s LEFT JOIN public.shop_privacy_identity p USING(shop_id)
   WHERE public.shop_privacy_covers_shop(s.shop_id)
 ), unread AS MATERIALIZED (
   SELECT e.id,e.shop_id,r.domain_digest FROM public.shopify_expired_transport r JOIN public.inbox_messages e ON e.id=r.inbox_id
   WHERE e.state<>'processed' AND e.erasure_state='erased' AND e.payload=''::bytea
 ), matched AS (
   -- Two joins instead of one with OR, which would compare every delivery with every shop.
   SELECT u.id,shop.shop_id FROM unread u JOIN shop ON shop.shop_id=u.shop_id
   UNION SELECT u.id,shop.shop_id FROM unread u JOIN shop ON shop.domain_digest=u.domain_digest
 ), batch AS (
   SELECT e.id FROM public.inbox_messages e
   WHERE e.state<>'processed' AND e.erasure_state='erased' AND e.payload=''::bytea AND e.id IN (
     SELECT m.id FROM matched m WHERE NOT public.shop_privacy_receipt_names_other_shop(m.id,m.shop_id))
   ORDER BY e.id LIMIT 100 FOR UPDATE OF e SKIP LOCKED
 ), settled AS (
   UPDATE public.inbox_messages e SET state='processed',
     last_error_class=NULL,lease_owner=NULL,lease_until=NULL,next_attempt_at=NULL
   FROM batch WHERE e.id=batch.id RETURNING e.id
 ), facts AS (
   UPDATE public.webhook_obligation_facts w SET captured_fields='{}',facts_erased_at=coalesce(facts_erased_at,clock_timestamp())
   FROM settled WHERE w.inbox_id=settled.id
 )
 UPDATE public.shopify_expired_transport r SET domain_digest=NULL FROM settled WHERE r.inbox_id=settled.id;
 FOR target IN
   SELECT t.shop_id,t.installation_generation FROM public.shop_privacy_finalization_targets t
   LEFT JOIN public.shop_privacy_finalization f USING(shop_id,installation_generation)
   WHERE f.drained_at IS NULL ORDER BY f.attempted_at NULLS FIRST,t.shop_id,t.installation_generation LIMIT p_limit
 LOOP
   BEGIN
     result:=public.finalize_shop_privacy_generation(target.shop_id,target.installation_generation,100);
   EXCEPTION WHEN lock_not_available THEN
     result:='busy';
   WHEN OTHERS THEN
     -- A failed transaction slice cannot prevent other fenced shops from progressing.
     INSERT INTO public.shop_privacy_finalization VALUES(target.shop_id,target.installation_generation,clock_timestamp(),NULL)
     ON CONFLICT (shop_id,installation_generation) DO UPDATE SET attempted_at=EXCLUDED.attempted_at;
     result:='failed';
   END;
   summary:=jsonb_set(summary,ARRAY[result],to_jsonb(coalesce((summary->>result)::integer,0)+1));
 END LOOP;
 RETURN summary;
END $$;

-- migrate:down
-- What was erased stays erased.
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
CREATE OR REPLACE FUNCTION public.finalize_pending_shop_privacy(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target record; result text; summary jsonb:='{}';
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 THEN
   RAISE EXCEPTION 'invalid shop privacy generation budget' USING ERRCODE='check_violation';
 END IF;
 WITH expired AS (
   SELECT inbox_id FROM public.shop_privacy_replays WHERE forget_at<=clock_timestamp()
   ORDER BY forget_at,inbox_id LIMIT 100 FOR UPDATE SKIP LOCKED
 )
 DELETE FROM public.shop_privacy_replays r USING expired WHERE r.inbox_id=expired.inbox_id;
 PERFORM public.expire_shopify_webhook_routes(100);
 FOR target IN
   SELECT t.shop_id,t.installation_generation FROM public.shop_privacy_finalization_targets t
   LEFT JOIN public.shop_privacy_finalization f USING(shop_id,installation_generation)
   WHERE f.drained_at IS NULL ORDER BY f.attempted_at NULLS FIRST,t.shop_id,t.installation_generation LIMIT p_limit
 LOOP
   BEGIN
     result:=public.finalize_shop_privacy_generation(target.shop_id,target.installation_generation,100);
   EXCEPTION WHEN lock_not_available THEN
     result:='busy';
   WHEN OTHERS THEN
     -- A failed transaction slice cannot prevent other fenced shops from progressing.
     INSERT INTO public.shop_privacy_finalization VALUES(target.shop_id,target.installation_generation,clock_timestamp(),NULL)
     ON CONFLICT (shop_id,installation_generation) DO UPDATE SET attempted_at=EXCLUDED.attempted_at;
     result:='failed';
   END;
   summary:=jsonb_set(summary,ARRAY[result],to_jsonb(coalesce((summary->>result)::integer,0)+1));
 END LOOP;
 RETURN summary;
END $$;
DROP FUNCTION public.shop_privacy_redacted_orders_gone(text);
DROP FUNCTION public.shop_privacy_receipt_names_other_shop(uuid,text);
DROP FUNCTION public.shop_privacy_covers_shop(text);
