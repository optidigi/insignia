-- migrate:up
-- Successor installations (generation >= 2). A generationless shop/redact body
-- cannot name an installation, so the binding comes from our own facts: an exact
-- generation-private uninstall callback collected no later than the request.
-- A request collected while that installation was live and before any of its
-- callbacks never qualifies it. Schema-72 successor recoveries and fences grant
-- nothing by themselves: only a decision in this table admits a successor.
-- See docs/architecture/shop-erasure-reinstalled-shops.md.
CREATE TABLE public.shop_privacy_successor_decisions (
 privacy_inbox_id uuid NOT NULL REFERENCES public.customer_privacy_receipts(inbox_id),
 shop_id text NOT NULL,
 installation_generation bigint NOT NULL CHECK (installation_generation>1),
 uninstall_inbox_id uuid NOT NULL,
 capability_digest text NOT NULL CHECK(capability_digest ~ '^[a-f0-9]{64}$'),
 external_installation_id text NOT NULL,
 decided_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(decided_at)),
 PRIMARY KEY(privacy_inbox_id,shop_id,installation_generation),
 FOREIGN KEY(shop_id,installation_generation) REFERENCES public.installation_generations(shop_id,generation)
);
-- Like uninstall_privacy_recoveries: no FK to the raw uninstall transport, so a
-- restore copies the minimal decision without reviving discarded payloads.
REVOKE ALL ON public.shop_privacy_successor_decisions FROM PUBLIC;
CREATE TRIGGER shop_privacy_successor_decision_immutable BEFORE UPDATE OR DELETE ON public.shop_privacy_successor_decisions
 FOR EACH ROW EXECUTE FUNCTION public.reject_quote_mutation();

-- Same body as 20261123000100; the finalizer's installation-ID tokenisation is
-- now also permitted on successor decisions.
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

-- The finalizer tokenises the generation's provider installation ID; the
-- target view compares it with the decision, so both change in one statement.
-- Invoker rights: only the finalizer's owner scope passes the immutability guard.
CREATE FUNCTION public.tokenise_shop_privacy_successor_decision() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 UPDATE public.shop_privacy_successor_decisions SET external_installation_id=NEW.external_installation_id
 WHERE shop_id=NEW.shop_id AND installation_generation=NEW.generation AND external_installation_id=OLD.external_installation_id;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.tokenise_shop_privacy_successor_decision() FROM PUBLIC;
CREATE TRIGGER shop_privacy_successor_decision_token AFTER UPDATE OF external_installation_id ON public.installation_generations
 FOR EACH ROW WHEN (OLD.external_installation_id IS NOT NULL AND OLD.external_installation_id NOT LIKE 'erased:%'
   AND NEW.external_installation_id LIKE 'erased:%')
 EXECUTE FUNCTION public.tokenise_shop_privacy_successor_decision();

-- Checks, in order: exact private uninstall proof for a successor; that
-- generation inactive for 48 hours (a merchant who reinstalls sooner keeps the
-- shop-wide configuration, because the uninstalled generation is no longer
-- current); a frozen request scope covering it; that proof collected no later
-- than the request; no open customer data request; no fence from another
-- request. The decision is written before the fence: the method-catalog
-- trigger on a current-generation fence requires it.
CREATE FUNCTION public.recover_successor_shop_privacy(p_privacy uuid,p_uninstall uuid) RETURNS jsonb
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
REVOKE ALL ON FUNCTION public.recover_successor_shop_privacy(uuid,uuid) FROM PUBLIC;

-- The generation-1 loop is unchanged from 20261123000100. The successor loop
-- selects only candidates that pass every check above.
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

-- Same as 20261018000300 plus a successor decision as backing for a
-- current-generation fence.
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
REVOKE ALL ON public.shop_privacy_finalization_targets FROM PUBLIC;

-- Coverage now means "is a finalization target", not "has any fence", so a
-- non-qualifying (schema-72) successor fence stays visible to the hourly
-- ShopPrivacyAuthorityRequired alert. Other keys are unchanged.
CREATE OR REPLACE FUNCTION public.uninstall_privacy_status() RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object(
  'blockedReceiptCount',(SELECT count(*) FROM public.customer_privacy_receipts WHERE operation='SHOP_ERASURE_BLOCKED'),
  'recoveryDecisionCount',(SELECT count(*) FROM public.uninstall_privacy_recoveries),
  'legacyScopeReceiptCount',(SELECT count(*) FROM public.uninstall_privacy_scopes scope JOIN public.customer_privacy_receipts r ON r.inbox_id=scope.privacy_inbox_id WHERE r.operation='SHOP_ERASURE_BLOCKED' AND scope.observation_kind='legacy_recovery'),
  'activeGenerationHoldCount',(SELECT count(*) FROM public.customer_privacy_receipts r JOIN public.uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id
    WHERE r.operation='SHOP_ERASURE_BLOCKED' AND EXISTS(SELECT 1 FROM public.installation_generations i WHERE i.shop_id=r.shop_id AND i.generation<=scope.generation_ceiling AND i.deactivated_at IS NULL)),
  'unrecoveredBlockedReceiptCount',(SELECT count(*) FROM public.customer_privacy_receipts r LEFT JOIN public.uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id
    WHERE r.operation='SHOP_ERASURE_BLOCKED' AND (scope.privacy_inbox_id IS NULL OR scope.observation_kind='legacy_recovery'
      OR EXISTS(SELECT 1 FROM public.installation_generations i WHERE i.shop_id=r.shop_id AND i.generation<=scope.generation_ceiling
        AND NOT EXISTS(SELECT 1 FROM public.shop_privacy_finalization_targets t WHERE t.shop_id=i.shop_id AND t.installation_generation=i.generation)))))
$$;

-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions) THEN
   RAISE EXCEPTION 'successor shop erasure has started';
 END IF;
END $$;
CREATE OR REPLACE FUNCTION public.uninstall_privacy_status() RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object(
  'blockedReceiptCount',(SELECT count(*) FROM public.customer_privacy_receipts WHERE operation='SHOP_ERASURE_BLOCKED'),
  'recoveryDecisionCount',(SELECT count(*) FROM public.uninstall_privacy_recoveries),
  'legacyScopeReceiptCount',(SELECT count(*) FROM public.uninstall_privacy_scopes scope JOIN public.customer_privacy_receipts r ON r.inbox_id=scope.privacy_inbox_id WHERE r.operation='SHOP_ERASURE_BLOCKED' AND scope.observation_kind='legacy_recovery'),
  'activeGenerationHoldCount',(SELECT count(*) FROM public.customer_privacy_receipts r JOIN public.uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id
    WHERE r.operation='SHOP_ERASURE_BLOCKED' AND EXISTS(SELECT 1 FROM public.installation_generations i WHERE i.shop_id=r.shop_id AND i.generation<=scope.generation_ceiling AND i.deactivated_at IS NULL)),
  'unrecoveredBlockedReceiptCount',(SELECT count(*) FROM public.customer_privacy_receipts r LEFT JOIN public.uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id
    WHERE r.operation='SHOP_ERASURE_BLOCKED' AND (scope.privacy_inbox_id IS NULL OR scope.observation_kind='legacy_recovery'
      OR EXISTS(SELECT 1 FROM public.installation_generations i WHERE i.shop_id=r.shop_id AND i.generation<=scope.generation_ceiling
        AND NOT EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=i.shop_id AND f.installation_generation=i.generation)))))
$$;
CREATE OR REPLACE VIEW public.shop_privacy_finalization_targets AS
 SELECT f.shop_id,f.installation_generation,f.source_inbox_id
 FROM public.shop_privacy_fences f
 JOIN public.installation_generations i ON i.shop_id=f.shop_id AND i.generation=f.installation_generation
 JOIN public.customer_privacy_receipts r ON r.inbox_id=f.source_inbox_id AND r.shop_id=f.shop_id
 JOIN public.inbox_messages e ON e.id=r.inbox_id AND e.payload_sha256=r.raw_body_sha256
 LEFT JOIN public.uninstall_privacy_scopes s ON s.privacy_inbox_id=r.inbox_id AND s.shop_id=r.shop_id
 WHERE f.installation_generation=1 AND i.deactivated_at IS NOT NULL AND e.source='shopify' AND e.retention_class='shopify-webhook'
   AND e.erasure_state='erased' AND e.payload=''::bytea AND e.state='processed'
   AND r.operation IN ('SHOP_ERASURE_STAGED','SHOP_ERASURE_BLOCKED')
   AND ((r.operation='SHOP_ERASURE_STAGED' AND i.deactivated_at<=e.collected_at
         AND (s.privacy_inbox_id IS NULL OR f.installation_generation<=s.generation_ceiling))
     OR (f.installation_generation<=s.generation_ceiling AND EXISTS (
         SELECT 1 FROM public.uninstall_privacy_recoveries u
         WHERE u.privacy_inbox_id=f.source_inbox_id AND u.shop_id=f.shop_id
           AND u.installation_generation=f.installation_generation
           AND u.external_installation_id=i.external_installation_id)));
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
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.method_catalog WHERE shop_id=NEW.shop_id;
 UPDATE public.idempotency_records SET result_ref='{"kind":"conflict","message":"Method library erased. Reload before making a new change."}'
 WHERE shop_id=NEW.shop_id AND namespace LIKE 'merchant-method-%' AND status='completed';
 RETURN NEW;
END $$;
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
   (saved.operation IS DISTINCT FROM 'SHOP_ERASURE_STAGED' OR collected IS NULL OR installed.deactivated_at>collected))
 THEN RAISE EXCEPTION 'qualified inactive shop erasure required' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.purchase_order_labels l USING public.purchase_orders o
 WHERE l.shop_id=NEW.shop_id AND o.shop_id=l.shop_id AND o.purchase_id=l.purchase_id
  AND o.installation_generation=NEW.installation_generation;
 RETURN NEW;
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
 RETURN recovered;
END $$;
DROP FUNCTION public.recover_successor_shop_privacy(uuid,uuid);
DROP TRIGGER shop_privacy_successor_decision_token ON public.installation_generations;
DROP FUNCTION public.tokenise_shop_privacy_successor_decision();
DROP TABLE public.shop_privacy_successor_decisions;
