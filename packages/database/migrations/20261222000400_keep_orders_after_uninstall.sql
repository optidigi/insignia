-- migrate:up
-- The designs and artwork of orders survive an uninstall until the store is erased, and are there again after a
-- reinstall (docs/architecture/shop-erasure-reinstalled-shops.md, "Order data between uninstall and erasure").
-- Two views decide it for every reader and every deletion. Both are derived from recorded facts only, so a restored
-- backup reaches the same answer. Nothing outside these views may test an installation's end for order data.
--
-- Images before this migration keep today's rule: they read only the current installation's designs, and their
-- artwork inspector still deletes every file of an ended installation.

-- May be deleted: the order data of these installations must be erased. An installation ended for order data when
--   * it is being erased (a shop erasure fence); or
--   * it was uninstalled and Shopify asked to erase the store since, whatever the erasure still waits for. The 5
--     minutes are the uninstall window of shop_redact_follows_uninstall(). A first installation can only be erased
--     by a request of its own, so any request since it started counts, as in recover_uninstall_privacy(); or
--   * the store then stayed uninstalled for the limit below, now or before a later reinstall. Shopify sends its
--     request after 48 hours; the third day covers a late delivery. This is the only place that sets the limit.
CREATE VIEW public.order_data_ended AS
 SELECT g.shop_id, g.generation AS installation_generation
 FROM public.installation_generations g
 WHERE EXISTS (SELECT 1 FROM public.shop_privacy_fences f
     WHERE f.shop_id = g.shop_id AND f.installation_generation = g.generation)
   OR (g.deactivated_at IS NOT NULL AND (
     EXISTS (SELECT 1 FROM public.customer_privacy_receipts r JOIN public.inbox_messages m ON m.id = r.inbox_id
       WHERE r.shop_id = g.shop_id AND r.operation IN ('SHOP_ERASURE_STAGED', 'SHOP_ERASURE_BLOCKED')
         AND (m.collected_at >= g.deactivated_at - interval '5 minutes'
           OR (g.generation = 1 AND m.collected_at >= g.activated_at)))
     OR EXISTS (SELECT 1 FROM public.installation_generations h
       WHERE h.shop_id = g.shop_id AND h.generation >= g.generation
         AND h.deactivated_at + interval '72 hours' <= coalesce(
           (SELECT min(n.activated_at) FROM public.installation_generations n
             WHERE n.shop_id = h.shop_id AND n.generation > h.generation),
           clock_timestamp()))));

-- May be read: by the shop's own active installation, whichever installation the order belongs to.
CREATE VIEW public.order_data_readable AS
 SELECT g.shop_id, g.generation AS installation_generation
 FROM public.installation_generations g
 JOIN public.shops s ON s.shop_id = g.shop_id
 JOIN public.installation_generations c ON c.shop_id = s.shop_id AND c.generation = s.current_generation
   AND c.deactivated_at IS NULL
 WHERE NOT EXISTS (SELECT 1 FROM public.order_data_ended e
   WHERE e.shop_id = g.shop_id AND e.installation_generation = g.generation);
REVOKE ALL ON public.order_data_ended, public.order_data_readable FROM PUBLIC;
-- The artwork inspector needs neither: it follows the state and expiry of each file. Its images refuse to start with
-- a view they do not know.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT ON public.order_data_readable TO insignia_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT ON public.order_data_readable TO insignia_queue_consume;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    GRANT SELECT ON public.order_data_ended TO insignia_monitor;
  END IF;
END $$;

-- Every design that is still stored: those of orders, and accepted offers whose order may not be recorded yet.
CREATE VIEW public.retained_order_requests AS
 SELECT shop_id, payload->'request' AS request FROM public.purchase_design_payloads WHERE payload IS NOT NULL
 UNION ALL SELECT shop_id, payload FROM public.purchase_offer_payloads WHERE payload IS NOT NULL;
REVOKE ALL ON public.retained_order_requests FROM PUBLIC;
CREATE FUNCTION public.retained_order_artwork(p_shop text) RETURNS TABLE(asset_id uuid)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT a.asset_id FROM public.retained_order_requests q
  CROSS JOIN LATERAL public.customer_privacy_payload_assets(q.request) a WHERE q.shop_id = p_shop
 UNION SELECT e.asset_id FROM public.purchase_artwork_events e
  WHERE e.shop_id = p_shop AND e.kind = 'ATTACH' AND e.erased_at IS NULL
$$;
REVOKE ALL ON FUNCTION public.retained_order_artwork(text) FROM PUBLIC;

-- Files of an ended installation go as soon as no stored design or attachment uses them: at the uninstall for
-- everything that was never bought, otherwise together with the order data. The inspector then deletes the objects.
-- Customer links of an ended installation go too.
CREATE FUNCTION public.release_ended_installation_files(p_limit integer) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE ended text; kept uuid[]; revisions text[]; artwork uuid[]; photos uuid[]; changed integer := 0; n integer;
BEGIN
 DELETE FROM public.customer_artwork_notifications c USING public.installation_generations i
  WHERE i.shop_id = c.shop_id AND i.generation = c.installation_generation AND i.deactivated_at IS NOT NULL;
 DELETE FROM public.customer_artwork_submissions c USING public.customer_artwork_grants g, public.installation_generations i
  WHERE g.capability_hash = c.capability_hash AND i.shop_id = g.shop_id AND i.generation = g.installation_generation
   AND i.deactivated_at IS NOT NULL;
 DELETE FROM public.customer_artwork_grants g USING public.installation_generations i
  WHERE i.shop_id = g.shop_id AND i.generation = g.installation_generation AND i.deactivated_at IS NOT NULL;
 FOR ended IN
  SELECT i.shop_id FROM public.installation_generations i WHERE i.deactivated_at IS NOT NULL AND (
   EXISTS (SELECT 1 FROM public.artwork_assets a WHERE a.shop_id = i.shop_id
     AND a.installation_generation = i.generation AND a.state NOT IN ('DELETING', 'DELETED'))
   OR EXISTS (SELECT 1 FROM public.merchant_preview_assets a WHERE a.shop_id = i.shop_id
     AND a.installation_generation = i.generation AND a.state IN ('PREPARING', 'USABLE')))
  GROUP BY i.shop_id ORDER BY i.shop_id
 LOOP
  kept := ARRAY(SELECT asset_id FROM public.retained_order_artwork(ended));
  revisions := ARRAY(SELECT DISTINCT r.id #>> '{}' FROM public.retained_order_requests q
    CROSS JOIN LATERAL jsonb_path_query(q.request, '$.groups[*].group.configRevisionId') r(id) WHERE q.shop_id = ended);
  artwork := ARRAY(SELECT a.asset_id FROM public.artwork_assets a
    JOIN public.installation_generations i ON i.shop_id = a.shop_id AND i.generation = a.installation_generation
    WHERE a.shop_id = ended AND i.deactivated_at IS NOT NULL AND a.state NOT IN ('DELETING', 'DELETED')
      AND a.asset_id <> ALL (kept) LIMIT p_limit);
  photos := ARRAY(SELECT a.asset_id FROM public.merchant_preview_assets a
    JOIN public.installation_generations i ON i.shop_id = a.shop_id AND i.generation = a.installation_generation
    WHERE a.shop_id = ended AND i.deactivated_at IS NOT NULL AND a.state IN ('PREPARING', 'USABLE')
      AND NOT EXISTS (SELECT 1 FROM public.config_revision_preview_assets r
        WHERE r.asset_id = a.asset_id AND r.revision_id = ANY (revisions)) LIMIT p_limit);
  CONTINUE WHEN cardinality(artwork) = 0 AND cardinality(photos) = 0;
  -- The shop before its files, as every other writer locks them. A shop in use waits for the next pass.
  PERFORM 1 FROM public.shops WHERE shop_id = ended FOR UPDATE SKIP LOCKED;
  CONTINUE WHEN NOT FOUND;
  UPDATE public.artwork_assets SET state = 'DELETING', updated_at = clock_timestamp() WHERE asset_id IN (
   SELECT a.asset_id FROM public.artwork_assets a WHERE a.asset_id = ANY (artwork)
     AND a.state NOT IN ('DELETING', 'DELETED') FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n = ROW_COUNT; changed := changed + n;
  UPDATE public.merchant_preview_assets SET state = 'RETIRED', updated_at = clock_timestamp() WHERE asset_id IN (
   SELECT a.asset_id FROM public.merchant_preview_assets a WHERE a.asset_id = ANY (photos)
     AND a.state IN ('PREPARING', 'USABLE') FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n = ROW_COUNT; changed := changed + n;
 END LOOP;
 RETURN changed;
END $$;
REVOKE ALL ON FUNCTION public.release_ended_installation_files(integer) FROM PUBLIC;

-- The same function, with the shared rule instead of "not the current installation" and with the files.
CREATE OR REPLACE FUNCTION public.cleanup_purchase_payloads(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE at_time timestamptz:=clock_timestamp(); count_design integer; count_offer integer; count_event integer;
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid purchase cleanup budget'; END IF;
 UPDATE public.purchase_design_payloads SET payload=NULL,erased_at=at_time WHERE (purchase_id,set_id) IN (
  SELECT p.purchase_id,p.set_id FROM public.purchase_design_payloads p WHERE p.erased_at IS NULL AND (p.expires_at<=at_time
   OR (p.shop_id,p.installation_generation) IN (SELECT e.shop_id,e.installation_generation FROM public.order_data_ended e))
  ORDER BY p.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
 GET DIAGNOSTICS count_design=ROW_COUNT;
 UPDATE public.purchase_offer_payloads SET payload=NULL,erased_at=at_time WHERE (shop_id,installation_generation,quote_id) IN (
  SELECT p.shop_id,p.installation_generation,p.quote_id FROM public.purchase_offer_payloads p WHERE p.erased_at IS NULL AND (p.expires_at<=at_time
   OR (p.shop_id,p.installation_generation) IN (SELECT e.shop_id,e.installation_generation FROM public.order_data_ended e))
  ORDER BY p.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
 GET DIAGNOSTICS count_offer=ROW_COUNT;
 UPDATE public.purchase_artwork_events SET asset_id=NULL,placement_id=NULL,group_index=NULL,erased_at=at_time WHERE event_id IN (
  SELECT p.event_id FROM public.purchase_artwork_events p WHERE p.erased_at IS NULL AND p.kind='ATTACH' AND (p.expires_at<=at_time
   OR (p.shop_id,p.installation_generation) IN (SELECT e.shop_id,e.installation_generation FROM public.order_data_ended e))
  ORDER BY p.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
 GET DIAGNOSTICS count_event=ROW_COUNT;
 RETURN count_design+count_offer+count_event+public.release_ended_installation_files(p_limit);
END $$;

-- A later installation can replace artwork on an earlier installation's order. Such a file belongs to the later
-- installation, so erasing the earlier one would leave it behind: it goes with the attachment.
CREATE FUNCTION public.erase_ended_order_attachment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM public.order_data_ended e
     WHERE e.shop_id = OLD.shop_id AND e.installation_generation = OLD.installation_generation)
   AND NOT EXISTS (SELECT 1 FROM public.retained_order_artwork(OLD.shop_id) k WHERE k.asset_id = OLD.asset_id) THEN
  UPDATE public.artwork_assets SET state = 'DELETING', updated_at = clock_timestamp()
   WHERE shop_id = OLD.shop_id AND asset_id = OLD.asset_id AND state NOT IN ('DELETING', 'DELETED');
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.erase_ended_order_attachment() FROM PUBLIC;
CREATE TRIGGER erase_ended_order_attachment AFTER UPDATE OF asset_id ON public.purchase_artwork_events
 FOR EACH ROW WHEN (OLD.asset_id IS NOT NULL AND NEW.asset_id IS NULL)
 EXECUTE FUNCTION public.erase_ended_order_attachment();

-- Three functions change in one expression each: a product photo of an ended installation can be retired without
-- having been written just now, and the design of an offer or a data request follows the shared rule.
CREATE FUNCTION pg_temp.replace_in(p_function regprocedure, p_before text, p_after text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE definition text := pg_get_functiondef(p_function);
BEGIN
 IF strpos(definition, p_before) = 0 THEN RAISE EXCEPTION 'unexpected definition of %', p_function; END IF;
 EXECUTE replace(definition, p_before, p_after);
END $$;
SELECT pg_temp.replace_in('public.guard_merchant_preview_asset()',
 '(OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')',
 '(OLD.state IN (''PREPARING'',''USABLE'') AND NEW.state=''RETIRED'') OR (OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')');
SELECT pg_temp.replace_in('public.read_purchase_offer_history(text,bigint,uuid,uuid)',
 'i.deactivated_at IS NULL AND q.installation_generation=p_generation',
 'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=q.shop_id AND d.installation_generation=q.installation_generation)');
SELECT pg_temp.replace_in('public.export_customer_privacy_order(text,bigint,uuid,uuid,uuid)',
 'p.installation_generation=p_generation',
 'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=p.shop_id AND d.installation_generation=p.installation_generation)');
DROP FUNCTION pg_temp.replace_in(regprocedure, text, text);

-- migrate:down
-- Put the images from before this migration back first. The next cleanup then erases the kept data of every ended
-- installation at once, as before, and their inspector deletes the files.
CREATE FUNCTION pg_temp.replace_in(p_function regprocedure, p_before text, p_after text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE definition text := pg_get_functiondef(p_function);
BEGIN
 IF strpos(definition, p_before) = 0 THEN RAISE EXCEPTION 'unexpected definition of %', p_function; END IF;
 EXECUTE replace(definition, p_before, p_after);
END $$;
SELECT pg_temp.replace_in('public.guard_merchant_preview_asset()',
 '(OLD.state IN (''PREPARING'',''USABLE'') AND NEW.state=''RETIRED'') OR (OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')',
 '(OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')');
SELECT pg_temp.replace_in('public.read_purchase_offer_history(text,bigint,uuid,uuid)',
 'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=q.shop_id AND d.installation_generation=q.installation_generation)',
 'i.deactivated_at IS NULL AND q.installation_generation=p_generation');
SELECT pg_temp.replace_in('public.export_customer_privacy_order(text,bigint,uuid,uuid,uuid)',
 'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=p.shop_id AND d.installation_generation=p.installation_generation)',
 'p.installation_generation=p_generation');
DROP FUNCTION pg_temp.replace_in(regprocedure, text, text);
DROP TRIGGER erase_ended_order_attachment ON public.purchase_artwork_events;
DROP FUNCTION public.erase_ended_order_attachment();
CREATE OR REPLACE FUNCTION public.cleanup_purchase_payloads(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE at_time timestamptz:=clock_timestamp(); count_design integer; count_offer integer; count_event integer;
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid purchase cleanup budget'; END IF;
 UPDATE public.purchase_design_payloads SET payload=NULL,erased_at=at_time WHERE (purchase_id,set_id) IN (
  SELECT p.purchase_id,p.set_id FROM public.purchase_design_payloads p WHERE p.erased_at IS NULL AND (p.expires_at<=at_time OR NOT EXISTS(
   SELECT 1 FROM public.shops s JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
   WHERE s.shop_id=p.shop_id AND s.current_generation=p.installation_generation AND i.deactivated_at IS NULL)) ORDER BY p.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
 GET DIAGNOSTICS count_design=ROW_COUNT;
 UPDATE public.purchase_offer_payloads SET payload=NULL,erased_at=at_time WHERE (shop_id,installation_generation,quote_id) IN (
  SELECT p.shop_id,p.installation_generation,p.quote_id FROM public.purchase_offer_payloads p WHERE p.erased_at IS NULL AND (p.expires_at<=at_time OR NOT EXISTS(
   SELECT 1 FROM public.shops s JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
   WHERE s.shop_id=p.shop_id AND s.current_generation=p.installation_generation AND i.deactivated_at IS NULL)) ORDER BY p.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
 GET DIAGNOSTICS count_offer=ROW_COUNT;
 UPDATE public.purchase_artwork_events SET asset_id=NULL,placement_id=NULL,group_index=NULL,erased_at=at_time WHERE event_id IN (
  SELECT p.event_id FROM public.purchase_artwork_events p WHERE p.erased_at IS NULL AND p.kind='ATTACH' AND (p.expires_at<=at_time OR NOT EXISTS(
   SELECT 1 FROM public.shops s JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
   WHERE s.shop_id=p.shop_id AND s.current_generation=p.installation_generation AND i.deactivated_at IS NULL)) ORDER BY p.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
 GET DIAGNOSTICS count_event=ROW_COUNT;
 RETURN count_design+count_offer+count_event;
END; $$;
DROP FUNCTION public.release_ended_installation_files(integer);
DROP FUNCTION public.retained_order_artwork(text);
DROP VIEW public.retained_order_requests;
DROP VIEW public.order_data_readable;
DROP VIEW public.order_data_ended;
