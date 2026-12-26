-- migrate:up
-- Spec §10.4: a design that was added to a cart is kept, with its artwork, for 90 days after that instead of 72 hours.
-- Staff can approve a company's draft order weeks later, and the order needs its design then (#1428). An order
-- recorded on the last of those days still gets the six months from collection, so about three months to make it.
-- Only this number changes: the six-month maximum, the 7 days of an upload that never reached a cart, the guards and
-- every erasure stay as they are.
CREATE OR REPLACE FUNCTION public.retain_accepted_offer(p_shop text,p_generation bigint,p_quote uuid,p_accepted timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE at_time timestamptz:=clock_timestamp(); grace timestamptz:=p_accepted+interval '90 days'; offer jsonb; changed integer:=0; n integer;
BEGIN
 IF grace IS NULL OR grace<=at_time THEN RETURN 0; END IF;
 UPDATE public.purchase_offer_payloads SET expires_at=least(grace,public.purchased_retention_deadline(collected_at))
  WHERE shop_id=p_shop AND installation_generation=p_generation AND quote_id=p_quote AND erased_at IS NULL
   AND expires_at>at_time AND expires_at<least(grace,public.purchased_retention_deadline(collected_at));
 GET DIAGNOSTICS n=ROW_COUNT; changed:=changed+n;
 SELECT p.payload INTO offer FROM public.purchase_offer_payloads p
  WHERE p.shop_id=p_shop AND p.installation_generation=p_generation AND p.quote_id=p_quote AND p.erased_at IS NULL AND p.expires_at>at_time;
 IF offer IS NULL THEN RETURN changed; END IF;
 UPDATE public.artwork_assets a SET expires_at=least(grace,public.purchased_retention_deadline(a.collected_at)),updated_at=at_time
  WHERE a.shop_id=p_shop AND a.state='USABLE' AND a.expires_at>at_time
   AND a.expires_at<least(grace,public.purchased_retention_deadline(a.collected_at))
   AND a.asset_id IN (SELECT r.asset_id FROM public.customer_privacy_payload_assets(offer) r);
 GET DIAGNOSTICS n=ROW_COUNT; changed:=changed+n;
 RETURN changed;
END $$;

-- Designs in a cart that are still there get the same 90 days from their acceptance.
DO $$ DECLARE item record; BEGIN
 FOR item IN SELECT p.shop_id,p.installation_generation,p.quote_id,q.accepted_at FROM public.purchase_offer_payloads p
  JOIN public.accepted_quotes q USING(shop_id,installation_generation,quote_id)
  WHERE p.erased_at IS NULL AND p.expires_at>clock_timestamp() ORDER BY p.quote_id LOOP
  PERFORM public.retain_accepted_offer(item.shop_id,item.installation_generation,item.quote_id,item.accepted_at);
 END LOOP;
END $$;

-- migrate:down
-- Deadlines that were already extended stay; every image can read them.
CREATE OR REPLACE FUNCTION public.retain_accepted_offer(p_shop text,p_generation bigint,p_quote uuid,p_accepted timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE at_time timestamptz:=clock_timestamp(); grace timestamptz:=p_accepted+interval '72 hours'; offer jsonb; changed integer:=0; n integer;
BEGIN
 IF grace IS NULL OR grace<=at_time THEN RETURN 0; END IF;
 UPDATE public.purchase_offer_payloads SET expires_at=least(grace,public.purchased_retention_deadline(collected_at))
  WHERE shop_id=p_shop AND installation_generation=p_generation AND quote_id=p_quote AND erased_at IS NULL
   AND expires_at>at_time AND expires_at<least(grace,public.purchased_retention_deadline(collected_at));
 GET DIAGNOSTICS n=ROW_COUNT; changed:=changed+n;
 SELECT p.payload INTO offer FROM public.purchase_offer_payloads p
  WHERE p.shop_id=p_shop AND p.installation_generation=p_generation AND p.quote_id=p_quote AND p.erased_at IS NULL AND p.expires_at>at_time;
 IF offer IS NULL THEN RETURN changed; END IF;
 UPDATE public.artwork_assets a SET expires_at=least(grace,public.purchased_retention_deadline(a.collected_at)),updated_at=at_time
  WHERE a.shop_id=p_shop AND a.state='USABLE' AND a.expires_at>at_time
   AND a.expires_at<least(grace,public.purchased_retention_deadline(a.collected_at))
   AND a.asset_id IN (SELECT r.asset_id FROM public.customer_privacy_payload_assets(offer) r);
 GET DIAGNOSTICS n=ROW_COUNT; changed:=changed+n;
 RETURN changed;
END $$;
