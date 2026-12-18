-- insignia:manual-apply once this commits, the running worker's next pass (every 30 seconds) irreversibly erases each
-- shop the rule selects. Staging and production each need the owner's go and the steps in
-- deployment/m5-runtime/privacy-uninstall-window/README.md.
-- migrate:up
-- Owner decision, 18 December 2026 (#1032, docs/delivery/shop-erasure-operator-decision.md).
-- Shopify can deliver the generic app/uninstalled, then shop/redact, then the
-- generation-private app/uninstalled, all within a second. 20261208000100 needs
-- the private proof first, so that order held a genuine request forever.
--
-- True when the order of the receipts ties the request to this installation:
--  1. the private proof was collected at or before the request (unchanged); or
--  2. it followed the request by at most 5 minutes, and this installation's
--     generic uninstall had already been collected by then.
-- The private proof stays mandatory. A generic receipt never grants anything by
-- itself, and it names a shop, not an installation. What places it is the
-- immutable row that snapshot_generic_uninstall_scope stores for a retained
-- app/uninstalled whose body carries this shop's ID, with the generation that
-- was current on arrival. That row, the inbox row it references and its
-- collection time outlive payload, fact and routing expiry.
-- What that row guarantees: in the application only the webhook intake writes
-- it, after its HMAC check. The database does not check the HMAC, so the web
-- role, which stores receipts and may call that function, could technically
-- produce one for a made-up receipt. The worker cannot write one, and a trigger
-- refuses every change. The exact private proof stays mandatory either way.
-- "Current on arrival" alone would accept a late retry from an earlier
-- installation. Each uninstall has one generic delivery and retries reuse its
-- ID, so every generation up to this one must have its own: then none of the
-- earlier ones can be the receipt counted here. A missing one holds the request.
-- A receipt also bound to a private address is not generic.
CREATE FUNCTION public.shop_redact_follows_uninstall(p_privacy uuid,p_uninstall uuid,p_shop text,p_generation bigint) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce((SELECT u.collected_at<=r.collected_at
   OR (u.collected_at<=r.collected_at+interval '5 minutes' AND (
     SELECT max(i.generation)=p_generation AND bool_and(EXISTS(
       SELECT 1 FROM public.generic_uninstall_scopes g JOIN public.inbox_messages e ON e.id=g.inbox_id
       WHERE g.shop_id=i.shop_id AND g.generation_ceiling=i.generation
         AND e.source='shopify' AND e.retention_class='shopify-webhook' AND e.installation_generation IS NULL
         AND e.collected_at>=i.activated_at AND e.collected_at<=r.collected_at))
     FROM public.installation_generations i WHERE i.shop_id=p_shop AND i.generation<=p_generation))
  FROM public.inbox_messages r CROSS JOIN public.inbox_messages u WHERE r.id=p_privacy AND u.id=p_uninstall),false)
$$;
REVOKE ALL ON FUNCTION public.shop_redact_follows_uninstall(uuid,uuid,text,bigint) FROM PUBLIC;

-- Same as 20261208000100 except for the order of the two receipts.
CREATE OR REPLACE FUNCTION public.recover_successor_shop_privacy(p_privacy uuid,p_uninstall uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE privacy public.customer_privacy_receipts%ROWTYPE; destination public.uninstall_destinations%ROWTYPE;
 installed public.installation_generations%ROWTYPE; ceiling bigint; request_at timestamptz;
 item record; at_time timestamptz:=clock_timestamp();
BEGIN
 SELECT d.* INTO destination FROM public.uninstall_delivery_authority a JOIN public.uninstall_destinations d USING(capability_digest)
  WHERE a.inbox_id=p_uninstall;
 IF NOT FOUND OR destination.state NOT IN ('dispatched','registered','retired') THEN RAISE EXCEPTION 'qualified uninstall authority required'; END IF;
 IF destination.installation_generation<2 THEN RAISE EXCEPTION 'successor installation required'; END IF;
 -- NOWAIT, like the finalizer: a shop held by a live request is skipped for
 -- this pass instead of blocking the batch behind it.
 PERFORM 1 FROM public.shops WHERE shop_id=destination.shop_id FOR UPDATE NOWAIT;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=destination.shop_id AND generation=destination.installation_generation FOR UPDATE NOWAIT;
 IF NOT FOUND OR installed.deactivated_at IS NULL OR installed.external_installation_id IS DISTINCT FROM destination.external_installation_id
 THEN RAISE EXCEPTION 'independently inactive exact installation required'; END IF;
 IF installed.deactivated_at>at_time-interval '48 hours' THEN RAISE EXCEPTION 'successor uninstall grace period has not elapsed'; END IF;
 SELECT * INTO privacy FROM public.customer_privacy_receipts WHERE inbox_id=p_privacy;
 IF NOT FOUND OR privacy.shop_id<>destination.shop_id OR privacy.operation NOT IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED')
 THEN RAISE EXCEPTION 'actual same-shop privacy receipt required'; END IF;
 SELECT generation_ceiling INTO ceiling FROM public.uninstall_privacy_scopes WHERE privacy_inbox_id=p_privacy AND shop_id=privacy.shop_id;
 IF NOT FOUND OR destination.installation_generation>ceiling THEN RAISE EXCEPTION 'uninstall generation exceeds frozen privacy scope'; END IF;
 SELECT collected_at INTO request_at FROM public.inbox_messages WHERE id=p_privacy;
 IF request_at IS NULL OR request_at<installed.activated_at THEN RAISE EXCEPTION 'privacy receipt predates installation'; END IF;
 IF NOT public.shop_redact_follows_uninstall(p_privacy,p_uninstall,destination.shop_id,destination.installation_generation) THEN RAISE EXCEPTION 'privacy receipt predates the exact uninstall'; END IF;
 IF public.shop_privacy_has_open_data_request(destination.shop_id) THEN
   RAISE EXCEPTION 'customer data request must be resolved before shop erasure';
 END IF;
 IF EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=destination.shop_id
   AND f.installation_generation=destination.installation_generation AND f.source_inbox_id<>p_privacy)
 THEN RAISE EXCEPTION 'successor fence belongs to another privacy receipt'; END IF;
 INSERT INTO public.shop_privacy_successor_decisions(privacy_inbox_id,shop_id,installation_generation,uninstall_inbox_id,capability_digest,external_installation_id)
 VALUES(p_privacy,destination.shop_id,destination.installation_generation,p_uninstall,destination.capability_digest,destination.external_installation_id)
 ON CONFLICT DO NOTHING;
 INSERT INTO public.shop_privacy_fences(shop_id,installation_generation,source_inbox_id)
 VALUES(destination.shop_id,destination.installation_generation,p_privacy) ON CONFLICT DO NOTHING;
 FOR item IN SELECT quote_id FROM public.accepted_quotes WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation ORDER BY quote_id
 LOOP PERFORM public.customer_privacy_fence_quote(destination.shop_id,item.quote_id,p_privacy); END LOOP;
 FOR item IN SELECT asset_id FROM public.artwork_assets WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation ORDER BY asset_id
 LOOP PERFORM public.customer_privacy_fence_asset(destination.shop_id,item.asset_id,p_privacy); END LOOP;
 UPDATE public.purchase_design_payloads SET payload=NULL,erased_at=at_time WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation AND erased_at IS NULL;
 UPDATE public.purchase_offer_payloads SET payload=NULL,erased_at=at_time WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation AND erased_at IS NULL;
 UPDATE public.purchase_artwork_events SET asset_id=NULL,placement_id=NULL,group_index=NULL,erased_at=at_time WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation AND kind='ATTACH' AND erased_at IS NULL;
 -- Buyer sessions are not deleted here (#406): see 20261113000100.
 RETURN jsonb_build_object('kind','GENERATION_ERASURE_STAGED','shopId',destination.shop_id,'installationGeneration',destination.installation_generation::text);
END $$;

-- Same as 20261208000100 except for the order of the two receipts.
CREATE OR REPLACE FUNCTION public.recover_pending_uninstall_privacy(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item record; recovered integer:=0;
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid recovery budget'; END IF;
 FOR item IN SELECT DISTINCT ON (r.inbox_id,d.shop_id,d.installation_generation) r.inbox_id AS privacy_id,a.inbox_id AS uninstall_id
  FROM public.customer_privacy_receipts r JOIN public.uninstall_destinations d ON d.shop_id=r.shop_id
  JOIN public.uninstall_delivery_authority a USING(capability_digest)
  JOIN public.installation_generations i ON i.shop_id=d.shop_id AND i.generation=d.installation_generation
  JOIN public.inbox_messages e ON e.id=r.inbox_id
  WHERE e.collected_at>=i.activated_at AND d.installation_generation=1 AND NOT public.shop_privacy_has_open_data_request(d.shop_id) AND r.operation IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED') AND d.state IN ('dispatched','registered','retired')
   AND i.deactivated_at IS NOT NULL AND i.external_installation_id=d.external_installation_id
   AND (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_scopes scope WHERE scope.privacy_inbox_id=r.inbox_id) OR d.installation_generation<=(SELECT scope.generation_ceiling FROM public.uninstall_privacy_scopes scope WHERE scope.privacy_inbox_id=r.inbox_id))
   AND NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries done WHERE done.privacy_inbox_id=r.inbox_id AND done.shop_id=d.shop_id AND done.installation_generation=d.installation_generation)
  ORDER BY r.inbox_id,d.shop_id,d.installation_generation,a.inbox_id LIMIT p_limit
 LOOP PERFORM public.recover_uninstall_privacy(item.privacy_id,item.uninstall_id); recovered:=recovered+1; END LOOP;
 FOR item IN SELECT DISTINCT ON (r.inbox_id,d.shop_id,d.installation_generation) r.inbox_id AS privacy_id,a.inbox_id AS uninstall_id,d.installation_generation
  FROM public.customer_privacy_receipts r
  JOIN public.uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id AND scope.shop_id=r.shop_id
  JOIN public.uninstall_destinations d ON d.shop_id=r.shop_id AND d.installation_generation>1 AND d.installation_generation<=scope.generation_ceiling
  JOIN public.uninstall_delivery_authority a USING(capability_digest)
  JOIN public.installation_generations i ON i.shop_id=d.shop_id AND i.generation=d.installation_generation
  JOIN public.inbox_messages e ON e.id=r.inbox_id
  JOIN public.inbox_messages u ON u.id=a.inbox_id
  WHERE r.operation IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED') AND d.state IN ('dispatched','registered','retired')
   AND i.deactivated_at<=clock_timestamp()-interval '48 hours' AND i.external_installation_id=d.external_installation_id
   AND e.collected_at>=i.activated_at AND public.shop_redact_follows_uninstall(r.inbox_id,a.inbox_id,d.shop_id,d.installation_generation)
   AND NOT public.shop_privacy_has_open_data_request(d.shop_id)
   AND NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions done WHERE done.privacy_inbox_id=r.inbox_id AND done.shop_id=d.shop_id AND done.installation_generation=d.installation_generation)
   AND NOT EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=d.shop_id AND f.installation_generation=d.installation_generation AND f.source_inbox_id<>r.inbox_id)
  ORDER BY r.inbox_id,d.shop_id,d.installation_generation,u.collected_at,a.inbox_id LIMIT greatest(p_limit-recovered,0)
 LOOP
  -- Like finalize_pending_shop_privacy: one failed slice cannot stop other
  -- shops. A held receipt stays counted by uninstall_privacy_status().
  BEGIN
   PERFORM public.recover_successor_shop_privacy(item.privacy_id,item.uninstall_id); recovered:=recovered+1;
  EXCEPTION WHEN lock_not_available OR check_violation OR raise_exception THEN
   -- Opaque IDs only: the shop domain must not outlive its erasure in server logs.
   RAISE WARNING 'successor shop privacy recovery skipped: privacy_inbox_id=% installation_generation=% sqlstate=% reason=%',
    item.privacy_id,item.installation_generation,SQLSTATE,SQLERRM;
  END;
 END LOOP;
 RETURN recovered;
END $$;

-- migrate:down
-- Restores the previous rule only while nothing was decided under the new one.
-- Pause recovery first (deployment/m5-runtime/privacy-uninstall-window/README.md).
LOCK TABLE public.shop_privacy_successor_decisions IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions d
   JOIN public.inbox_messages r ON r.id=d.privacy_inbox_id LEFT JOIN public.inbox_messages u ON u.id=d.uninstall_inbox_id
   WHERE (u.collected_at<=r.collected_at) IS NOT TRUE) THEN
   RAISE EXCEPTION 'shop erasure under the uninstall window has started';
 END IF;
END $$;
CREATE OR REPLACE FUNCTION public.recover_successor_shop_privacy(p_privacy uuid,p_uninstall uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE privacy public.customer_privacy_receipts%ROWTYPE; destination public.uninstall_destinations%ROWTYPE;
 installed public.installation_generations%ROWTYPE; ceiling bigint; request_at timestamptz; uninstall_at timestamptz;
 item record; at_time timestamptz:=clock_timestamp();
BEGIN
 SELECT d.* INTO destination FROM public.uninstall_delivery_authority a JOIN public.uninstall_destinations d USING(capability_digest)
  WHERE a.inbox_id=p_uninstall;
 IF NOT FOUND OR destination.state NOT IN ('dispatched','registered','retired') THEN RAISE EXCEPTION 'qualified uninstall authority required'; END IF;
 IF destination.installation_generation<2 THEN RAISE EXCEPTION 'successor installation required'; END IF;
 -- NOWAIT, like the finalizer: a shop held by a live request is skipped for
 -- this pass instead of blocking the batch behind it.
 PERFORM 1 FROM public.shops WHERE shop_id=destination.shop_id FOR UPDATE NOWAIT;
 SELECT * INTO installed FROM public.installation_generations WHERE shop_id=destination.shop_id AND generation=destination.installation_generation FOR UPDATE NOWAIT;
 IF NOT FOUND OR installed.deactivated_at IS NULL OR installed.external_installation_id IS DISTINCT FROM destination.external_installation_id
 THEN RAISE EXCEPTION 'independently inactive exact installation required'; END IF;
 IF installed.deactivated_at>at_time-interval '48 hours' THEN RAISE EXCEPTION 'successor uninstall grace period has not elapsed'; END IF;
 SELECT * INTO privacy FROM public.customer_privacy_receipts WHERE inbox_id=p_privacy;
 IF NOT FOUND OR privacy.shop_id<>destination.shop_id OR privacy.operation NOT IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED')
 THEN RAISE EXCEPTION 'actual same-shop privacy receipt required'; END IF;
 SELECT generation_ceiling INTO ceiling FROM public.uninstall_privacy_scopes WHERE privacy_inbox_id=p_privacy AND shop_id=privacy.shop_id;
 IF NOT FOUND OR destination.installation_generation>ceiling THEN RAISE EXCEPTION 'uninstall generation exceeds frozen privacy scope'; END IF;
 SELECT collected_at INTO request_at FROM public.inbox_messages WHERE id=p_privacy;
 SELECT collected_at INTO uninstall_at FROM public.inbox_messages WHERE id=p_uninstall;
 IF request_at IS NULL OR request_at<installed.activated_at THEN RAISE EXCEPTION 'privacy receipt predates installation'; END IF;
 IF uninstall_at IS NULL OR uninstall_at>request_at THEN RAISE EXCEPTION 'privacy receipt predates the exact uninstall'; END IF;
 IF public.shop_privacy_has_open_data_request(destination.shop_id) THEN
   RAISE EXCEPTION 'customer data request must be resolved before shop erasure';
 END IF;
 IF EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=destination.shop_id
   AND f.installation_generation=destination.installation_generation AND f.source_inbox_id<>p_privacy)
 THEN RAISE EXCEPTION 'successor fence belongs to another privacy receipt'; END IF;
 INSERT INTO public.shop_privacy_successor_decisions(privacy_inbox_id,shop_id,installation_generation,uninstall_inbox_id,capability_digest,external_installation_id)
 VALUES(p_privacy,destination.shop_id,destination.installation_generation,p_uninstall,destination.capability_digest,destination.external_installation_id)
 ON CONFLICT DO NOTHING;
 INSERT INTO public.shop_privacy_fences(shop_id,installation_generation,source_inbox_id)
 VALUES(destination.shop_id,destination.installation_generation,p_privacy) ON CONFLICT DO NOTHING;
 FOR item IN SELECT quote_id FROM public.accepted_quotes WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation ORDER BY quote_id
 LOOP PERFORM public.customer_privacy_fence_quote(destination.shop_id,item.quote_id,p_privacy); END LOOP;
 FOR item IN SELECT asset_id FROM public.artwork_assets WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation ORDER BY asset_id
 LOOP PERFORM public.customer_privacy_fence_asset(destination.shop_id,item.asset_id,p_privacy); END LOOP;
 UPDATE public.purchase_design_payloads SET payload=NULL,erased_at=at_time WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation AND erased_at IS NULL;
 UPDATE public.purchase_offer_payloads SET payload=NULL,erased_at=at_time WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation AND erased_at IS NULL;
 UPDATE public.purchase_artwork_events SET asset_id=NULL,placement_id=NULL,group_index=NULL,erased_at=at_time WHERE shop_id=destination.shop_id AND installation_generation=destination.installation_generation AND kind='ATTACH' AND erased_at IS NULL;
 -- Buyer sessions are not deleted here (#406): see 20261113000100.
 RETURN jsonb_build_object('kind','GENERATION_ERASURE_STAGED','shopId',destination.shop_id,'installationGeneration',destination.installation_generation::text);
END $$;
CREATE OR REPLACE FUNCTION public.recover_pending_uninstall_privacy(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item record; recovered integer:=0;
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid recovery budget'; END IF;
 FOR item IN SELECT DISTINCT ON (r.inbox_id,d.shop_id,d.installation_generation) r.inbox_id AS privacy_id,a.inbox_id AS uninstall_id
  FROM public.customer_privacy_receipts r JOIN public.uninstall_destinations d ON d.shop_id=r.shop_id
  JOIN public.uninstall_delivery_authority a USING(capability_digest)
  JOIN public.installation_generations i ON i.shop_id=d.shop_id AND i.generation=d.installation_generation
  JOIN public.inbox_messages e ON e.id=r.inbox_id
  WHERE e.collected_at>=i.activated_at AND d.installation_generation=1 AND NOT public.shop_privacy_has_open_data_request(d.shop_id) AND r.operation IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED') AND d.state IN ('dispatched','registered','retired')
   AND i.deactivated_at IS NOT NULL AND i.external_installation_id=d.external_installation_id
   AND (NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_scopes scope WHERE scope.privacy_inbox_id=r.inbox_id) OR d.installation_generation<=(SELECT scope.generation_ceiling FROM public.uninstall_privacy_scopes scope WHERE scope.privacy_inbox_id=r.inbox_id))
   AND NOT EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries done WHERE done.privacy_inbox_id=r.inbox_id AND done.shop_id=d.shop_id AND done.installation_generation=d.installation_generation)
  ORDER BY r.inbox_id,d.shop_id,d.installation_generation,a.inbox_id LIMIT p_limit
 LOOP PERFORM public.recover_uninstall_privacy(item.privacy_id,item.uninstall_id); recovered:=recovered+1; END LOOP;
 FOR item IN SELECT DISTINCT ON (r.inbox_id,d.shop_id,d.installation_generation) r.inbox_id AS privacy_id,a.inbox_id AS uninstall_id,d.installation_generation
  FROM public.customer_privacy_receipts r
  JOIN public.uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id AND scope.shop_id=r.shop_id
  JOIN public.uninstall_destinations d ON d.shop_id=r.shop_id AND d.installation_generation>1 AND d.installation_generation<=scope.generation_ceiling
  JOIN public.uninstall_delivery_authority a USING(capability_digest)
  JOIN public.installation_generations i ON i.shop_id=d.shop_id AND i.generation=d.installation_generation
  JOIN public.inbox_messages e ON e.id=r.inbox_id
  JOIN public.inbox_messages u ON u.id=a.inbox_id
  WHERE r.operation IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED') AND d.state IN ('dispatched','registered','retired')
   AND i.deactivated_at<=clock_timestamp()-interval '48 hours' AND i.external_installation_id=d.external_installation_id
   AND e.collected_at>=i.activated_at AND u.collected_at<=e.collected_at
   AND NOT public.shop_privacy_has_open_data_request(d.shop_id)
   AND NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions done WHERE done.privacy_inbox_id=r.inbox_id AND done.shop_id=d.shop_id AND done.installation_generation=d.installation_generation)
   AND NOT EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=d.shop_id AND f.installation_generation=d.installation_generation AND f.source_inbox_id<>r.inbox_id)
  ORDER BY r.inbox_id,d.shop_id,d.installation_generation,u.collected_at,a.inbox_id LIMIT greatest(p_limit-recovered,0)
 LOOP
  -- Like finalize_pending_shop_privacy: one failed slice cannot stop other
  -- shops. A held receipt stays counted by uninstall_privacy_status().
  BEGIN
   PERFORM public.recover_successor_shop_privacy(item.privacy_id,item.uninstall_id); recovered:=recovered+1;
  EXCEPTION WHEN lock_not_available OR check_violation OR raise_exception THEN
   -- Opaque IDs only: the shop domain must not outlive its erasure in server logs.
   RAISE WARNING 'successor shop privacy recovery skipped: privacy_inbox_id=% installation_generation=% sqlstate=% reason=%',
    item.privacy_id,item.installation_generation,SQLSTATE,SQLERRM;
  END;
 END LOOP;
 RETURN recovered;
END $$;
DROP FUNCTION public.shop_redact_follows_uninstall(uuid,uuid,text,bigint);
