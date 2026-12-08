-- migrate:up
-- Shop erasure compaction deletes a receipt's raw Shopify routing. A receipt
-- whose bytes had already expired keeps its (now erased) obligation facts, and
-- pending_shopify_webhook_obligations derives the topic from routing only, so
-- the compacted receipt fell into the "unknown" category and raised a new
-- hourly UnknownPayloadRetentionBlocked alert for a receipt of known topic.
-- Like expire_shopify_webhook_routes, compaction now records the fixed topic
-- vocabulary in shopify_expired_transport before removing routing. The receipt
-- is processed, so no keyed shop correlation is kept and nothing that checks
-- unresolved transport (finalizer, open data requests) sees it. Counts and
-- obligation facts are unchanged: the receipt stays in its own category.
-- Body otherwise identical to 20261123000100.
CREATE OR REPLACE FUNCTION public.compact_erased_shopify_delivery(p_inbox uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE i public.inbox_messages%ROWTYPE; d public.shopify_webhook_deliveries%ROWTYPE;
        identity text; content text; uninstall_digest text; uninstall_at timestamptz;
BEGIN
 SELECT * INTO i FROM public.inbox_messages WHERE id=p_inbox FOR UPDATE;
 IF NOT FOUND OR i.source<>'shopify' OR i.retention_class<>'shopify-webhook'
   OR i.erasure_state<>'erased' OR i.payload<>''::bytea OR i.state<>'processed'
 THEN RETURN false; END IF;
 SELECT * INTO d FROM public.shopify_webhook_deliveries WHERE inbox_id=i.id;
 IF NOT FOUND OR d.queue_cleanup_pending THEN RETURN false; END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended(jsonb_build_array('shopify-delivery',d.shop_domain,d.delivery_id)::text,0))
 THEN RETURN false; END IF;
 identity:=public.shop_privacy_digest(jsonb_build_array('webhook-delivery',d.shop_domain,d.delivery_id));
 content:=public.shop_privacy_replay_digest(d.topic,d.api_version,d.triggered_at,d.event_id,d.webhook_name,i.payload_sha256);
 IF d.topic='app/uninstalled' THEN
   uninstall_digest:=public.shop_privacy_digest(jsonb_build_array('shop-domain',d.shop_domain));
   uninstall_at:=d.triggered_at;
 END IF;
 IF i.purge_after>clock_timestamp() THEN
   INSERT INTO public.shop_privacy_replays VALUES(i.id,identity,content,i.purge_after,uninstall_digest,uninstall_at)
   ON CONFLICT(inbox_id) DO NOTHING;
 END IF;
 IF EXISTS(SELECT 1 FROM public.shop_privacy_replays r WHERE r.inbox_id=i.id
   AND (r.delivery_digest<>identity OR r.content_digest<>content OR r.forget_at<>i.purge_after
     OR r.uninstall_domain_digest IS DISTINCT FROM uninstall_digest OR r.uninstall_observed_at IS DISTINCT FROM uninstall_at))
 THEN RAISE EXCEPTION 'conflicting compact Shopify replay proof' USING ERRCODE='check_violation'; END IF;
 IF EXISTS(SELECT 1 FROM public.webhook_obligation_facts w WHERE w.inbox_id=i.id) THEN
   INSERT INTO public.shopify_expired_transport(inbox_id,topic,domain_digest)
   VALUES(i.id,CASE WHEN d.topic IN ('app/uninstalled','customers/data_request','customers/redact',
     'shop/redact','orders/create','orders/paid','orders/updated') THEN d.topic ELSE 'unsupported' END,NULL)
   ON CONFLICT(inbox_id) DO NOTHING;
 END IF;
 DELETE FROM public.shopify_webhook_deliveries WHERE inbox_id=i.id;
 UPDATE public.inbox_messages SET external_delivery_id=NULL WHERE id=i.id;
 RETURN true;
END $$;

-- Receipts compacted before this migration lost their routing. Restore the
-- topic only where our own uninstall evidence names the receipt; anything
-- else stays visibly unknown.
INSERT INTO public.shopify_expired_transport(inbox_id,topic,domain_digest)
SELECT w.inbox_id,'app/uninstalled',NULL
FROM public.webhook_obligation_facts w
JOIN public.inbox_messages i ON i.id=w.inbox_id
WHERE i.state='processed' AND i.erasure_state='erased' AND i.external_delivery_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM public.shopify_webhook_deliveries d WHERE d.inbox_id=w.inbox_id)
  AND NOT EXISTS(SELECT 1 FROM public.shopify_expired_transport x WHERE x.inbox_id=w.inbox_id)
  AND (EXISTS(SELECT 1 FROM public.generic_uninstall_scopes g WHERE g.inbox_id=w.inbox_id)
    OR EXISTS(SELECT 1 FROM public.uninstall_privacy_recoveries u WHERE u.uninstall_inbox_id=w.inbox_id)
    OR EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions s WHERE s.uninstall_inbox_id=w.inbox_id));

-- migrate:down
-- Recorded topics stay: they hold only the fixed vocabulary for processed receipts.
CREATE OR REPLACE FUNCTION public.compact_erased_shopify_delivery(p_inbox uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE i public.inbox_messages%ROWTYPE; d public.shopify_webhook_deliveries%ROWTYPE;
        identity text; content text; uninstall_digest text; uninstall_at timestamptz;
BEGIN
 SELECT * INTO i FROM public.inbox_messages WHERE id=p_inbox FOR UPDATE;
 IF NOT FOUND OR i.source<>'shopify' OR i.retention_class<>'shopify-webhook'
   OR i.erasure_state<>'erased' OR i.payload<>''::bytea OR i.state<>'processed'
 THEN RETURN false; END IF;
 SELECT * INTO d FROM public.shopify_webhook_deliveries WHERE inbox_id=i.id;
 IF NOT FOUND OR d.queue_cleanup_pending THEN RETURN false; END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended(jsonb_build_array('shopify-delivery',d.shop_domain,d.delivery_id)::text,0))
 THEN RETURN false; END IF;
 identity:=public.shop_privacy_digest(jsonb_build_array('webhook-delivery',d.shop_domain,d.delivery_id));
 content:=public.shop_privacy_replay_digest(d.topic,d.api_version,d.triggered_at,d.event_id,d.webhook_name,i.payload_sha256);
 IF d.topic='app/uninstalled' THEN
   uninstall_digest:=public.shop_privacy_digest(jsonb_build_array('shop-domain',d.shop_domain));
   uninstall_at:=d.triggered_at;
 END IF;
 IF i.purge_after>clock_timestamp() THEN
   INSERT INTO public.shop_privacy_replays VALUES(i.id,identity,content,i.purge_after,uninstall_digest,uninstall_at)
   ON CONFLICT(inbox_id) DO NOTHING;
 END IF;
 IF EXISTS(SELECT 1 FROM public.shop_privacy_replays r WHERE r.inbox_id=i.id
   AND (r.delivery_digest<>identity OR r.content_digest<>content OR r.forget_at<>i.purge_after
     OR r.uninstall_domain_digest IS DISTINCT FROM uninstall_digest OR r.uninstall_observed_at IS DISTINCT FROM uninstall_at))
 THEN RAISE EXCEPTION 'conflicting compact Shopify replay proof' USING ERRCODE='check_violation'; END IF;
 DELETE FROM public.shopify_webhook_deliveries WHERE inbox_id=i.id;
 UPDATE public.inbox_messages SET external_delivery_id=NULL WHERE id=i.id;
 RETURN true;
END $$;
