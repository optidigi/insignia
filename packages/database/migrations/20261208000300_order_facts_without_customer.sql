-- migrate:up
-- Expired order bytes kept the buyer's customer ID (or email) in obligation
-- facts for 180 days. cleanup_customer_privacy_inboxes erases only receipts
-- that still hold their bytes, so a later customers/redact could not reach
-- those facts. Order facts need only the order ID (discovery closure,
-- 20261117000100) and no customer, so capture stops for non-privacy bodies.
-- Privacy bodies are recognized as process_customer_privacy_inbox does, by
-- orders_requested / orders_to_redact. Existing facts are unchanged (no
-- backfill); the signature, owner, grants and SECURITY DEFINER stay.
-- Body otherwise identical to 20261011000100.
CREATE OR REPLACE FUNCTION public.expire_shopify_webhook_bytes(candidate_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  receipt public.inbox_messages%ROWTYPE;
  body jsonb; fields jsonb:='{}'::jsonb; customer jsonb; values_array jsonb;
  field text; parsed boolean:=true; now_at timestamptz;
BEGIN
  SELECT * INTO receipt FROM public.inbox_messages WHERE id=candidate_id FOR UPDATE;
  now_at:=clock_timestamp();
  IF NOT FOUND OR receipt.source<>'shopify' OR receipt.retention_class<>'shopify-webhook'
    OR receipt.erasure_state='erased' OR NOT coalesce(isfinite(receipt.purge_after) AND receipt.purge_after<=now_at,false)
  THEN RETURN false; END IF;
  IF encode(sha256(receipt.payload),'hex')<>receipt.payload_sha256 THEN
    parsed:=false; fields:='{"payloadIntegrityMismatch":true}'::jsonb;
  END IF;
  BEGIN
    body:=convert_from(receipt.payload,'UTF8')::jsonb;
    IF jsonb_typeof(body)<>'object' THEN parsed:=false; END IF;
  EXCEPTION WHEN invalid_text_representation OR character_not_in_repertoire
    OR numeric_value_out_of_range OR untranslatable_character OR statement_too_complex THEN parsed:=false;
  END;
  IF parsed THEN
    -- Parse IDs in PostgreSQL JSONB, then store exact decimal strings for safe readers.
    FOREACH field IN ARRAY ARRAY['id','shop_id'] LOOP
      IF jsonb_typeof(body->field) IN ('number','string') AND body->>field ~ '^[1-9][0-9]*$'
      THEN fields:=fields||jsonb_build_object(field,body->>field); END IF;
    END LOOP;
    FOREACH field IN ARRAY ARRAY['shop_domain','myshopify_domain'] LOOP
      IF jsonb_typeof(body->field)='string' AND body->>field ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'
      THEN fields:=fields||jsonb_build_object(field,body->>field); END IF;
    END LOOP;
    -- Only a customer privacy body (data request or redact) keeps the
    -- customer it must be fulfilled for. Order and refund bodies keep no
    -- customer: customers/redact matches retained bytes, never these facts.
    IF jsonb_typeof(body->'customer')='object' AND (body ? 'orders_requested' OR body ? 'orders_to_redact') THEN
      customer:=body->'customer';
      IF jsonb_typeof(customer->'id') IN ('number','string') AND customer->>'id' ~ '^[1-9][0-9]*$'
      THEN fields:=fields||jsonb_build_object('customer',jsonb_build_object('id',customer->>'id'));
      ELSIF jsonb_typeof(customer->'email')='string' AND length(customer->>'email') BETWEEN 1 AND 320
      THEN fields:=fields||jsonb_build_object('customer',jsonb_build_object('email',customer->'email'));
      ELSE fields:=fields||'{"unsupportedCustomerIdentity":true}'::jsonb; END IF;
    END IF;
    FOREACH field IN ARRAY ARRAY['orders_requested','orders_to_redact'] LOOP
      IF body ? field THEN
        IF jsonb_typeof(body->field)='array' THEN
          SELECT coalesce(jsonb_agg(to_jsonb(item#>>'{}') ORDER BY ordinal),'[]'::jsonb) INTO values_array
          FROM jsonb_array_elements(body->field) WITH ORDINALITY AS a(item,ordinal)
          WHERE jsonb_typeof(item) IN ('number','string') AND item#>>'{}' ~ '^[1-9][0-9]*$';
          fields:=fields||jsonb_build_object(field,values_array);
          IF jsonb_array_length(values_array)<>jsonb_array_length(body->field)
          THEN fields:=fields||'{"unsupportedOrderIdentity":true}'::jsonb; END IF;
        ELSE fields:=fields||'{"unsupportedOrderIdentity":true}'::jsonb; END IF;
      END IF;
    END LOOP;
    -- Preserve only bounded pseudonymous financial claims needed to triage
    -- mixed obligations. These are unqualified received claims, never accepted
    -- purchase/economic truth. Decimal strings are copied without rounding.
    IF body ? 'currency' THEN
      IF jsonb_typeof(body->'currency')='string' AND body->>'currency' ~ '^[A-Z]{3}$'
      THEN fields:=fields||jsonb_build_object('currency',body->'currency');
      ELSE fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
    END IF;
    IF body ? 'total_price' THEN
      IF jsonb_typeof(body->'total_price')='string' AND length(body->>'total_price')<=40
        AND body->>'total_price' ~ '^[0-9]+(\.[0-9]+)?$'
      THEN fields:=fields||jsonb_build_object('total_price',body->'total_price');
      ELSE fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
    END IF;
    IF body ? 'transaction_ids' THEN
      IF jsonb_typeof(body->'transaction_ids')='array' THEN
        SELECT coalesce(jsonb_agg(to_jsonb(item#>>'{}') ORDER BY ordinal),'[]'::jsonb) INTO values_array
        FROM jsonb_array_elements(body->'transaction_ids') WITH ORDINALITY AS a(item,ordinal)
        WHERE jsonb_typeof(item) IN ('number','string') AND item#>>'{}' ~ '^[1-9][0-9]*$';
        fields:=fields||jsonb_build_object('transaction_ids',values_array);
        IF jsonb_array_length(values_array)<>jsonb_array_length(body->'transaction_ids')
        THEN fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
      ELSE fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
    END IF;
    IF jsonb_typeof(body->'data_request'->'id') IN ('number','string') AND body->'data_request'->>'id' ~ '^[1-9][0-9]*$'
    THEN fields:=fields||jsonb_build_object('data_request',jsonb_build_object('id',body->'data_request'->>'id')); END IF;
  ELSE fields:=fields||'{"unsupportedBody":true}'::jsonb; END IF;
  INSERT INTO public.webhook_obligation_facts(inbox_id,raw_body_sha256,collected_at,fulfill_by,forget_after,captured_fields)
  VALUES(receipt.id,receipt.payload_sha256,receipt.collected_at,receipt.collected_at+interval '30 days',receipt.collected_at+interval '180 days',fields);
  UPDATE public.inbox_messages SET payload=''::bytea,erasure_state='erased',lease_owner=NULL,lease_until=NULL WHERE id=receipt.id;
  UPDATE public.shopify_webhook_deliveries SET queue_cleanup_pending=true WHERE inbox_id=receipt.id;
  RETURN true;
END $$;

-- migrate:down
-- Restores the 20261011000100 body, which captures the customer of every body.
CREATE OR REPLACE FUNCTION public.expire_shopify_webhook_bytes(candidate_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  receipt public.inbox_messages%ROWTYPE;
  body jsonb; fields jsonb:='{}'::jsonb; customer jsonb; values_array jsonb;
  field text; parsed boolean:=true; now_at timestamptz;
BEGIN
  SELECT * INTO receipt FROM public.inbox_messages WHERE id=candidate_id FOR UPDATE;
  now_at:=clock_timestamp();
  IF NOT FOUND OR receipt.source<>'shopify' OR receipt.retention_class<>'shopify-webhook'
    OR receipt.erasure_state='erased' OR NOT coalesce(isfinite(receipt.purge_after) AND receipt.purge_after<=now_at,false)
  THEN RETURN false; END IF;
  IF encode(sha256(receipt.payload),'hex')<>receipt.payload_sha256 THEN
    parsed:=false; fields:='{"payloadIntegrityMismatch":true}'::jsonb;
  END IF;
  BEGIN
    body:=convert_from(receipt.payload,'UTF8')::jsonb;
    IF jsonb_typeof(body)<>'object' THEN parsed:=false; END IF;
  EXCEPTION WHEN invalid_text_representation OR character_not_in_repertoire
    OR numeric_value_out_of_range OR untranslatable_character OR statement_too_complex THEN parsed:=false;
  END;
  IF parsed THEN
    -- Parse IDs in PostgreSQL JSONB, then store exact decimal strings for safe readers.
    FOREACH field IN ARRAY ARRAY['id','shop_id'] LOOP
      IF jsonb_typeof(body->field) IN ('number','string') AND body->>field ~ '^[1-9][0-9]*$'
      THEN fields:=fields||jsonb_build_object(field,body->>field); END IF;
    END LOOP;
    FOREACH field IN ARRAY ARRAY['shop_domain','myshopify_domain'] LOOP
      IF jsonb_typeof(body->field)='string' AND body->>field ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'
      THEN fields:=fields||jsonb_build_object(field,body->>field); END IF;
    END LOOP;
    IF jsonb_typeof(body->'customer')='object' THEN
      customer:=body->'customer';
      IF jsonb_typeof(customer->'id') IN ('number','string') AND customer->>'id' ~ '^[1-9][0-9]*$'
      THEN fields:=fields||jsonb_build_object('customer',jsonb_build_object('id',customer->>'id'));
      ELSIF jsonb_typeof(customer->'email')='string' AND length(customer->>'email') BETWEEN 1 AND 320
      THEN fields:=fields||jsonb_build_object('customer',jsonb_build_object('email',customer->'email'));
      ELSE fields:=fields||'{"unsupportedCustomerIdentity":true}'::jsonb; END IF;
    END IF;
    FOREACH field IN ARRAY ARRAY['orders_requested','orders_to_redact'] LOOP
      IF body ? field THEN
        IF jsonb_typeof(body->field)='array' THEN
          SELECT coalesce(jsonb_agg(to_jsonb(item#>>'{}') ORDER BY ordinal),'[]'::jsonb) INTO values_array
          FROM jsonb_array_elements(body->field) WITH ORDINALITY AS a(item,ordinal)
          WHERE jsonb_typeof(item) IN ('number','string') AND item#>>'{}' ~ '^[1-9][0-9]*$';
          fields:=fields||jsonb_build_object(field,values_array);
          IF jsonb_array_length(values_array)<>jsonb_array_length(body->field)
          THEN fields:=fields||'{"unsupportedOrderIdentity":true}'::jsonb; END IF;
        ELSE fields:=fields||'{"unsupportedOrderIdentity":true}'::jsonb; END IF;
      END IF;
    END LOOP;
    -- Preserve only bounded pseudonymous financial claims needed to triage
    -- mixed obligations. These are unqualified received claims, never accepted
    -- purchase/economic truth. Decimal strings are copied without rounding.
    IF body ? 'currency' THEN
      IF jsonb_typeof(body->'currency')='string' AND body->>'currency' ~ '^[A-Z]{3}$'
      THEN fields:=fields||jsonb_build_object('currency',body->'currency');
      ELSE fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
    END IF;
    IF body ? 'total_price' THEN
      IF jsonb_typeof(body->'total_price')='string' AND length(body->>'total_price')<=40
        AND body->>'total_price' ~ '^[0-9]+(\.[0-9]+)?$'
      THEN fields:=fields||jsonb_build_object('total_price',body->'total_price');
      ELSE fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
    END IF;
    IF body ? 'transaction_ids' THEN
      IF jsonb_typeof(body->'transaction_ids')='array' THEN
        SELECT coalesce(jsonb_agg(to_jsonb(item#>>'{}') ORDER BY ordinal),'[]'::jsonb) INTO values_array
        FROM jsonb_array_elements(body->'transaction_ids') WITH ORDINALITY AS a(item,ordinal)
        WHERE jsonb_typeof(item) IN ('number','string') AND item#>>'{}' ~ '^[1-9][0-9]*$';
        fields:=fields||jsonb_build_object('transaction_ids',values_array);
        IF jsonb_array_length(values_array)<>jsonb_array_length(body->'transaction_ids')
        THEN fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
      ELSE fields:=fields||'{"unsupportedFinancialClaim":true}'::jsonb; END IF;
    END IF;
    IF jsonb_typeof(body->'data_request'->'id') IN ('number','string') AND body->'data_request'->>'id' ~ '^[1-9][0-9]*$'
    THEN fields:=fields||jsonb_build_object('data_request',jsonb_build_object('id',body->'data_request'->>'id')); END IF;
  ELSE fields:=fields||'{"unsupportedBody":true}'::jsonb; END IF;
  INSERT INTO public.webhook_obligation_facts(inbox_id,raw_body_sha256,collected_at,fulfill_by,forget_after,captured_fields)
  VALUES(receipt.id,receipt.payload_sha256,receipt.collected_at,receipt.collected_at+interval '30 days',receipt.collected_at+interval '180 days',fields);
  UPDATE public.inbox_messages SET payload=''::bytea,erasure_state='erased',lease_owner=NULL,lease_until=NULL WHERE id=receipt.id;
  UPDATE public.shopify_webhook_deliveries SET queue_cleanup_pending=true WHERE inbox_id=receipt.id;
  RETURN true;
END $$;
