-- migrate:up
-- An operator resolution may also record that Shopify answered "no such product": a hold on a deleted product
-- has no original state left to observe. Every other outcome keeps its exact earlier rule, which the new CASE
-- carries unchanged in its ELSE. No image before this migration writes the new outcome.
DO $up$
DECLARE earlier text;
BEGIN
 SELECT pg_get_expr(conbin,conrelid) INTO STRICT earlier FROM pg_constraint
  WHERE conrelid='public.m5_availability_resolutions'::regclass AND conname='m5_014_resolution_version';
 ALTER TABLE public.m5_availability_resolutions DROP CONSTRAINT m5_014_resolution_version;
 EXECUTE format($check$ALTER TABLE public.m5_availability_resolutions ADD CONSTRAINT m5_014_resolution_version CHECK (
  CASE WHEN resolution->>'outcome'='PRODUCT_DELETED_OBSERVED' THEN COALESCE(
   resolution->>'version'='m5-availability-resolution-v3' AND resolution->>'shopId'=shop_id
   AND resolution->>'configId'=config_id AND resolution->>'operationId'=operation_id AND resolution->>'commandKey'=command_key
   AND resolution#>>'{currentScope,shopId}'=shop_id AND public.m5_v3_hold(resolution->'originalHold')
   AND resolution#>>'{originalHold,operationId}'=operation_id AND resolution#>>'{originalHold,before,scope,shopId}'=shop_id
   AND resolution#>>'{currentScope,shopifyShopId}'=resolution#>>'{originalHold,before,scope,shopifyShopId}'
   AND resolution#>>'{currentScope,appClientId}'=resolution#>>'{originalHold,before,scope,appClientId}'
   AND public.m5_v3_keys(resolution->'observed',ARRAY['version','scope','productId','observedAt'])
   AND resolution#>>'{observed,version}'='m5-product-absence-v1'
   AND resolution#>'{observed,scope}'=resolution->'currentScope'
   AND resolution#>>'{observed,productId}'=resolution#>>'{originalHold,before,productId}'
   AND (resolution->'reviewedObservation')-'observedAt'=(resolution->'observed')-'observedAt'
   AND resolution#>>'{decision,version}'='m5-availability-recovery-decision-v3'
   AND resolution#>>'{decision,outstandingWrites}'='SETTLED_BY_TRUSTED_OPERATOR'
   AND resolution#>>'{decision,shopId}'=shop_id AND resolution#>>'{decision,configId}'=config_id
   AND resolution#>>'{decision,operationId}'=operation_id AND resolution#>>'{decision,commandKey}'=command_key,false)
  ELSE %s END)$check$,earlier);
END $up$;

-- migrate:down
DO $down$
DECLARE earlier text;
BEGIN
 IF EXISTS(SELECT FROM public.m5_availability_resolutions WHERE resolution->>'outcome'='PRODUCT_DELETED_OBSERVED') THEN
  RAISE EXCEPTION 'deleted product resolutions exist; down migration denied';
 END IF;
 SELECT substring(pg_get_expr(conbin,conrelid) from '^\s*CASE.*\sELSE\s(.*)\sEND$') INTO STRICT earlier FROM pg_constraint
  WHERE conrelid='public.m5_availability_resolutions'::regclass AND conname='m5_014_resolution_version';
 IF earlier IS NULL THEN RAISE EXCEPTION 'unexpected resolution constraint'; END IF;
 ALTER TABLE public.m5_availability_resolutions DROP CONSTRAINT m5_014_resolution_version;
 EXECUTE format('ALTER TABLE public.m5_availability_resolutions ADD CONSTRAINT m5_014_resolution_version CHECK (%s)',earlier);
END $down$;
