-- migrate:up
-- The designs and artwork of orders survive an uninstall until the store is erased, and are there again after a
-- reinstall (docs/architecture/shop-erasure-reinstalled-shops.md, "Order data between uninstall and erasure").
-- Two views decide it for every reader and every deletion. Both are derived from recorded facts only, so a restored
-- backup reaches the same answer. Nothing outside these views may test an installation's end for order data.
--
-- Images before this migration keep today's rule: they read only the current installation's designs, and their
-- artwork inspector still deletes every file of an ended installation.

-- When each ended installation was uninstalled: the earliest time that is known. An installation can end long after
-- Shopify reported it, when the worker was behind. Only the installation's own private callback counts: a generic one
-- does not say which installation it is about, and a wrong early time would delete data too soon.
CREATE VIEW public.installation_uninstalls AS
 SELECT g.shop_id, g.generation, g.activated_at, least(g.deactivated_at, (SELECT min(m.collected_at)
   FROM public.uninstall_destinations d JOIN public.uninstall_delivery_authority a USING (capability_digest)
   JOIN public.inbox_messages m ON m.id = a.inbox_id
   WHERE d.shop_id = g.shop_id AND d.installation_generation = g.generation)) AS uninstalled_at
 FROM public.installation_generations g WHERE g.deactivated_at IS NOT NULL;
CREATE INDEX uninstall_destinations_installation ON public.uninstall_destinations (shop_id, installation_generation);
CREATE INDEX uninstall_delivery_authority_destination ON public.uninstall_delivery_authority (capability_digest);
CREATE INDEX customer_privacy_receipts_shop_erasure ON public.customer_privacy_receipts (shop_id)
 WHERE operation IN ('SHOP_ERASURE_STAGED', 'SHOP_ERASURE_BLOCKED');

-- May be deleted: the order data of these installations must be erased. An installation ended for order data when
--   * it is being erased (a shop erasure fence); or
--   * it was uninstalled and Shopify asked to erase the store since, whatever the erasure still waits for. A request
--     from up to 5 minutes before the uninstall counts under the condition of shop_redact_follows_uninstall(): each
--     installation up to this one had its generic uninstall by then. (Not that function: a view calls it with the
--     rights of its reader.) A first installation can only be erased by a request of its own, so any request since
--     it started counts, as in recover_uninstall_privacy(); or
--   * the store then stayed uninstalled for the limit below, now or before a later reinstall. Shopify sends its
--     request after 48 hours; the third day covers a late delivery. This is the only place that sets the limit.
CREATE VIEW public.order_data_ended AS
 SELECT g.shop_id, g.generation AS installation_generation
 FROM public.installation_generations g
 WHERE EXISTS (SELECT 1 FROM public.shop_privacy_fences f
     WHERE f.shop_id = g.shop_id AND f.installation_generation = g.generation)
   OR EXISTS (SELECT 1 FROM public.installation_uninstalls u WHERE u.shop_id = g.shop_id AND u.generation = g.generation AND (
     EXISTS (SELECT 1 FROM public.customer_privacy_receipts r JOIN public.inbox_messages m ON m.id = r.inbox_id
       WHERE r.shop_id = u.shop_id AND r.operation IN ('SHOP_ERASURE_STAGED', 'SHOP_ERASURE_BLOCKED')
         AND (m.collected_at >= u.uninstalled_at
           OR (u.generation = 1 AND m.collected_at >= u.activated_at)
           OR (m.collected_at >= u.uninstalled_at - interval '5 minutes' AND NOT EXISTS (
             SELECT 1 FROM public.installation_generations i WHERE i.shop_id = u.shop_id AND i.generation <= u.generation
               AND NOT EXISTS (SELECT 1 FROM public.generic_uninstall_scopes c JOIN public.inbox_messages e ON e.id = c.inbox_id
                 WHERE c.shop_id = i.shop_id AND c.generation_ceiling = i.generation AND e.source = 'shopify'
                   AND e.retention_class = 'shopify-webhook' AND e.installation_generation IS NULL
                   AND e.collected_at BETWEEN i.activated_at AND m.collected_at)))))
     OR EXISTS (SELECT 1 FROM public.installation_uninstalls h
       WHERE h.shop_id = u.shop_id AND h.generation >= u.generation
         AND h.uninstalled_at + interval '72 hours' <= coalesce(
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
REVOKE ALL ON public.installation_uninstalls, public.order_data_ended, public.order_data_readable FROM PUBLIC;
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

-- Whether a stored design or attachment of the shop still uses this file (artwork) or published revision (its product
-- photos). Stored designs are those of orders, and accepted offers whose order may not be recorded yet. Each lookup
-- is one probe per index, whatever the shop stores; the expressions must match the indexes.
CREATE INDEX purchase_design_uses ON public.purchase_design_payloads USING gin ((
  jsonb_path_query_array(payload, '$.request.groups[*].group.design.placements[*].artwork.revisionId')
  || jsonb_path_query_array(payload, '$.request.groups[*].group.configRevisionId'))) WHERE payload IS NOT NULL;
CREATE INDEX purchase_offer_uses ON public.purchase_offer_payloads USING gin ((
  jsonb_path_query_array(payload, '$.groups[*].group.design.placements[*].artwork.revisionId')
  || jsonb_path_query_array(payload, '$.groups[*].group.configRevisionId'))) WHERE payload IS NOT NULL;
CREATE INDEX purchase_artwork_uses ON public.purchase_artwork_events ((asset_id::text)) WHERE asset_id IS NOT NULL;
CREATE FUNCTION public.order_data_uses(p_shop text, p_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS (SELECT 1 FROM public.purchase_design_payloads WHERE shop_id = p_shop AND payload IS NOT NULL AND (
   jsonb_path_query_array(payload, '$.request.groups[*].group.design.placements[*].artwork.revisionId')
   || jsonb_path_query_array(payload, '$.request.groups[*].group.configRevisionId')) ? p_id)
  OR EXISTS (SELECT 1 FROM public.purchase_offer_payloads WHERE shop_id = p_shop AND payload IS NOT NULL AND (
   jsonb_path_query_array(payload, '$.groups[*].group.design.placements[*].artwork.revisionId')
   || jsonb_path_query_array(payload, '$.groups[*].group.configRevisionId')) ? p_id)
  OR EXISTS (SELECT 1 FROM public.purchase_artwork_events WHERE shop_id = p_shop AND asset_id::text = p_id)
$$;
REVOKE ALL ON FUNCTION public.order_data_uses(text, text) FROM PUBLIC;

-- Files of an uninstalled installation go as soon as no stored design or attachment uses them: at the uninstall for
-- everything that was never bought, otherwise after its order data was erased. This marks them; the inspector then
-- deletes the objects. Customer links of an uninstalled installation go too.
-- It runs apart from the erasure of designs, which must never wait for it. Each call looks at p_limit files at most
-- and returns whether files are left to look at. A walk goes through the files of one installation in order of their
-- ID; files_checked_through is where it stopped, NULL when it is done. A new walk is due when designs or attachments
-- of the installation were erased since the last one began, or the erasure of the shop: that deletes the rows which
-- say so. The minute covers an erasure that committed during the walk.
-- A later installation can replace artwork on an earlier installation's order. Such a file belongs to the later
-- installation, but goes with the order. It is a merchant's file that is kept longer than the 7 days of an upload,
-- which only an attachment does (retain_purchased_attachment), and nothing uses it any more. An attachment in the
-- last days of a design is not kept longer; its file goes at its own expiry.
ALTER TABLE public.installation_generations ADD COLUMN files_checked_at timestamptz,
 ADD COLUMN files_checked_through uuid;
CREATE INDEX purchase_design_installation ON public.purchase_design_payloads (shop_id, installation_generation, erased_at);
CREATE INDEX purchase_offer_installation ON public.purchase_offer_payloads (shop_id, installation_generation, erased_at);
CREATE INDEX purchase_artwork_installation ON public.purchase_artwork_events (shop_id, installation_generation, erased_at);
CREATE INDEX artwork_installation_files ON public.artwork_assets (shop_id, installation_generation, asset_id)
 WHERE state NOT IN ('DELETING', 'DELETED');
CREATE INDEX artwork_attached_files ON public.artwork_assets (shop_id, asset_id)
 WHERE owner_kind = 'merchant' AND expires_at - collected_at > interval '7 days' AND state NOT IN ('DELETING', 'DELETED');
CREATE INDEX merchant_preview_installation_files ON public.merchant_preview_assets (shop_id, installation_generation, asset_id)
 WHERE state IN ('PREPARING', 'USABLE');
CREATE FUNCTION public.release_ended_installation_files(p_limit integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE due record; walk public.installation_generations%ROWTYPE; files uuid[]; budget integer := p_limit; visited integer := 0;
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid file release budget'; END IF;
 DELETE FROM public.customer_artwork_notifications c USING public.installation_generations i
  WHERE i.shop_id = c.shop_id AND i.generation = c.installation_generation AND i.deactivated_at IS NOT NULL;
 DELETE FROM public.customer_artwork_submissions c USING public.customer_artwork_grants g, public.installation_generations i
  WHERE g.capability_hash = c.capability_hash AND i.shop_id = g.shop_id AND i.generation = g.installation_generation
   AND i.deactivated_at IS NOT NULL;
 DELETE FROM public.customer_artwork_grants g USING public.installation_generations i
  WHERE i.shop_id = g.shop_id AND i.generation = g.installation_generation AND i.deactivated_at IS NOT NULL;
 FOR due IN
  SELECT i.shop_id, i.generation FROM public.installation_generations i WHERE i.deactivated_at IS NOT NULL AND (
    i.files_checked_at IS NULL OR i.files_checked_through IS NOT NULL
    OR EXISTS (SELECT 1 FROM public.shop_privacy_fences e WHERE e.shop_id = i.shop_id
      AND e.installation_generation = i.generation AND e.created_at > i.files_checked_at - interval '1 minute')
    OR EXISTS (SELECT 1 FROM public.purchase_design_payloads e WHERE e.shop_id = i.shop_id
      AND e.installation_generation = i.generation AND e.erased_at > i.files_checked_at - interval '1 minute')
    OR EXISTS (SELECT 1 FROM public.purchase_offer_payloads e WHERE e.shop_id = i.shop_id
      AND e.installation_generation = i.generation AND e.erased_at > i.files_checked_at - interval '1 minute')
    OR EXISTS (SELECT 1 FROM public.purchase_artwork_events e WHERE e.shop_id = i.shop_id
      AND e.installation_generation = i.generation AND e.erased_at > i.files_checked_at - interval '1 minute'))
  ORDER BY i.files_checked_at NULLS FIRST LIMIT p_limit
 LOOP
  EXIT WHEN budget < 1;
  visited := visited + 1;
  -- The shop before its files, as every other writer locks them, and before looking what uses them: an attachment
  -- that is being added now is then either visible below or refused. A shop in use waits for the next call.
  PERFORM 1 FROM public.shops WHERE shop_id = due.shop_id FOR UPDATE SKIP LOCKED;
  CONTINUE WHEN NOT FOUND;
  SELECT * INTO walk FROM public.installation_generations WHERE shop_id = due.shop_id AND generation = due.generation;
  IF walk.files_checked_through IS NULL THEN
   walk.files_checked_at := clock_timestamp();
   walk.files_checked_through := '00000000-0000-0000-0000-000000000000';
  END IF;
  files := ARRAY(SELECT f.asset_id FROM (
    (SELECT a.asset_id FROM public.artwork_assets a WHERE a.shop_id = due.shop_id AND a.installation_generation = due.generation
      AND a.state NOT IN ('DELETING', 'DELETED') AND a.asset_id > walk.files_checked_through ORDER BY a.asset_id LIMIT budget)
    UNION ALL
    (SELECT a.asset_id FROM public.artwork_assets a WHERE a.shop_id = due.shop_id AND a.installation_generation > due.generation
      AND a.owner_kind = 'merchant' AND a.expires_at - a.collected_at > interval '7 days'
      AND a.state NOT IN ('DELETING', 'DELETED') AND a.asset_id > walk.files_checked_through ORDER BY a.asset_id LIMIT budget)
    UNION ALL
    (SELECT a.asset_id FROM public.merchant_preview_assets a WHERE a.shop_id = due.shop_id AND a.installation_generation = due.generation
      AND a.state IN ('PREPARING', 'USABLE') AND a.asset_id > walk.files_checked_through ORDER BY a.asset_id LIMIT budget)
   ) f ORDER BY f.asset_id LIMIT budget);
  UPDATE public.artwork_assets a SET state = 'DELETING', updated_at = clock_timestamp()
   WHERE a.asset_id = ANY (files) AND a.state NOT IN ('DELETING', 'DELETED')
    AND NOT public.order_data_uses(a.shop_id, a.asset_id::text);
  UPDATE public.merchant_preview_assets a SET state = 'RETIRED', updated_at = clock_timestamp()
   WHERE a.asset_id = ANY (files) AND a.state IN ('PREPARING', 'USABLE')
    AND NOT EXISTS (SELECT 1 FROM public.config_revision_preview_assets r
      WHERE r.asset_id = a.asset_id AND public.order_data_uses(a.shop_id, r.revision_id));
  UPDATE public.installation_generations SET files_checked_at = walk.files_checked_at,
    files_checked_through = CASE WHEN cardinality(files) = budget THEN files[budget] END
   WHERE shop_id = due.shop_id AND generation = due.generation;
  budget := budget - cardinality(files);
 END LOOP;
 RETURN budget < 1 OR visited = p_limit;
END $$;
REVOKE ALL ON FUNCTION public.release_ended_installation_files(integer) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT EXECUTE ON FUNCTION public.release_ended_installation_files(integer) TO insignia_queue_consume;
  END IF;
END $$;

-- The same function, with the shared rule instead of "not the current installation". The planner overestimates the view,
-- so with many shops it would compile these small statements for longer than they take.
CREATE OR REPLACE FUNCTION public.cleanup_purchase_payloads(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET jit=off AS $$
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
 RETURN count_design+count_offer+count_event;
END $$;

-- Three functions change in one expression each: a product photo of an ended installation can be retired without
-- having been written just now, and the design of an offer or a data request follows the shared rule.
DO $$
DECLARE change text[]; definition text;
BEGIN
 FOREACH change SLICE 1 IN ARRAY ARRAY[
  ['public.guard_merchant_preview_asset()',
   '(OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')',
   '(OLD.state IN (''PREPARING'',''USABLE'') AND NEW.state=''RETIRED'') OR (OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')'],
  ['public.read_purchase_offer_history(text,bigint,uuid,uuid)',
   'i.deactivated_at IS NULL AND q.installation_generation=p_generation',
   'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=q.shop_id AND d.installation_generation=q.installation_generation)'],
  ['public.export_customer_privacy_order(text,bigint,uuid,uuid,uuid)',
   'p.installation_generation=p_generation',
   'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=p.shop_id AND d.installation_generation=p.installation_generation)']
 ] LOOP
  definition := pg_get_functiondef(change[1]::regprocedure);
  IF strpos(definition, change[2]) = 0 THEN RAISE EXCEPTION 'unexpected definition of %', change[1]; END IF;
  EXECUTE replace(definition, change[2], change[3]);
 END LOOP;
END $$;

-- migrate:down
-- Put the images from before this migration back first. The next cleanup then erases the kept data of every ended
-- installation at once, as before, and their inspector deletes the files.
DO $$
DECLARE change text[]; definition text;
BEGIN
 FOREACH change SLICE 1 IN ARRAY ARRAY[
  ['public.guard_merchant_preview_asset()',
   '(OLD.state IN (''PREPARING'',''USABLE'') AND NEW.state=''RETIRED'') OR (OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')',
   '(OLD.state IN (''USABLE'',''RETIRED'') AND NEW.state=''DELETING'')'],
  ['public.read_purchase_offer_history(text,bigint,uuid,uuid)',
   'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=q.shop_id AND d.installation_generation=q.installation_generation)',
   'i.deactivated_at IS NULL AND q.installation_generation=p_generation'],
  ['public.export_customer_privacy_order(text,bigint,uuid,uuid,uuid)',
   'EXISTS(SELECT 1 FROM public.order_data_readable d WHERE d.shop_id=p.shop_id AND d.installation_generation=p.installation_generation)',
   'p.installation_generation=p_generation']
 ] LOOP
  definition := pg_get_functiondef(change[1]::regprocedure);
  IF strpos(definition, change[2]) = 0 THEN RAISE EXCEPTION 'unexpected definition of %', change[1]; END IF;
  EXECUTE replace(definition, change[2], change[3]);
 END LOOP;
END $$;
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
DROP FUNCTION public.order_data_uses(text, text);
DROP VIEW public.order_data_readable;
DROP VIEW public.order_data_ended;
DROP VIEW public.installation_uninstalls;
ALTER TABLE public.installation_generations DROP COLUMN files_checked_at, DROP COLUMN files_checked_through;
DROP INDEX public.uninstall_destinations_installation, public.uninstall_delivery_authority_destination,
 public.customer_privacy_receipts_shop_erasure, public.purchase_design_uses, public.purchase_offer_uses,
 public.purchase_artwork_uses, public.purchase_design_installation, public.purchase_offer_installation,
 public.purchase_artwork_installation, public.artwork_installation_files, public.artwork_attached_files,
 public.merchant_preview_installation_files;
