-- migrate:up
-- Shopify sends two app/uninstalled deliveries per uninstall. The generic
-- app-wide one cannot name an installation, so it never authorizes anything.
-- Until now it stayed pending until every generation through its frozen
-- ceiling had a shop privacy fence. A reinstalled shop's later generations
-- rarely get one, so the receipt stayed pending forever, raised hourly alerts
-- and, once its route expired, held shop erasure as unresolved transport.
--
-- A receipt now also resolves when each generation through its ceiling is
-- inactive and either fenced or proven uninstalled by its own processed
-- generation-private callback. That proof is independent of the generic
-- body. Resolution only marks the receipt processed: no disposition (no
-- cleanup is claimed), no erasure (the payload keeps its ordinary deadline),
-- no generation, credential or publication effect. A resolved receipt still
-- gets the fenced disposition and erasure below once all its generations are
-- fenced. Existing pending receipts resolve on the next reconciliation pass.
CREATE OR REPLACE FUNCTION public.cover_generic_uninstall_cleanup(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item record; covered integer:=0;
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid cleanup accounting budget'; END IF;
 FOR item IN SELECT g.* FROM public.generic_uninstall_scopes g
  WHERE NOT EXISTS(SELECT 1 FROM public.generic_uninstall_dispositions d WHERE d.inbox_id=g.inbox_id)
   AND NOT EXISTS(SELECT 1 FROM public.installation_generations i WHERE i.shop_id=g.shop_id AND i.generation<=g.generation_ceiling
    AND (i.deactivated_at IS NULL OR NOT EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=i.shop_id AND f.installation_generation=i.generation)))
  ORDER BY g.snapshotted_at,g.inbox_id LIMIT p_limit
 LOOP
  -- Inactivity and privacy fences are immutable. No current generation or
  -- merchant defaults are changed; physical object deletion remains separate.
  INSERT INTO public.generic_uninstall_dispositions(inbox_id) VALUES(item.inbox_id) ON CONFLICT DO NOTHING;
  UPDATE public.inbox_messages SET payload=''::bytea,erasure_state='erased',state='processed',last_error_class=NULL,
   lease_owner=NULL,lease_until=NULL WHERE id=item.inbox_id;
  UPDATE public.webhook_obligation_facts SET captured_fields='{}',facts_erased_at=coalesce(facts_erased_at,clock_timestamp()) WHERE inbox_id=item.inbox_id;
  UPDATE public.shopify_webhook_deliveries SET queue_cleanup_pending=true WHERE inbox_id=item.inbox_id;
  covered:=covered+1;
 END LOOP;
 IF covered>=p_limit THEN RETURN covered; END IF;
 FOR item IN SELECT e.id FROM public.generic_uninstall_scopes g JOIN public.inbox_messages e ON e.id=g.inbox_id
  WHERE e.state<>'processed'
   AND NOT EXISTS(SELECT 1 FROM public.generic_uninstall_dispositions d WHERE d.inbox_id=g.inbox_id)
   AND NOT EXISTS(SELECT 1 FROM public.installation_generations i WHERE i.shop_id=g.shop_id AND i.generation<=g.generation_ceiling
    AND (i.deactivated_at IS NULL OR NOT (
     EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=i.shop_id AND f.installation_generation=i.generation)
     OR EXISTS(SELECT 1 FROM public.uninstall_delivery_authority a
       JOIN public.uninstall_destinations u ON u.capability_digest=a.capability_digest
       JOIN public.inbox_messages m ON m.id=a.inbox_id
       WHERE u.shop_id=i.shop_id AND u.installation_generation=i.generation AND m.state='processed'))))
  ORDER BY g.snapshotted_at,g.inbox_id LIMIT p_limit-covered FOR UPDATE OF e SKIP LOCKED
 LOOP
  UPDATE public.inbox_messages SET state='processed',last_error_class=NULL,lease_owner=NULL,lease_until=NULL
   WHERE id=item.id AND state<>'processed';
  covered:=covered+1;
 END LOOP;
 RETURN covered;
END $$;

-- migrate:down
CREATE OR REPLACE FUNCTION public.cover_generic_uninstall_cleanup(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item record; covered integer:=0;
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid cleanup accounting budget'; END IF;
 FOR item IN SELECT g.* FROM public.generic_uninstall_scopes g
  WHERE NOT EXISTS(SELECT 1 FROM public.generic_uninstall_dispositions d WHERE d.inbox_id=g.inbox_id)
   AND NOT EXISTS(SELECT 1 FROM public.installation_generations i WHERE i.shop_id=g.shop_id AND i.generation<=g.generation_ceiling
    AND (i.deactivated_at IS NULL OR NOT EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=i.shop_id AND f.installation_generation=i.generation)))
  ORDER BY g.snapshotted_at,g.inbox_id LIMIT p_limit
 LOOP
  -- Inactivity and privacy fences are immutable. No current generation or
  -- merchant defaults are changed; physical object deletion remains separate.
  INSERT INTO public.generic_uninstall_dispositions(inbox_id) VALUES(item.inbox_id) ON CONFLICT DO NOTHING;
  UPDATE public.inbox_messages SET payload=''::bytea,erasure_state='erased',state='processed',last_error_class=NULL,
   lease_owner=NULL,lease_until=NULL WHERE id=item.inbox_id;
  UPDATE public.webhook_obligation_facts SET captured_fields='{}',facts_erased_at=coalesce(facts_erased_at,clock_timestamp()) WHERE inbox_id=item.inbox_id;
  UPDATE public.shopify_webhook_deliveries SET queue_cleanup_pending=true WHERE inbox_id=item.inbox_id;
  covered:=covered+1;
 END LOOP;
 RETURN covered;
END $$;
