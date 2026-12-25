-- migrate:up
-- Publishing no longer changes a product's status (docs/architecture/publication-flow.md), so everything that recorded,
-- checked, restored or released a publish hold goes. m4_publication_progress is the only record of a publish's steps.
-- The roles insignia_publication_hold and insignia_publication_operator belong to the whole cluster; the runbook's
-- rollback table says how to drop them.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.m5_activation_state
    WHERE hold IS NOT NULL AND kind NOT IN ('RESTORED', 'RESOLVED', 'ABANDON_RESTORED')) THEN
    RAISE EXCEPTION 'A product is still held by a publish: restore its status first';
  END IF;
END $$;

DROP VIEW public.m5_operator_holds;
DROP TRIGGER m4_publication_progress_abandonment_guard ON public.m4_publication_progress;
DROP TRIGGER m5_evidence_v3_product_guard ON public.m5_activation_evidence;
DROP TRIGGER publication_availability_marker_guard ON public.publication_operations;
DROP TRIGGER publication_operations_abandonment_guard ON public.publication_operations;
DROP TRIGGER publication_operations_transition_guard ON public.publication_operations;
DROP TABLE public.m5_activation_state, public.m5_availability_resolutions, public.m5_publication_abandonment_audit, public.m5_restoration_no_dispatch_consumptions;

ALTER TABLE public.publication_operations DROP COLUMN availability_resolved_at;
CREATE TRIGGER publication_operations_transition_guard BEFORE UPDATE ON public.publication_operations
  FOR EACH ROW EXECUTE FUNCTION public.enforce_publication_transition();

ALTER TABLE public.m4_publication_progress
  DROP COLUMN prior_mode,
  DROP COLUMN retry_count,
  DROP CONSTRAINT m4_publication_progress_phase_check,
  ADD CONSTRAINT m4_publication_progress_phase_check CHECK (phase IN ('prepared', 'shop-config-written',
    'pending-written', 'policy-written', 'ready-written', 'activation-pending', 'conflict', 'active'));
CREATE OR REPLACE FUNCTION public.enforce_m4_publication_progress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.shop_id, NEW.config_id, NEW.operation_id, NEW.mode,
      NEW.prior_registration_digest, NEW.prior_policy_digest, NEW.prior_public_config_digest)
     IS DISTINCT FROM
     (OLD.shop_id, OLD.config_id, OLD.operation_id, OLD.mode,
      OLD.prior_registration_digest, OLD.prior_policy_digest, OLD.prior_public_config_digest) THEN
    RAISE EXCEPTION 'publication progress identity and prior state are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'publication progress version must advance by one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.phase IN ('conflict', 'active') AND NEW.phase <> OLD.phase THEN
    RAISE EXCEPTION 'terminal publication progress cannot advance'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.phase <> OLD.phase AND NEW.phase <> 'conflict' AND NOT (
    (OLD.phase = 'prepared' AND NEW.phase = 'shop-config-written') OR
    (OLD.phase = 'shop-config-written' AND NEW.phase = 'pending-written') OR
    (OLD.phase = 'pending-written' AND NEW.phase = 'policy-written') OR
    (OLD.phase = 'policy-written' AND NEW.phase = 'ready-written') OR
    (OLD.phase = 'ready-written' AND NEW.phase = 'activation-pending') OR
    (OLD.phase = 'activation-pending' AND NEW.phase = 'active')
  ) THEN
    RAISE EXCEPTION 'invalid publication progress transition' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION public.enforce_m5_activation_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.phase = 'active' AND OLD.phase <> 'active' AND NOT EXISTS (
    SELECT 1 FROM m5_activation_evidence e JOIN publication_operations o USING (shop_id, config_id, operation_id)
    JOIN installation_generations i ON i.shop_id=o.shop_id AND i.generation=o.installation_generation
    JOIN product_configs c ON c.shop_id=o.shop_id AND c.config_id=o.config_id
    WHERE e.shop_id=NEW.shop_id AND e.config_id=NEW.config_id AND e.operation_id=NEW.operation_id
      AND e.evidence_digest=NEW.activation_evidence AND e.revision_id=o.revision_id
      AND e.operation_sequence=o.operation_sequence AND e.operation_sequence=c.publication_sequence
      AND e.installation_generation=o.installation_generation AND e.authorization_generation=i.authorization_generation
      AND e.authorization_epoch=i.authorization_epoch
  ) THEN RAISE EXCEPTION 'M5 activation evidence binding missing' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END;
$$;

-- Images before this one call it too. Only the newest publish or take-off can be live.
CREATE OR REPLACE FUNCTION public.publication_is_live(p_shop_id text, p_config_id text, p_effective bigint, p_latest bigint)
  RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_effective = p_latest $$;

-- Evidence of earlier publishes keeps the hold it recorded; new evidence has none.
ALTER TABLE public.m5_activation_evidence
  DROP CONSTRAINT m5_014_evidence_v2_audit,
  DROP CONSTRAINT m5_014_evidence_v2_hold,
  DROP CONSTRAINT m5_017_evidence_v3_hold,
  DROP CONSTRAINT m5_activation_evidence_evidence_check1,
  ADD CONSTRAINT m5_activation_evidence_evidence_check1 CHECK (
    COALESCE(evidence->>'revisionHash' ~ '^[a-f0-9]{64}$', false)
    AND COALESCE(evidence->>'desiredProjectionDigest' ~ '^[a-f0-9]{64}$', false)
    AND evidence->>'observedProjectionDigest' IS NOT DISTINCT FROM evidence->>'desiredProjectionDigest'
    AND COALESCE(evidence->>'artifactEvidenceDigest' ~ '^[a-f0-9]{64}$', false)
    AND COALESCE(evidence->>'functionObservationDigest' ~ '^[a-f0-9]{64}$', false)
    AND COALESCE(length(evidence->>'artifactEvidenceRef') > 0, false)
    AND COALESCE(jsonb_typeof(evidence->'functionObservation') = 'object', false)
    AND COALESCE(length(evidence->>'createdAt') > 0 AND length(evidence->>'projectionObservedAt') > 0, false)
  );

DROP FUNCTION
  public.enforce_activation_abandonment(),
  public.enforce_activation_state(),
  public.enforce_activation_state_before_abandonment(),
  public.enforce_activation_v2_audit(),
  public.enforce_activation_v3_audit(),
  public.enforce_activation_v3_audit_before_abandonment(),
  public.enforce_activation_v3_audit_before_no_dispatch(),
  public.enforce_availability_resolution_marker(),
  public.enforce_availability_resolution_marker_before_abandonment(),
  public.enforce_m4_publication_progress_before_abandonment(),
  public.enforce_operator_abandonment_claim(),
  public.enforce_publication_abandonment_freeze(),
  public.enforce_v3_product_binding(),
  public.guard_publication_abandonment_audit(),
  public.guard_restoration_no_dispatch_audit(),
  public.m5_operator_claim_abandoned_hold(text, text, text, bigint, text, text),
  public.m5_v3_ack(jsonb, jsonb, text),
  public.m5_v3_ack_qualified(jsonb),
  public.m5_v3_digest(jsonb),
  public.m5_v3_facts(jsonb),
  public.m5_v3_held(jsonb, jsonb),
  public.m5_v3_hold(jsonb),
  public.m5_v3_hold_before_abandonment(jsonb),
  public.m5_v3_hold_before_no_dispatch(jsonb),
  public.m5_v3_ids(jsonb, integer),
  public.m5_v3_json(jsonb),
  public.m5_v3_keys(jsonb, text[], text[]),
  public.m5_v3_mismatch(jsonb, jsonb),
  public.m5_v3_same(jsonb, jsonb, jsonb),
  public.m5_v3_snapshot(jsonb),
  public.valid_availability_v2_audit(jsonb);

DO $do$
DECLARE definition text := pg_get_functiondef('public.finalize_shop_privacy_generation(text,bigint,integer)'::regprocedure);
  before text := $x$   ('m5_activation_state', 'operation', 'true'),
   ('m5_activation_evidence', 'exact', 'true'),
   ('m5_availability_resolutions', 'operation', 'true'),
   ('m5_publication_abandonment_audit', 'operation', 'true'),
$x$;
BEGIN
  IF position(before IN definition) = 0 THEN RAISE EXCEPTION 'Unexpected shop erasure function'; END IF;
  EXECUTE replace(definition, before, $x$   ('m5_activation_evidence', 'exact', 'true'),
$x$);
END $do$;

-- For the production monitor: publishes and take-offs that are not live yet, with the time of their last step. Until
-- one is live, shoppers may not be able to buy the product. Identifiers only.
CREATE VIEW public.unfinished_publications WITH (security_barrier=true) AS
 SELECT o.shop_id, o.config_id, o.operation_id, p.updated_at
 FROM public.publication_operations o
 JOIN public.m4_publication_progress p USING (shop_id, config_id, operation_id)
 JOIN public.product_configs c ON c.shop_id=o.shop_id AND c.config_id=o.config_id
   AND c.publication_sequence=o.operation_sequence
 JOIN public.shops s ON s.shop_id=o.shop_id AND s.current_generation=o.installation_generation
 JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
   AND i.deactivated_at IS NULL
 WHERE p.phase<>'active';
REVOKE ALL ON public.unfinished_publications FROM PUBLIC;

-- Same grants as deployment/alerts/monitor-grants.sql and scripts/worker/queue-roles.sql.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    GRANT SELECT ON public.unfinished_publications TO insignia_monitor;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    REVOKE UPDATE(phase, version) ON public.m4_publication_progress FROM insignia_queue_consume;
    REVOKE UPDATE(status, failed_at, failure_class) ON public.publication_operations FROM insignia_queue_consume;
    REVOKE DELETE ON public.m5_current_publication_pointer FROM insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
-- Gives the previous image its structure back, with every finished publish as it recorded them. Evidence written without
-- a hold stays, so its two hold checks come back for new rows only (NOT VALID).
SET LOCAL check_function_bodies = false;
DROP VIEW public.unfinished_publications;

CREATE FUNCTION public.enforce_activation_abandonment() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE original jsonb:=OLD.hold; phase text; status text; sequence bigint; generation bigint;
 current_sequence bigint; current_generation bigint; inactive boolean;
BEGIN
 IF NEW.kind='ABANDON_CLAIMED' THEN
  IF NOT coalesce(OLD.kind IN ('HELD','OPERATOR_HOLD') AND OLD.evidence_digest IS NULL AND OLD.resolution_digest IS NULL
    AND original->>'version'='m5-availability-hold-v3' AND original->>'operationId'=NEW.operation_id
    AND jsonb_typeof(original->'held')='object' AND original#>>'{held,state}'='unavailable'
    AND NOT original ?| ARRAY['restorationClaim','restorationReceipt','abandonmentClaim']
    AND (original ? 'acquisitionAcknowledgement' OR original#>>'{before,state}'='unavailable')
    AND NEW.hold-'abandonmentClaim'-'restorationClaim'=original
    AND NEW.hold->'restorationClaim'=jsonb_build_object('version','m5-availability-restoration-claim-v3',
     'operationId',NEW.operation_id,'scope',original#>'{before,scope}','productId',original#>>'{before,productId}',
     'restoreReserved',true,'compensationReserved',true)
    AND NEW.hold#>>'{abandonmentClaim,authority}'=CASE OLD.kind WHEN 'HELD' THEN 'PROVED_NOT_DISPATCHED' ELSE 'SETTLED_BY_TRUSTED_OPERATOR' END,false)
  THEN RAISE EXCEPTION 'abandonment claim requires an owned v3 hold without restoration' USING ERRCODE='check_violation'; END IF;
  SELECT p.phase INTO phase FROM public.m4_publication_progress p
   WHERE p.shop_id=NEW.shop_id AND p.config_id=NEW.config_id AND p.operation_id=NEW.operation_id FOR SHARE;
  IF phase IS DISTINCT FROM 'prepared' THEN
   RAISE EXCEPTION 'abandonment claim requires committed phase prepared' USING ERRCODE='check_violation';
  END IF;
  SELECT o.status, o.operation_sequence, o.installation_generation INTO status, sequence, generation
   FROM public.publication_operations o
   WHERE o.shop_id=NEW.shop_id AND o.config_id=NEW.config_id AND o.operation_id=NEW.operation_id FOR SHARE;
  SELECT c.publication_sequence, s.current_generation, i.deactivated_at IS NOT NULL
   INTO current_sequence, current_generation, inactive
   FROM public.product_configs c JOIN public.shops s ON s.shop_id=c.shop_id
   JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
   WHERE c.shop_id=NEW.shop_id AND c.config_id=NEW.config_id;
  IF NOT coalesce(status='requested' AND sequence=current_sequence AND generation=current_generation AND NOT inactive,false) THEN
   RAISE EXCEPTION 'abandonment claim requires the current requested operation of the active installation' USING ERRCODE='check_violation';
  END IF;
 ELSIF NEW.kind='ABANDON_RESTORED' THEN
  IF NOT coalesce(OLD.kind='ABANDON_CLAIMED' AND NEW.hold=OLD.hold
    AND NEW.hold#>>'{restorationReceipt,kind}'='RESTORED'
    AND public.m5_v3_same(NEW.hold#>'{restorationReceipt,current}',NEW.hold->'before',NEW.hold#>'{before,scope}'),false)
  THEN RAISE EXCEPTION 'abandoned hold restoration requires a settled RESTORED receipt' USING ERRCODE='check_violation'; END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_activation_state() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.kind = 'ABANDON_RESTORED' THEN
    RAISE EXCEPTION 'abandoned hold restoration is terminal' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.shop_id, NEW.config_id, NEW.operation_id) IS DISTINCT FROM (OLD.shop_id, OLD.config_id, OLD.operation_id)
    OR NEW.version <> OLD.version + 1
    OR (OLD.evidence_digest IS NOT NULL AND NEW.evidence_digest IS DISTINCT FROM OLD.evidence_digest)
    OR (OLD.hold IS NOT NULL AND (NEW.hold IS NULL OR NEW.hold->'before' IS DISTINCT FROM OLD.hold->'before'
      OR NEW.hold->>'operationId' IS DISTINCT FROM OLD.hold->>'operationId'
      OR NEW.hold->>'version' IS DISTINCT FROM OLD.hold->>'version'
      OR (OLD.hold->'held' <> 'null'::jsonb AND NEW.hold->'held' IS DISTINCT FROM OLD.hold->'held')))
    OR (OLD.resolution_digest IS NOT NULL AND NEW.resolution_digest IS DISTINCT FROM OLD.resolution_digest)
    OR (OLD.kind IN ('RESTORED','RESOLVED') AND NEW.kind <> OLD.kind)
    OR (OLD.kind='RESTORATION_CLAIMED' AND NEW.resolution_digest IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM m5_availability_resolutions r WHERE r.shop_id=OLD.shop_id AND r.config_id=OLD.config_id
        AND r.operation_id=OLD.operation_id AND r.resolution_digest=NEW.resolution_digest
        AND r.resolution->'originalHold' IS NOT DISTINCT FROM OLD.hold
        AND r.resolution->'activationEvidenceDigest' IS NOT DISTINCT FROM COALESCE(to_jsonb(OLD.evidence_digest),'null'::jsonb)
    ))
    OR (OLD.kind='OPERATOR_HOLD' AND NEW.kind <> OLD.kind AND NEW.kind <> 'ABANDON_CLAIMED' AND NOT (
      NEW.kind IN ('RESTORED','RESOLVED') AND NEW.resolution_digest IS NOT NULL AND EXISTS (
        SELECT 1 FROM m5_availability_resolutions r WHERE r.shop_id=OLD.shop_id AND r.config_id=OLD.config_id
          AND r.operation_id=OLD.operation_id AND r.resolution_digest=NEW.resolution_digest
          AND r.resolution->'originalHold' IS NOT DISTINCT FROM OLD.hold
          AND r.resolution->'activationEvidenceDigest' IS NOT DISTINCT FROM COALESCE(to_jsonb(OLD.evidence_digest),'null'::jsonb)
      ))) THEN
    RAISE EXCEPTION 'activation state identity, hold ownership or version changed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind <> OLD.kind AND NOT (
    (OLD.kind IN ('WAITING_RELEASE','WAITING_HOLD') AND NEW.kind IN ('WAITING_RELEASE','WAITING_HOLD','HOLD_INTENT','HELD','RESTORED')) OR
    (OLD.kind = 'HOLD_INTENT' AND NEW.kind = 'ACQUISITION_PENDING') OR
    (OLD.kind = 'ACQUISITION_PENDING' AND NEW.kind = 'HELD') OR
    (OLD.kind = 'HELD' AND NEW.kind IN ('WAITING_RELEASE','RESTORATION_PENDING','ABANDON_CLAIMED')) OR
    (OLD.kind = 'RESTORATION_PENDING' AND NEW.kind = 'RESTORATION_CLAIMED') OR
    (OLD.kind = 'RESTORATION_CLAIMED' AND NEW.kind IN ('RESTORED','RESOLVED')) OR
    (OLD.kind='OPERATOR_HOLD' AND NEW.kind IN ('RESTORED','RESOLVED') AND NEW.resolution_digest IS NOT NULL) OR
    (OLD.kind = 'OPERATOR_HOLD' AND NEW.kind = 'ABANDON_CLAIMED') OR
    (OLD.kind = 'ABANDON_CLAIMED' AND NEW.kind = 'ABANDON_RESTORED') OR
    NEW.kind = 'OPERATOR_HOLD'
  ) THEN RAISE EXCEPTION 'invalid activation state transition' USING ERRCODE = 'check_violation'; END IF;
  NEW.updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_activation_state_before_abandonment() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF (NEW.shop_id, NEW.config_id, NEW.operation_id) IS DISTINCT FROM (OLD.shop_id, OLD.config_id, OLD.operation_id)
    OR NEW.version <> OLD.version + 1
    OR (OLD.evidence_digest IS NOT NULL AND NEW.evidence_digest IS DISTINCT FROM OLD.evidence_digest)
    OR (OLD.hold IS NOT NULL AND (NEW.hold IS NULL OR NEW.hold->'before' IS DISTINCT FROM OLD.hold->'before'
      OR NEW.hold->>'operationId' IS DISTINCT FROM OLD.hold->>'operationId'
      OR NEW.hold->>'version' IS DISTINCT FROM OLD.hold->>'version'
      OR (OLD.hold->'held' <> 'null'::jsonb AND NEW.hold->'held' IS DISTINCT FROM OLD.hold->'held')))
    OR (OLD.resolution_digest IS NOT NULL AND NEW.resolution_digest IS DISTINCT FROM OLD.resolution_digest)
    OR (OLD.kind IN ('RESTORED','RESOLVED') AND NEW.kind <> OLD.kind)
    OR (OLD.kind='RESTORATION_CLAIMED' AND NEW.resolution_digest IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM m5_availability_resolutions r WHERE r.shop_id=OLD.shop_id AND r.config_id=OLD.config_id
        AND r.operation_id=OLD.operation_id AND r.resolution_digest=NEW.resolution_digest
        AND r.resolution->'originalHold' IS NOT DISTINCT FROM OLD.hold
        AND r.resolution->'activationEvidenceDigest' IS NOT DISTINCT FROM COALESCE(to_jsonb(OLD.evidence_digest),'null'::jsonb)
    ))
    OR (OLD.kind='OPERATOR_HOLD' AND NEW.kind <> OLD.kind AND NOT (
      NEW.kind IN ('RESTORED','RESOLVED') AND NEW.resolution_digest IS NOT NULL AND EXISTS (
        SELECT 1 FROM m5_availability_resolutions r WHERE r.shop_id=OLD.shop_id AND r.config_id=OLD.config_id
          AND r.operation_id=OLD.operation_id AND r.resolution_digest=NEW.resolution_digest
          AND r.resolution->'originalHold' IS NOT DISTINCT FROM OLD.hold
          AND r.resolution->'activationEvidenceDigest' IS NOT DISTINCT FROM COALESCE(to_jsonb(OLD.evidence_digest),'null'::jsonb)
      ))) THEN
    RAISE EXCEPTION 'activation state identity, hold ownership or version changed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind <> OLD.kind AND NOT (
    (OLD.kind IN ('WAITING_RELEASE','WAITING_HOLD') AND NEW.kind IN ('WAITING_RELEASE','WAITING_HOLD','HOLD_INTENT','HELD','RESTORED')) OR
    (OLD.kind = 'HOLD_INTENT' AND NEW.kind = 'ACQUISITION_PENDING') OR
    (OLD.kind = 'ACQUISITION_PENDING' AND NEW.kind = 'HELD') OR
    (OLD.kind = 'HELD' AND NEW.kind IN ('WAITING_RELEASE','RESTORATION_PENDING')) OR
    (OLD.kind = 'RESTORATION_PENDING' AND NEW.kind = 'RESTORATION_CLAIMED') OR
    (OLD.kind = 'RESTORATION_CLAIMED' AND NEW.kind IN ('RESTORED','RESOLVED')) OR
    (OLD.kind='OPERATOR_HOLD' AND NEW.kind IN ('RESTORED','RESOLVED') AND NEW.resolution_digest IS NOT NULL) OR
    NEW.kind = 'OPERATOR_HOLD'
  ) THEN RAISE EXCEPTION 'invalid activation state transition' USING ERRCODE = 'check_violation'; END IF;
  NEW.updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_activation_v2_audit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
 IF OLD.hold->>'version'='m5-availability-hold-v2' AND (
  (OLD.hold ? 'acquisitionAcknowledgement' AND NEW.hold->'acquisitionAcknowledgement' IS DISTINCT FROM OLD.hold->'acquisitionAcknowledgement')
  OR (NOT OLD.hold ? 'acquisitionAcknowledgement' AND NEW.hold ? 'acquisitionAcknowledgement' AND NOT (OLD.kind='ACQUISITION_PENDING' AND NEW.kind IN ('HELD','OPERATOR_HOLD')))
  OR (OLD.hold ? 'restorationReceipt' AND NEW.hold->'restorationReceipt' IS DISTINCT FROM OLD.hold->'restorationReceipt')
  OR (NOT OLD.hold ? 'restorationReceipt' AND NEW.hold ? 'restorationReceipt' AND OLD.kind<>'RESTORATION_CLAIMED')
 ) THEN RAISE EXCEPTION 'v2 availability audit is immutable or out of phase' USING ERRCODE='check_violation'; END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_activation_v3_audit() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE product_id text; shopify_shop_id text; generation text; field text;
 receipt jsonb; digest text; consumption boolean:=false; replacement boolean:=false;
 claimed text[]:=ARRAY['RESTORATION_CLAIMED','ABANDON_CLAIMED']; event text; raw text; detail jsonb;
BEGIN
 IF TG_RELID<>'public.m5_activation_state'::regclass THEN RAISE EXCEPTION 'unexpected restoration audit relation' USING ERRCODE='check_violation'; END IF;
 IF NEW.hold->>'version'='m5-availability-hold-v3' THEN
  SELECT 'gid://shopify/Product/'||c.external_product_id,'gid://shopify/Shop/'||s.shopify_shop_id,p.installation_generation::text
   INTO product_id,shopify_shop_id,generation FROM public.product_configs c JOIN public.shops s USING(shop_id)
   JOIN public.publication_operations p USING(shop_id,config_id)
   WHERE c.shop_id=NEW.shop_id AND c.config_id=NEW.config_id AND p.operation_id=NEW.operation_id;
  IF NEW.hold#>>'{before,productId}' IS DISTINCT FROM product_id OR NEW.hold#>>'{before,scope,shopifyShopId}' IS DISTINCT FROM shopify_shop_id OR NEW.hold#>>'{before,scope,installationGeneration}' IS DISTINCT FROM generation THEN RAISE EXCEPTION 'v3 availability product binding' USING ERRCODE='check_violation'; END IF;
  IF TG_OP='INSERT' AND NEW.hold#>'{restorationClaim}' ? 'settledNoDispatchReceiptDigest' THEN RAISE EXCEPTION 'retry proof requires existing settled state' USING ERRCODE='check_violation'; END IF;
  IF TG_OP='INSERT' AND NEW.hold ? 'abandonmentClaim' THEN RAISE EXCEPTION 'abandonment claim requires an existing hold' USING ERRCODE='check_violation'; END IF;
 END IF;
 IF TG_OP='UPDATE' AND OLD.hold->>'version'='m5-availability-hold-v3' THEN
  receipt:=OLD.hold->'restorationReceipt'; digest:=public.m5_v3_digest(receipt);
  consumption:=coalesce(OLD.kind=ANY(claimed) AND NEW.kind=OLD.kind
   AND OLD.hold->>'operationId'=OLD.operation_id AND public.m5_v3_hold(OLD.hold)
   AND receipt->>'version'='m5-availability-restoration-receipt-v3' AND receipt->>'kind'='NOT_DISPATCHED'
   AND receipt->'acknowledgement'='null'::jsonb AND NOT receipt ? 'compensation'
   AND (receipt->'current'='null'::jsonb OR (public.m5_v3_same(receipt->'current',OLD.hold->'held',OLD.hold#>'{before,scope}')
    AND receipt#>>'{current,state}'='unavailable'))
   AND NEW.hold-'restorationClaim'=OLD.hold-'restorationClaim'
   AND (NEW.hold->'restorationClaim')-'settledNoDispatchReceiptDigest'=(OLD.hold->'restorationClaim')-'settledNoDispatchReceiptDigest'
   AND NEW.hold#>>'{restorationClaim,settledNoDispatchReceiptDigest}'=digest
   AND OLD.hold#>>'{restorationClaim,settledNoDispatchReceiptDigest}' IS DISTINCT FROM digest,false);
  IF consumption THEN
   INSERT INTO public.m5_restoration_no_dispatch_consumptions(shop_id,config_id,operation_id,receipt_digest,original_claim,original_receipt,consumed_claim)
   VALUES(OLD.shop_id,OLD.config_id,OLD.operation_id,digest,OLD.hold->'restorationClaim',receipt,NEW.hold->'restorationClaim');
  END IF;
  replacement:=coalesce(OLD.kind=ANY(claimed)
   AND OLD.hold#>>'{restorationClaim,settledNoDispatchReceiptDigest}'=digest
   AND NEW.hold-'restorationReceipt'=OLD.hold-'restorationReceipt'
   AND EXISTS(SELECT FROM public.m5_restoration_no_dispatch_consumptions a WHERE a.shop_id=OLD.shop_id AND a.config_id=OLD.config_id AND a.operation_id=OLD.operation_id AND a.receipt_digest=digest AND a.original_receipt=receipt AND a.consumed_claim=OLD.hold->'restorationClaim'),false);
  FOREACH field IN ARRAY ARRAY['acquisitionAcknowledgement','restorationClaim','restorationReceipt','abandonmentClaim'] LOOP
   IF OLD.hold ? field AND NEW.hold->field IS DISTINCT FROM OLD.hold->field
    AND NOT (field='restorationClaim' AND consumption) AND NOT(field='restorationReceipt' AND replacement)
    THEN RAISE EXCEPTION 'v3 availability audit is immutable' USING ERRCODE='check_violation'; END IF;
  END LOOP;
  IF (NOT OLD.hold ? 'acquisitionAcknowledgement' AND NEW.hold ? 'acquisitionAcknowledgement' AND NOT (OLD.kind='ACQUISITION_PENDING' AND NEW.kind IN ('HELD','OPERATOR_HOLD')))
   OR (NOT OLD.hold ? 'restorationClaim' AND NEW.hold ? 'restorationClaim' AND NOT ((OLD.kind='RESTORATION_PENDING' AND NEW.kind='RESTORATION_CLAIMED')
    OR (OLD.kind IN ('HELD','OPERATOR_HOLD') AND NEW.kind='ABANDON_CLAIMED')))
   OR (NOT OLD.hold ? 'restorationReceipt' AND NEW.hold ? 'restorationReceipt' AND NOT OLD.kind=ANY(claimed))
   OR (NOT OLD.hold ? 'abandonmentClaim' AND NEW.hold ? 'abandonmentClaim' AND NOT (OLD.kind IN ('HELD','OPERATOR_HOLD') AND NEW.kind='ABANDON_CLAIMED'))
   THEN RAISE EXCEPTION 'v3 availability audit is out of phase' USING ERRCODE='check_violation'; END IF;
 END IF;
 IF TG_OP='UPDATE' THEN
  -- Reason codes are diagnostic only: a transaction-local setting, never authority.
  raw:=nullif(current_setting('insignia.publication_abandonment_detail',true),'');
  event:=CASE
   WHEN NEW.kind='ABANDON_CLAIMED' AND OLD.kind<>'ABANDON_CLAIMED' THEN 'CLAIMED'
   WHEN NEW.kind='ABANDON_RESTORED' AND OLD.kind<>'ABANDON_RESTORED' THEN 'RESTORED'
   WHEN NEW.kind='OPERATOR_HOLD' AND OLD.kind<>'OPERATOR_HOLD' AND (OLD.kind='ABANDON_CLAIMED' OR raw IS NOT NULL) THEN 'FLAGGED'
   WHEN OLD.kind='ABANDON_CLAIMED' AND NEW.kind='ABANDON_CLAIMED' AND NEW.hold->'restorationReceipt' IS DISTINCT FROM OLD.hold->'restorationReceipt' THEN 'RECEIPT'
  END;
  IF event IS NOT NULL THEN
   BEGIN detail:=coalesce(raw,'{}')::jsonb; EXCEPTION WHEN OTHERS THEN detail:=NULL; END;
   IF detail IS NULL OR jsonb_typeof(detail)<>'object' OR length(detail::text)>1024 THEN detail:='{"invalid":true}'::jsonb; END IF;
   INSERT INTO public.m5_publication_abandonment_audit(shop_id,config_id,operation_id,activation_version,event,from_kind,to_kind,hold,detail)
   VALUES(NEW.shop_id,NEW.config_id,NEW.operation_id,NEW.version,event,OLD.kind,NEW.kind,NEW.hold,detail);
  END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_activation_v3_audit_before_abandonment() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE product_id text; shopify_shop_id text; generation text; field text;
 receipt jsonb; digest text; consumption boolean:=false; replacement boolean:=false;
BEGIN
 IF TG_RELID<>'public.m5_activation_state'::regclass THEN RAISE EXCEPTION 'unexpected restoration audit relation' USING ERRCODE='check_violation'; END IF;
 IF NEW.hold->>'version'='m5-availability-hold-v3' THEN
  SELECT 'gid://shopify/Product/'||c.external_product_id,'gid://shopify/Shop/'||s.shopify_shop_id,p.installation_generation::text
   INTO product_id,shopify_shop_id,generation FROM public.product_configs c JOIN public.shops s USING(shop_id)
   JOIN public.publication_operations p USING(shop_id,config_id)
   WHERE c.shop_id=NEW.shop_id AND c.config_id=NEW.config_id AND p.operation_id=NEW.operation_id;
  IF NEW.hold#>>'{before,productId}' IS DISTINCT FROM product_id OR NEW.hold#>>'{before,scope,shopifyShopId}' IS DISTINCT FROM shopify_shop_id OR NEW.hold#>>'{before,scope,installationGeneration}' IS DISTINCT FROM generation THEN RAISE EXCEPTION 'v3 availability product binding' USING ERRCODE='check_violation'; END IF;
  IF TG_OP='INSERT' AND NEW.hold#>'{restorationClaim}' ? 'settledNoDispatchReceiptDigest' THEN RAISE EXCEPTION 'retry proof requires existing settled state' USING ERRCODE='check_violation'; END IF;
 END IF;
 IF TG_OP='UPDATE' AND OLD.hold->>'version'='m5-availability-hold-v3' THEN
  receipt:=OLD.hold->'restorationReceipt'; digest:=public.m5_v3_digest(receipt);
  consumption:=coalesce(OLD.kind='RESTORATION_CLAIMED' AND NEW.kind='RESTORATION_CLAIMED'
   AND OLD.hold->>'operationId'=OLD.operation_id AND public.m5_v3_hold(OLD.hold)
   AND receipt->>'version'='m5-availability-restoration-receipt-v3' AND receipt->>'kind'='NOT_DISPATCHED'
   AND receipt->'acknowledgement'='null'::jsonb AND NOT receipt ? 'compensation'
   AND public.m5_v3_same(receipt->'current',OLD.hold->'held',OLD.hold#>'{before,scope}')
   AND receipt#>>'{current,state}'='unavailable'
   AND NEW.hold-'restorationClaim'=OLD.hold-'restorationClaim'
   AND (NEW.hold->'restorationClaim')-'settledNoDispatchReceiptDigest'=(OLD.hold->'restorationClaim')-'settledNoDispatchReceiptDigest'
   AND NEW.hold#>>'{restorationClaim,settledNoDispatchReceiptDigest}'=digest
   AND OLD.hold#>>'{restorationClaim,settledNoDispatchReceiptDigest}' IS DISTINCT FROM digest,false);
  IF consumption THEN
   INSERT INTO public.m5_restoration_no_dispatch_consumptions(shop_id,config_id,operation_id,receipt_digest,original_claim,original_receipt,consumed_claim)
   VALUES(OLD.shop_id,OLD.config_id,OLD.operation_id,digest,OLD.hold->'restorationClaim',receipt,NEW.hold->'restorationClaim');
  END IF;
  replacement:=coalesce(OLD.kind='RESTORATION_CLAIMED'
   AND OLD.hold#>>'{restorationClaim,settledNoDispatchReceiptDigest}'=digest
   AND NEW.hold-'restorationReceipt'=OLD.hold-'restorationReceipt'
   AND EXISTS(SELECT FROM public.m5_restoration_no_dispatch_consumptions a WHERE a.shop_id=OLD.shop_id AND a.config_id=OLD.config_id AND a.operation_id=OLD.operation_id AND a.receipt_digest=digest AND a.original_receipt=receipt AND a.consumed_claim=OLD.hold->'restorationClaim'),false);
  FOREACH field IN ARRAY ARRAY['acquisitionAcknowledgement','restorationClaim','restorationReceipt'] LOOP
   IF OLD.hold ? field AND NEW.hold->field IS DISTINCT FROM OLD.hold->field
    AND NOT (field='restorationClaim' AND consumption) AND NOT(field='restorationReceipt' AND replacement)
    THEN RAISE EXCEPTION 'v3 availability audit is immutable' USING ERRCODE='check_violation'; END IF;
  END LOOP;
  IF (NOT OLD.hold ? 'acquisitionAcknowledgement' AND NEW.hold ? 'acquisitionAcknowledgement' AND NOT (OLD.kind='ACQUISITION_PENDING' AND NEW.kind IN ('HELD','OPERATOR_HOLD')))
   OR (NOT OLD.hold ? 'restorationClaim' AND NEW.hold ? 'restorationClaim' AND NOT (OLD.kind='RESTORATION_PENDING' AND NEW.kind='RESTORATION_CLAIMED'))
   OR (NOT OLD.hold ? 'restorationReceipt' AND NEW.hold ? 'restorationReceipt' AND OLD.kind<>'RESTORATION_CLAIMED')
   THEN RAISE EXCEPTION 'v3 availability audit is out of phase' USING ERRCODE='check_violation'; END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_activation_v3_audit_before_no_dispatch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE product_id text; shopify_shop_id text; generation text; field text; BEGIN
 IF NEW.hold->>'version'='m5-availability-hold-v3' THEN
  SELECT 'gid://shopify/Product/'||c.external_product_id,'gid://shopify/Shop/'||s.shopify_shop_id,p.installation_generation::text INTO product_id,shopify_shop_id,generation FROM product_configs c JOIN shops s USING(shop_id) JOIN publication_operations p USING(shop_id,config_id) WHERE c.shop_id=NEW.shop_id AND c.config_id=NEW.config_id AND p.operation_id=NEW.operation_id;
  IF NEW.hold#>>'{before,productId}' IS DISTINCT FROM product_id OR NEW.hold#>>'{before,scope,shopifyShopId}' IS DISTINCT FROM shopify_shop_id OR NEW.hold#>>'{before,scope,installationGeneration}' IS DISTINCT FROM generation THEN RAISE EXCEPTION 'v3 availability product binding' USING ERRCODE='check_violation'; END IF;
 END IF;
 IF TG_OP='UPDATE' AND OLD.hold->>'version'='m5-availability-hold-v3' THEN
  FOREACH field IN ARRAY ARRAY['acquisitionAcknowledgement','restorationClaim','restorationReceipt'] LOOP
   IF OLD.hold ? field AND NEW.hold->field IS DISTINCT FROM OLD.hold->field THEN RAISE EXCEPTION 'v3 availability audit is immutable' USING ERRCODE='check_violation'; END IF;
  END LOOP;
  IF (NOT OLD.hold ? 'acquisitionAcknowledgement' AND NEW.hold ? 'acquisitionAcknowledgement' AND NOT (OLD.kind='ACQUISITION_PENDING' AND NEW.kind IN ('HELD','OPERATOR_HOLD')))
   OR (NOT OLD.hold ? 'restorationClaim' AND NEW.hold ? 'restorationClaim' AND NOT (OLD.kind='RESTORATION_PENDING' AND NEW.kind='RESTORATION_CLAIMED'))
   OR (NOT OLD.hold ? 'restorationReceipt' AND NEW.hold ? 'restorationReceipt' AND OLD.kind<>'RESTORATION_CLAIMED')
  THEN RAISE EXCEPTION 'v3 availability audit is out of phase' USING ERRCODE='check_violation'; END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_availability_resolution_marker() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.availability_resolved_at IS NOT NULL THEN
      RAISE EXCEPTION 'availability disposition cannot precede publication' USING ERRCODE='check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.availability_resolved_at IS DISTINCT FROM OLD.availability_resolved_at AND (
    OLD.availability_resolved_at IS NOT NULL OR NEW.availability_resolved_at IS NULL OR NOT (EXISTS (
      SELECT 1 FROM m5_availability_resolutions r JOIN m5_activation_state s USING (shop_id,config_id,operation_id)
      WHERE r.shop_id=NEW.shop_id AND r.config_id=NEW.config_id AND r.operation_id=NEW.operation_id
        AND s.kind='RESOLVED' AND s.resolution_digest=r.resolution_digest
        AND (r.resolution->>'createdAt')::timestamptz=NEW.availability_resolved_at
    ) OR EXISTS (
      SELECT 1 FROM m5_activation_state s
      WHERE s.shop_id=NEW.shop_id AND s.config_id=NEW.config_id AND s.operation_id=NEW.operation_id
        AND s.kind='ABANDON_RESTORED' AND NEW.status='failed' AND NEW.failure_class='publication-abandoned'
        AND (s.hold#>>'{restorationReceipt,current,observedAt}')::timestamptz=NEW.availability_resolved_at
    ))
  ) THEN RAISE EXCEPTION 'availability disposition requires immutable resolved evidence' USING ERRCODE='check_violation'; END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_availability_resolution_marker_before_abandonment() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.availability_resolved_at IS NOT NULL THEN
      RAISE EXCEPTION 'availability disposition cannot precede publication' USING ERRCODE='check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.availability_resolved_at IS DISTINCT FROM OLD.availability_resolved_at AND (
    OLD.availability_resolved_at IS NOT NULL OR NEW.availability_resolved_at IS NULL OR NOT EXISTS (
      SELECT 1 FROM m5_availability_resolutions r JOIN m5_activation_state s USING (shop_id,config_id,operation_id)
      WHERE r.shop_id=NEW.shop_id AND r.config_id=NEW.config_id AND r.operation_id=NEW.operation_id
        AND s.kind='RESOLVED' AND s.resolution_digest=r.resolution_digest
        AND (r.resolution->>'createdAt')::timestamptz=NEW.availability_resolved_at
    )
  ) THEN RAISE EXCEPTION 'availability disposition requires immutable resolved evidence' USING ERRCODE='check_violation'; END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_m4_publication_progress_before_abandonment() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF (NEW.shop_id, NEW.config_id, NEW.operation_id, NEW.mode,
      NEW.prior_registration_digest, NEW.prior_policy_digest, NEW.prior_public_config_digest, NEW.prior_mode)
     IS DISTINCT FROM
     (OLD.shop_id, OLD.config_id, OLD.operation_id, OLD.mode,
      OLD.prior_registration_digest, OLD.prior_policy_digest, OLD.prior_public_config_digest, OLD.prior_mode) THEN
    RAISE EXCEPTION 'publication progress identity and prior state are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'publication progress version must advance by one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.phase IN ('conflict', 'operator-hold', 'active') AND NEW.phase <> OLD.phase THEN
    RAISE EXCEPTION 'terminal publication progress cannot advance'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.phase <> OLD.phase AND NOT (
    (OLD.phase = 'prepared' AND NEW.phase = 'shop-config-written') OR
    (OLD.phase = 'shop-config-written' AND NEW.phase = 'pending-written') OR
    (OLD.phase = 'pending-written' AND NEW.phase = 'policy-written') OR
    (OLD.phase = 'policy-written' AND NEW.phase = 'ready-written') OR
    (OLD.phase = 'ready-written' AND NEW.phase IN ('activation-pending', 'active')) OR
    (OLD.phase = 'activation-pending' AND NEW.phase = 'active') OR
    NEW.phase IN ('conflict', 'operator-hold')
  ) THEN
    RAISE EXCEPTION 'invalid publication progress transition' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_operator_abandonment_claim() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
 IF current_user::text IS DISTINCT FROM (SELECT pg_get_userbyid(c.relowner)::text FROM pg_class c WHERE c.oid='public.m5_activation_state'::regclass) THEN
  RAISE EXCEPTION 'an operator abandonment claim requires the operator function' USING ERRCODE='insufficient_privilege';
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_publication_abandonment_freeze() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE activation text;
BEGIN
 SELECT a.kind INTO activation FROM public.m5_activation_state a
  WHERE a.shop_id=OLD.shop_id AND a.config_id=OLD.config_id AND a.operation_id=OLD.operation_id;
 IF activation='ABANDON_CLAIMED' THEN
  RAISE EXCEPTION 'publication is frozen while its abandoned hold is restored' USING ERRCODE='check_violation';
 END IF;
 IF TG_TABLE_NAME='m4_publication_progress' THEN
  IF NEW.phase='abandoned' AND activation IS DISTINCT FROM 'ABANDON_RESTORED' THEN
   RAISE EXCEPTION 'abandoned progress requires a restored abandoned hold' USING ERRCODE='check_violation';
  END IF;
  IF activation='ABANDON_RESTORED' AND NOT (OLD.phase='prepared' AND NEW.phase='abandoned') THEN
   RAISE EXCEPTION 'abandoned publication only finalizes' USING ERRCODE='check_violation';
  END IF;
 ELSE
  IF NEW.failure_class='publication-abandoned' AND OLD.failure_class IS DISTINCT FROM NEW.failure_class
   AND activation IS DISTINCT FROM 'ABANDON_RESTORED' THEN
   RAISE EXCEPTION 'abandoned failure requires a restored abandoned hold' USING ERRCODE='check_violation';
  END IF;
  IF activation='ABANDON_RESTORED' AND OLD.status='requested' AND NOT (NEW.status='failed'
    AND NEW.failure_class='publication-abandoned' AND NEW.failed_at IS NOT NULL
    AND OLD.availability_resolved_at IS NULL AND NEW.availability_resolved_at IS NOT NULL
    AND to_jsonb(NEW)-ARRAY['status','failed_at','failure_class','availability_resolved_at']
     =to_jsonb(OLD)-ARRAY['status','failed_at','failure_class','availability_resolved_at']) THEN
   RAISE EXCEPTION 'abandoned publication only finalizes' USING ERRCODE='check_violation';
  END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.enforce_v3_product_binding() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE original jsonb; product_id text; shopify_shop_id text; generation text; BEGIN
 IF TG_TABLE_NAME='m5_activation_evidence' THEN
  IF NEW.evidence->>'version'<>'m5-activation-evidence-v3' OR NEW.evidence->'hold'='null'::jsonb THEN RETURN NEW; END IF;
  original:=NEW.evidence#>'{hold,before}';
 ELSE
  IF NEW.resolution->>'version'<>'m5-availability-resolution-v3' THEN RETURN NEW; END IF;
  original:=NEW.resolution#>'{originalHold,before}';
 END IF;
 SELECT 'gid://shopify/Product/'||c.external_product_id,'gid://shopify/Shop/'||s.shopify_shop_id,p.installation_generation::text INTO product_id,shopify_shop_id,generation FROM product_configs c JOIN shops s USING(shop_id) JOIN publication_operations p USING(shop_id,config_id) WHERE c.shop_id=NEW.shop_id AND c.config_id=NEW.config_id AND p.operation_id=NEW.operation_id;
 IF original->>'productId' IS DISTINCT FROM product_id OR original#>>'{scope,shopifyShopId}' IS DISTINCT FROM shopify_shop_id OR original#>>'{scope,installationGeneration}' IS DISTINCT FROM generation THEN RAISE EXCEPTION 'v3 availability product binding' USING ERRCODE='check_violation'; END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.guard_publication_abandonment_audit() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
 IF TG_OP='DELETE' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF public.shop_privacy_delete_scope(OLD.shop_id) THEN RETURN OLD; END IF;
 END IF; RAISE EXCEPTION 'publication abandonment audit is append-only' USING ERRCODE='check_violation'; END $$;

CREATE FUNCTION public.guard_restoration_no_dispatch_audit() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN RAISE EXCEPTION 'restoration retry evidence is immutable' USING ERRCODE='check_violation'; END $$;

CREATE FUNCTION public.m5_operator_claim_abandoned_hold(p_shop_id text, p_config_id text, p_operation_id text, p_expected_version bigint, p_command_key text, p_inspect_digest text) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE v_generation bigint; v_kind text; v_version bigint; quiet timestamptz; claimed timestamptz; result bigint;
 instant text:='YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';
BEGIN
 IF p_command_key IS NULL OR p_command_key !~ '^[A-Za-z0-9_-]{1,128}$' OR p_inspect_digest IS NULL OR p_inspect_digest !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'operator claim requires a command key and an inspect digest' USING ERRCODE='check_violation';
 END IF;
 -- Canonical lock order: shops, installation, config, operation, progress, activation.
 SELECT s.current_generation INTO v_generation FROM public.shops s WHERE s.shop_id=p_shop_id FOR UPDATE;
 PERFORM FROM public.installation_generations i WHERE i.shop_id=p_shop_id AND i.generation=v_generation FOR UPDATE;
 PERFORM FROM public.product_configs c WHERE c.shop_id=p_shop_id AND c.config_id=p_config_id FOR UPDATE;
 PERFORM FROM public.publication_operations o WHERE o.shop_id=p_shop_id AND o.config_id=p_config_id AND o.operation_id=p_operation_id FOR UPDATE;
 PERFORM FROM public.m4_publication_progress p WHERE p.shop_id=p_shop_id AND p.config_id=p_config_id AND p.operation_id=p_operation_id FOR UPDATE;
 SELECT a.kind, a.version, greatest(o.requested_at, p.updated_at, a.updated_at) INTO v_kind, v_version, quiet
  FROM public.m5_activation_state a
  JOIN public.publication_operations o USING (shop_id, config_id, operation_id)
  JOIN public.m4_publication_progress p USING (shop_id, config_id, operation_id)
  WHERE a.shop_id=p_shop_id AND a.config_id=p_config_id AND a.operation_id=p_operation_id FOR UPDATE OF a;
 IF v_kind IS DISTINCT FROM 'OPERATOR_HOLD' OR v_version IS DISTINCT FROM p_expected_version THEN
  RAISE EXCEPTION 'operator claim requires the inspected OPERATOR_HOLD version' USING ERRCODE='check_violation';
 END IF;
 claimed:=clock_timestamp();
 quiet:=least(quiet, claimed);
 UPDATE public.m5_activation_state a SET kind='ABANDON_CLAIMED', version=a.version+1, hold=a.hold||jsonb_build_object(
   'abandonmentClaim',jsonb_build_object('version','m5-publication-abandonment-claim-v1','operationId',p_operation_id,
    'scope',a.hold#>'{before,scope}','productId',a.hold#>>'{before,productId}','authority','SETTLED_BY_TRUSTED_OPERATOR',
    'quietSince',to_char(quiet AT TIME ZONE 'UTC',instant),'claimedAt',to_char(claimed AT TIME ZONE 'UTC',instant),
    'commandKey',p_command_key,'inspectDigest',p_inspect_digest),
   'restorationClaim',jsonb_build_object('version','m5-availability-restoration-claim-v3','operationId',p_operation_id,
    'scope',a.hold#>'{before,scope}','productId',a.hold#>>'{before,productId}','restoreReserved',true,'compensationReserved',true))
  WHERE a.shop_id=p_shop_id AND a.config_id=p_config_id AND a.operation_id=p_operation_id RETURNING a.version INTO result;
 RETURN result;
END $_$;

CREATE FUNCTION public.m5_v3_ack(candidate jsonb, original jsonb, state text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
 SELECT coalesce(candidate->>'version'='m5-availability-mutation-ack-v3' AND m5_v3_facts(candidate)
  AND candidate->'scope'=original->'scope' AND candidate->>'productId'=original->>'productId' AND candidate->>'state'=state,false)
$$;

CREATE FUNCTION public.m5_v3_ack_qualified(candidate jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
 SELECT coalesce(m5_v3_facts(candidate) AND NOT EXISTS(SELECT FROM jsonb_array_elements(candidate#>'{effectiveVisibility,publicationEvidence}') p WHERE p->'isPublished'='false'::jsonb OR p->>'publishDate'>candidate->>'receivedAt'),false)
$$;

CREATE FUNCTION public.m5_v3_digest(candidate jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$ SELECT encode(sha256(convert_to(m5_v3_json(candidate),'UTF8')),'hex') $$;

CREATE FUNCTION public.m5_v3_facts(candidate jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE item jsonb; previous text:=NULL; published jsonb:='[]'; BEGIN
 IF NOT coalesce(jsonb_typeof(candidate)='object'
  AND m5_v3_keys(candidate,ARRAY['version','scope','productId','state','providerUpdatedAt','effectiveVisibility','observedAt','receivedAt'],CASE WHEN candidate->>'version'='m5-product-availability-snapshot-v3' THEN ARRAY['visibleScheduledOrStaged','effectiveAnchors','effectiveDigest','anchorDigest'] ELSE ARRAY[]::text[] END)
  AND m5_v3_keys(candidate->'scope',ARRAY['shopId','installationGeneration','shopifyShopId','appClientId'])
  AND m5_v3_keys(candidate->'effectiveVisibility',ARRAY['publishedPublicationIds','onlineStore','publicationEvidence','publishedAt','onlineStoreUrl'])
  AND m5_v3_keys(candidate#>'{effectiveVisibility,onlineStore}',ARRAY['publishedAtPresent','urlPresent'])
  AND (candidate#>>'{scope,shopId}') ~ '^[A-Za-z0-9_-]{1,128}$'
  AND (candidate#>>'{scope,installationGeneration}') ~ '^[1-9][0-9]{0,19}$'
  AND (candidate#>>'{scope,shopifyShopId}') ~ '^gid://shopify/Shop/[1-9][0-9]{0,30}$'
  AND (candidate#>>'{scope,appClientId}') ~ '^[a-f0-9]{32}$'
  AND (candidate->>'productId') ~ '^gid://shopify/Product/[1-9][0-9]{0,30}$'
  AND candidate->>'state' IN ('available','unavailable','archived','unlisted')
  AND (candidate->>'providerUpdatedAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
  AND (candidate->>'observedAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
  AND (candidate->>'receivedAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
  AND (candidate->>'receivedAt')::timestamptz>=(candidate->>'observedAt')::timestamptz
  AND (candidate->>'providerUpdatedAt')::timestamptz<=(candidate->>'receivedAt')::timestamptz
  AND m5_v3_ids(candidate#>'{effectiveVisibility,publishedPublicationIds}',64)
  AND jsonb_typeof(candidate#>'{effectiveVisibility,onlineStore,publishedAtPresent}')='boolean'
  AND jsonb_typeof(candidate#>'{effectiveVisibility,onlineStore,urlPresent}')='boolean'
  AND (candidate#>'{effectiveVisibility,onlineStore,publishedAtPresent}')=to_jsonb(candidate#>'{effectiveVisibility,publishedAt}'<>'null'::jsonb)
  AND (candidate#>'{effectiveVisibility,onlineStore,urlPresent}')=to_jsonb(candidate#>'{effectiveVisibility,onlineStoreUrl}'<>'null'::jsonb)
  AND (candidate#>'{effectiveVisibility,publishedAt}'='null'::jsonb OR (candidate#>>'{effectiveVisibility,publishedAt}') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$')
  AND (candidate#>'{effectiveVisibility,onlineStoreUrl}'='null'::jsonb OR (jsonb_typeof(candidate#>'{effectiveVisibility,onlineStoreUrl}')='string' AND length(candidate#>>'{effectiveVisibility,onlineStoreUrl}')<=2048 AND (candidate#>>'{effectiveVisibility,onlineStoreUrl}') ~ '^https://[^@?#[:space:]]+$'))
  AND jsonb_typeof(candidate#>'{effectiveVisibility,publicationEvidence}')='array',false) THEN RETURN false; END IF;
 IF jsonb_array_length(candidate#>'{effectiveVisibility,publicationEvidence}')>250 THEN RETURN false; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(candidate#>'{effectiveVisibility,publicationEvidence}') LOOP
  IF NOT coalesce(m5_v3_keys(item,ARRAY['publicationId','isPublished','publishDate']) AND (item->>'publicationId') ~ '^gid://shopify/Publication/[1-9][0-9]{0,30}$' AND jsonb_typeof(item->'isPublished')='boolean' AND (item->>'publishDate') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$',false) OR (previous IS NOT NULL AND previous COLLATE "C">=(item->>'publicationId') COLLATE "C") THEN RETURN false; END IF;
  PERFORM (item->>'publishDate')::timestamptz;
  previous:=item->>'publicationId';
  IF item->'isPublished'='true'::jsonb THEN published:=published||jsonb_build_array(item->>'publicationId'); END IF;
 END LOOP;
 RETURN published=candidate#>'{effectiveVisibility,publishedPublicationIds}';
EXCEPTION WHEN OTHERS THEN RETURN false; END $_$;

CREATE FUNCTION public.m5_v3_held(candidate jsonb, original jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
 SELECT coalesce(m5_v3_snapshot(candidate) AND m5_v3_snapshot(original)
  AND candidate->'scope'=original->'scope' AND candidate->>'productId'=original->>'productId'
  AND candidate->>'state'='unavailable' AND candidate#>'{effectiveVisibility,publishedPublicationIds}'='[]'::jsonb
  AND candidate#>'{effectiveVisibility,onlineStore}'='{"publishedAtPresent":false,"urlPresent":false}'::jsonb
  AND candidate->'visibleScheduledOrStaged'='[]'::jsonb AND original->'visibleScheduledOrStaged'='[]'::jsonb AND candidate->'effectiveAnchors'=original->'effectiveAnchors' AND candidate->>'anchorDigest'=original->>'anchorDigest',false)
$$;

CREATE FUNCTION public.m5_v3_hold(candidate jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE claim jsonb:=candidate->'abandonmentClaim';
 instant text:='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$';
BEGIN
 IF NOT coalesce(candidate ? 'abandonmentClaim',false) THEN RETURN public.m5_v3_hold_before_abandonment(candidate); END IF;
 IF NOT coalesce(public.m5_v3_keys(claim,ARRAY['version','operationId','scope','productId','authority','quietSince','claimedAt'],ARRAY['commandKey','inspectDigest'])
   AND claim->>'version'='m5-publication-abandonment-claim-v1'
   AND claim->>'operationId'=candidate->>'operationId'
   AND claim->'scope'=candidate#>'{before,scope}' AND claim->>'productId'=candidate#>>'{before,productId}'
   AND jsonb_typeof(claim->'quietSince')='string' AND claim->>'quietSince' ~ instant
   AND jsonb_typeof(claim->'claimedAt')='string' AND claim->>'claimedAt' ~ instant
   AND claim->>'quietSince'<=claim->>'claimedAt'
   AND ((claim->>'authority'='PROVED_NOT_DISPATCHED' AND NOT claim ?| ARRAY['commandKey','inspectDigest'])
    OR (claim->>'authority'='SETTLED_BY_TRUSTED_OPERATOR'
     AND jsonb_typeof(claim->'commandKey')='string' AND claim->>'commandKey' ~ '^[A-Za-z0-9_-]{1,128}$'
     AND jsonb_typeof(claim->'inspectDigest')='string' AND claim->>'inspectDigest' ~ '^[a-f0-9]{64}$'))
   AND candidate ? 'restorationClaim' AND jsonb_typeof(candidate->'held')='object',false) THEN RETURN false; END IF;
 RETURN public.m5_v3_hold_before_abandonment(candidate-'abandonmentClaim');
END $_$;

CREATE FUNCTION public.m5_v3_hold_before_abandonment(candidate jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE claim jsonb:=candidate->'restorationClaim';
BEGIN
 IF NOT coalesce(claim ? 'settledNoDispatchReceiptDigest',false) THEN RETURN public.m5_v3_hold_before_no_dispatch(candidate); END IF;
 IF NOT coalesce(public.m5_v3_keys(claim,ARRAY['version','operationId','scope','productId','restoreReserved','compensationReserved','settledNoDispatchReceiptDigest'])
   AND jsonb_typeof(claim->'settledNoDispatchReceiptDigest')='string'
   AND claim->>'settledNoDispatchReceiptDigest' ~ '^[a-f0-9]{64}$',false) THEN RETURN false; END IF;
 RETURN public.m5_v3_hold_before_no_dispatch(jsonb_set(candidate,'{restorationClaim}',claim-'settledNoDispatchReceiptDigest'));
END $_$;

CREATE FUNCTION public.m5_v3_hold_before_no_dispatch(candidate jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE original jsonb:=candidate->'before'; receipt jsonb:=candidate->'restorationReceipt'; compensation jsonb:=receipt->'compensation'; claim jsonb:=candidate->'restorationClaim'; BEGIN
 IF NOT coalesce(m5_v3_keys(candidate,ARRAY['version','operationId','before','held'],ARRAY['acquisitionAcknowledgement','restorationClaim','restorationReceipt']) AND candidate->>'version'='m5-availability-hold-v3' AND (candidate->>'operationId') ~ '^[A-Za-z0-9_-]{1,128}$' AND m5_v3_snapshot(original) AND (candidate->'held'='null'::jsonb OR m5_v3_held(candidate->'held',original)),false) THEN RETURN false; END IF;
 IF candidate->'held'<>'null'::jsonb THEN
  IF original->>'state'='unavailable' AND NOT m5_v3_held(original,original) THEN RETURN false; END IF;
  IF (original->>'state'<>'unavailable' OR candidate ? 'acquisitionAcknowledgement') AND NOT coalesce(candidate ? 'acquisitionAcknowledgement' AND m5_v3_ack_qualified(candidate->'acquisitionAcknowledgement'),false) THEN RETURN false; END IF;
 END IF;
 IF candidate ? 'acquisitionAcknowledgement' AND NOT m5_v3_ack(candidate->'acquisitionAcknowledgement',original,'unavailable') THEN RETURN false; END IF;
 IF candidate ? 'restorationClaim' AND NOT coalesce(m5_v3_keys(claim,ARRAY['version','operationId','scope','productId','restoreReserved','compensationReserved']) AND claim->>'version'='m5-availability-restoration-claim-v3' AND claim->>'operationId'=candidate->>'operationId' AND claim->'scope'=original->'scope' AND claim->>'productId'=original->>'productId' AND claim->'restoreReserved'='true'::jsonb AND claim->'compensationReserved'='true'::jsonb,false) THEN RETURN false; END IF;
 IF candidate ? 'restorationReceipt' THEN
  IF NOT coalesce(m5_v3_keys(receipt,ARRAY['version','kind','acknowledgement','current'],ARRAY['compensation']) AND candidate ? 'restorationClaim' AND receipt->>'version'='m5-availability-restoration-receipt-v3' AND receipt->>'kind' IN ('RESTORED','NOT_DISPATCHED','RESTORATION_PENDING','CONFLICT','REHELD_CONFLICT') AND (receipt->'acknowledgement'='null'::jsonb OR m5_v3_ack(receipt->'acknowledgement',original,original->>'state')) AND (receipt->'current'='null'::jsonb OR (m5_v3_snapshot(receipt->'current') AND receipt#>'{current,scope}'=original->'scope' AND receipt#>>'{current,productId}'=original->>'productId')),false) THEN RETURN false; END IF;
  IF receipt->>'kind' IN ('RESTORED','REHELD_CONFLICT') AND candidate->'held'='null'::jsonb THEN RETURN false; END IF;
  IF receipt->>'kind'='RESTORED' AND NOT coalesce(m5_v3_same(receipt->'current',original,original->'scope') AND ((original->>'state'='unavailable' AND receipt->'acknowledgement'='null'::jsonb) OR (m5_v3_ack(receipt->'acknowledgement',original,original->>'state') AND m5_v3_ack_qualified(receipt->'acknowledgement'))),false) THEN RETURN false; END IF;
  IF receipt ? 'compensation' THEN
   IF NOT coalesce(m5_v3_keys(compensation,ARRAY['version','restoreAcknowledgement','restored','mismatch','acknowledgement','current']) AND compensation->>'version'='m5-availability-compensation-receipt-v3' AND compensation->'restoreAcknowledgement'=receipt->'acknowledgement' AND m5_v3_ack(compensation->'restoreAcknowledgement',original,original->>'state') AND m5_v3_snapshot(compensation->'restored') AND compensation#>'{restored,scope}'=original->'scope' AND compensation#>>'{restored,productId}'=original->>'productId' AND compensation#>>'{restored,state}'=original->>'state' AND compensation#>>'{restored,state}' IN ('available','unlisted') AND jsonb_typeof(compensation->'mismatch')='array' AND jsonb_array_length(compensation->'mismatch') BETWEEN 1 AND 4 AND compensation->'mismatch'=m5_v3_mismatch(compensation->'restored',original) AND (compensation->'acknowledgement'='null'::jsonb OR m5_v3_ack(compensation->'acknowledgement',original,'unavailable')) AND compensation->'current'=receipt->'current',false) THEN RETURN false; END IF;
   IF receipt->>'kind'='REHELD_CONFLICT' AND NOT coalesce(m5_v3_ack(compensation->'acknowledgement',original,'unavailable') AND m5_v3_ack_qualified(compensation->'acknowledgement') AND m5_v3_held(compensation->'current',original),false) THEN RETURN false; END IF;
  ELSIF receipt->>'kind'='REHELD_CONFLICT' THEN RETURN false;
  END IF;
 END IF;
 RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false; END $_$;

CREATE FUNCTION public.m5_v3_ids(candidate jsonb, ceiling integer) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE item jsonb; previous text:=NULL; current_id text; BEGIN
 IF jsonb_typeof(candidate) IS DISTINCT FROM 'array' OR jsonb_array_length(candidate)>ceiling THEN RETURN false; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(candidate) LOOP
  current_id:=item#>>'{}';
  IF jsonb_typeof(item) IS DISTINCT FROM 'string' OR NOT current_id ~ '^gid://shopify/Publication/[1-9][0-9]{0,30}$' OR (previous IS NOT NULL AND previous COLLATE "C">=current_id COLLATE "C") THEN RETURN false; END IF;
  previous:=current_id;
 END LOOP; RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false; END $_$;

CREATE FUNCTION public.m5_v3_json(candidate jsonb) RETURNS text
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE result text; BEGIN
 CASE jsonb_typeof(candidate)
 WHEN 'object' THEN SELECT '{'||coalesce(string_agg(to_jsonb(key)::text||':'||m5_v3_json(value),',' ORDER BY key COLLATE "C"),'')||'}' INTO result FROM jsonb_each(candidate);
 WHEN 'array' THEN SELECT '['||coalesce(string_agg(m5_v3_json(value),',' ORDER BY ordinality),'')||']' INTO result FROM jsonb_array_elements(candidate) WITH ORDINALITY;
 ELSE result:=candidate::text; END CASE;
 RETURN result;
END $$;

CREATE FUNCTION public.m5_v3_keys(candidate jsonb, required text[], optional text[] DEFAULT ARRAY[]::text[]) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
 SELECT CASE WHEN jsonb_typeof(candidate)='object' THEN coalesce(candidate ?& required AND NOT EXISTS(SELECT FROM jsonb_object_keys(candidate) AS k WHERE NOT k=ANY(required||optional)),false) ELSE false END
$$;

CREATE FUNCTION public.m5_v3_mismatch(candidate jsonb, original jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE result jsonb:='[]'; BEGIN
 IF candidate#>'{effectiveVisibility,publishedPublicationIds}' IS DISTINCT FROM original#>'{effectiveVisibility,publishedPublicationIds}' THEN result:=result||jsonb_build_array('effective_publication_ids'); END IF;
 IF candidate#>'{effectiveVisibility,onlineStore}' IS DISTINCT FROM original#>'{effectiveVisibility,onlineStore}' THEN result:=result||jsonb_build_array('online_store_presence'); END IF;
 IF candidate->>'anchorDigest' IS DISTINCT FROM original->>'anchorDigest' THEN result:=result||jsonb_build_array('effective_anchors'); END IF;
 IF candidate->'visibleScheduledOrStaged'<>'[]'::jsonb THEN result:=result||jsonb_build_array('visible_scheduled_or_staged'); END IF;
 RETURN result;
END $$;

CREATE FUNCTION public.m5_v3_same(candidate jsonb, original jsonb, current_scope jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
 SELECT coalesce(m5_v3_snapshot(candidate) AND m5_v3_snapshot(original)
  AND candidate->'scope'=current_scope AND candidate->>'productId'=original->>'productId'
  AND candidate->>'state'=original->>'state' AND candidate->>'effectiveDigest'=original->>'effectiveDigest'
  AND candidate->'effectiveAnchors'=original->'effectiveAnchors' AND candidate->>'anchorDigest'=original->>'anchorDigest'
  AND candidate->'visibleScheduledOrStaged'='[]'::jsonb AND original->'visibleScheduledOrStaged'='[]'::jsonb,false)
$$;

CREATE FUNCTION public.m5_v3_snapshot(candidate jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE item jsonb; ids jsonb:='[]'; schedules jsonb:='[]'; BEGIN
 IF NOT coalesce(candidate->>'version'='m5-product-availability-snapshot-v3' AND NOT candidate ? 'configuredIntent' AND m5_v3_facts(candidate) AND jsonb_typeof(candidate->'effectiveAnchors')='array' AND jsonb_typeof(candidate->'visibleScheduledOrStaged')='array',false) THEN RETURN false; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(candidate->'effectiveAnchors') LOOP
  IF NOT coalesce(m5_v3_keys(item,ARRAY['publicationId','resolved','productIncluded','autoPublish','supportsFuturePublishing']) AND item->'resolved'='true'::jsonb AND item->'productIncluded'='true'::jsonb AND jsonb_typeof(item->'autoPublish')='boolean' AND jsonb_typeof(item->'supportsFuturePublishing')='boolean',false) THEN RETURN false; END IF;
  ids:=ids||jsonb_build_array(item->>'publicationId');
 END LOOP;
 IF NOT m5_v3_ids(ids,64) OR NOT ids @> (candidate#>'{effectiveVisibility,publishedPublicationIds}') THEN RETURN false; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(candidate#>'{effectiveVisibility,publicationEvidence}') LOOP
  IF item->'isPublished'='false'::jsonb OR (item->>'publishDate')::timestamptz>(candidate->>'receivedAt')::timestamptz THEN schedules:=schedules||jsonb_build_array(item); END IF;
 END LOOP;
 RETURN coalesce(schedules=candidate->'visibleScheduledOrStaged'
  AND candidate->>'anchorDigest'=m5_v3_digest(candidate->'effectiveAnchors')
  AND candidate->>'effectiveDigest'=m5_v3_digest(jsonb_build_object('publishedPublicationIds',candidate#>'{effectiveVisibility,publishedPublicationIds}','onlineStore',candidate#>'{effectiveVisibility,onlineStore}')),false);
EXCEPTION WHEN OTHERS THEN RETURN false; END $$;

CREATE FUNCTION public.valid_availability_v2_audit(candidate jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
 SELECT COALESCE((
  (NOT candidate ? 'acquisitionAcknowledgement' OR (
   candidate#>>'{acquisitionAcknowledgement,version}'='m5-availability-mutation-ack-v2'
   AND candidate#>'{acquisitionAcknowledgement,scope}'=candidate#>'{before,scope}'
   AND candidate#>>'{acquisitionAcknowledgement,productId}'=candidate#>>'{before,productId}'
   AND candidate#>>'{acquisitionAcknowledgement,state}'='unavailable'
   AND jsonb_typeof(candidate#>'{acquisitionAcknowledgement,providerUpdatedAt}')='string'))
  AND (NOT candidate ? 'restorationReceipt' OR (
   candidate#>>'{restorationReceipt,version}'='m5-availability-restoration-receipt-v2'
   AND candidate#>>'{restorationReceipt,kind}' IN ('RESTORED','NOT_DISPATCHED','RESTORATION_PENDING','CONFLICT')
   AND (candidate#>'{restorationReceipt,acknowledgement}'='null'::jsonb OR (
    candidate#>>'{restorationReceipt,acknowledgement,version}'='m5-availability-mutation-ack-v2'
    AND candidate#>'{restorationReceipt,acknowledgement,scope}'=candidate#>'{before,scope}'
    AND candidate#>>'{restorationReceipt,acknowledgement,productId}'=candidate#>>'{before,productId}'
    AND jsonb_typeof(candidate#>'{restorationReceipt,acknowledgement,providerUpdatedAt}')='string'))
   AND (candidate#>'{restorationReceipt,current}'='null'::jsonb OR (
    candidate#>>'{restorationReceipt,current,version}'='m5-product-availability-snapshot-v2'
    AND candidate#>'{restorationReceipt,current,scope}'=candidate#>'{before,scope}'
    AND candidate#>>'{restorationReceipt,current,productId}'=candidate#>>'{before,productId}'))))
 ),false);
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

CREATE TABLE public.m5_activation_state (
    shop_id text NOT NULL,
    config_id text NOT NULL,
    operation_id text NOT NULL,
    kind text DEFAULT 'WAITING_RELEASE'::text NOT NULL,
    hold jsonb,
    evidence_digest text,
    resolution_digest text,
    version bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT m5_014_hold_version CHECK (((hold IS NULL) OR ((NOT ((hold ->> 'version'::text) IS DISTINCT FROM 'm5-availability-hold-v1'::text)) AND (NOT ((hold ->> 'operationId'::text) IS DISTINCT FROM operation_id)) AND (NOT (jsonb_typeof((hold -> 'before'::text)) IS DISTINCT FROM 'object'::text)) AND (NOT ((hold #>> '{before,scope,shopId}'::text[]) IS DISTINCT FROM shop_id))) OR COALESCE(((hold IS NULL) OR ((NOT ((hold ->> 'version'::text) IS DISTINCT FROM 'm5-availability-hold-v2'::text)) AND (NOT ((hold ->> 'operationId'::text) IS DISTINCT FROM operation_id)) AND (NOT (jsonb_typeof((hold -> 'before'::text)) IS DISTINCT FROM 'object'::text)) AND (NOT ((hold #>> '{before,scope,shopId}'::text[]) IS DISTINCT FROM shop_id)) AND (NOT ((hold #>> '{before,version}'::text[]) IS DISTINCT FROM 'm5-product-availability-snapshot-v2'::text)) AND COALESCE(((hold #>> '{before,intentDigest}'::text[]) ~ '^[a-f0-9]{64}$'::text), false) AND COALESCE(((hold #>> '{before,effectiveDigest}'::text[]) ~ '^[a-f0-9]{64}$'::text), false) AND (NOT (jsonb_typeof((hold #> '{before,configuredIntent,includedPublicationIds}'::text[])) IS DISTINCT FROM 'array'::text)) AND (NOT (jsonb_typeof((hold #> '{before,configuredIntent,publicationSettings}'::text[])) IS DISTINCT FROM 'array'::text)) AND (NOT (jsonb_typeof((hold #> '{before,configuredIntent,scheduled}'::text[])) IS DISTINCT FROM 'array'::text)) AND (NOT (jsonb_typeof((hold #> '{before,effectiveVisibility,publishedPublicationIds}'::text[])) IS DISTINCT FROM 'array'::text)) AND (((hold -> 'held'::text) = 'null'::jsonb) OR ((jsonb_typeof((hold -> 'held'::text)) = 'object'::text) AND (NOT ((hold #>> '{held,version}'::text[]) IS DISTINCT FROM 'm5-product-availability-snapshot-v2'::text)) AND (NOT ((hold #> '{held,scope}'::text[]) IS DISTINCT FROM (hold #> '{before,scope}'::text[]))) AND (NOT ((hold #>> '{held,productId}'::text[]) IS DISTINCT FROM (hold #>> '{before,productId}'::text[]))) AND (NOT ((hold #>> '{held,state}'::text[]) IS DISTINCT FROM 'unavailable'::text)) AND (NOT ((hold #> '{held,configuredIntent}'::text[]) IS DISTINCT FROM (hold #> '{before,configuredIntent}'::text[]))) AND (NOT ((hold #>> '{held,intentDigest}'::text[]) IS DISTINCT FROM (hold #>> '{before,intentDigest}'::text[]))) AND ((hold #> '{held,effectiveVisibility,publishedPublicationIds}'::text[]) = '[]'::jsonb) AND ((hold #> '{held,effectiveVisibility,onlineStore}'::text[]) = '{"urlPresent": false, "publishedAtPresent": false}'::jsonb))))), false) OR COALESCE((((hold ->> 'version'::text) = 'm5-availability-hold-v3'::text) AND public.m5_v3_hold(hold) AND ((hold ->> 'operationId'::text) = operation_id) AND ((hold #>> '{before,scope,shopId}'::text[]) = shop_id)), false))),
    CONSTRAINT m5_014_v2_audit CHECK (((hold IS NULL) OR ((hold ->> 'version'::text) <> 'm5-availability-hold-v2'::text) OR public.valid_availability_v2_audit(hold))),
    CONSTRAINT m5_017_claim CHECK (((hold IS NULL) OR ((hold ->> 'version'::text) <> 'm5-availability-hold-v3'::text) OR (kind <> 'RESTORATION_CLAIMED'::text) OR COALESCE((hold ? 'restorationClaim'::text), false))),
    CONSTRAINT m5_abandonment_hold CHECK (((kind <> ALL (ARRAY['ABANDON_CLAIMED'::text, 'ABANDON_RESTORED'::text])) OR ((hold IS NOT NULL) AND (evidence_digest IS NULL) AND (resolution_digest IS NULL) AND ((hold ->> 'version'::text) = 'm5-availability-hold-v3'::text) AND (hold ? 'abandonmentClaim'::text) AND (hold ? 'restorationClaim'::text)))),
    CONSTRAINT m5_activation_state_check CHECK (((kind <> 'RESOLVED'::text) OR (resolution_digest IS NOT NULL))),
    CONSTRAINT m5_activation_state_check2 CHECK (((kind <> ALL (ARRAY['HOLD_INTENT'::text, 'ACQUISITION_PENDING'::text, 'HELD'::text, 'RESTORATION_PENDING'::text, 'RESTORATION_CLAIMED'::text])) OR (hold IS NOT NULL))),
    CONSTRAINT m5_activation_state_check3 CHECK (((kind <> ALL (ARRAY['RESTORATION_PENDING'::text, 'RESTORATION_CLAIMED'::text, 'RESTORED'::text])) OR (evidence_digest IS NOT NULL))),
    CONSTRAINT m5_activation_state_kind_check CHECK ((kind = ANY (ARRAY['WAITING_RELEASE'::text, 'WAITING_HOLD'::text, 'HOLD_INTENT'::text, 'ACQUISITION_PENDING'::text, 'HELD'::text, 'RESTORATION_PENDING'::text, 'RESTORATION_CLAIMED'::text, 'RESTORED'::text, 'RESOLVED'::text, 'OPERATOR_HOLD'::text, 'ABANDON_CLAIMED'::text, 'ABANDON_RESTORED'::text]))),
    CONSTRAINT m5_activation_state_version_check CHECK ((version >= 0))
);

CREATE TABLE public.m5_availability_resolutions (
    shop_id text NOT NULL,
    config_id text NOT NULL,
    operation_id text NOT NULL,
    command_key text NOT NULL,
    resolution_digest text NOT NULL,
    resolution jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT m5_014_resolution_v2_hold_audit CHECK ((((resolution ->> 'version'::text) <> 'm5-availability-resolution-v2'::text) OR COALESCE((public.valid_availability_v2_audit((resolution -> 'originalHold'::text)) AND (((resolution #> '{originalHold,held}'::text[]) = 'null'::jsonb) OR ((jsonb_typeof((resolution #> '{originalHold,held}'::text[])) = 'object'::text) AND ((resolution #>> '{originalHold,held,version}'::text[]) = 'm5-product-availability-snapshot-v2'::text) AND ((resolution #> '{originalHold,held,scope}'::text[]) = (resolution #> '{originalHold,before,scope}'::text[])) AND ((resolution #>> '{originalHold,held,productId}'::text[]) = (resolution #>> '{originalHold,before,productId}'::text[])) AND ((resolution #>> '{originalHold,held,state}'::text[]) = 'unavailable'::text) AND ((resolution #> '{originalHold,held,configuredIntent}'::text[]) = (resolution #> '{originalHold,before,configuredIntent}'::text[])) AND ((resolution #>> '{originalHold,held,intentDigest}'::text[]) = (resolution #>> '{originalHold,before,intentDigest}'::text[])) AND ((resolution #> '{originalHold,held,effectiveVisibility,publishedPublicationIds}'::text[]) = '[]'::jsonb) AND ((resolution #> '{originalHold,held,effectiveVisibility,onlineStore}'::text[]) = '{"urlPresent": false, "publishedAtPresent": false}'::jsonb)))), false))),
    CONSTRAINT m5_014_resolution_version CHECK (
CASE
    WHEN ((resolution ->> 'outcome'::text) = 'PRODUCT_DELETED_OBSERVED'::text) THEN COALESCE((((resolution ->> 'version'::text) = 'm5-availability-resolution-v3'::text) AND ((resolution ->> 'shopId'::text) = shop_id) AND ((resolution ->> 'configId'::text) = config_id) AND ((resolution ->> 'operationId'::text) = operation_id) AND ((resolution ->> 'commandKey'::text) = command_key) AND ((resolution #>> '{currentScope,shopId}'::text[]) = shop_id) AND public.m5_v3_hold((resolution -> 'originalHold'::text)) AND ((resolution #>> '{originalHold,operationId}'::text[]) = operation_id) AND ((resolution #>> '{originalHold,before,scope,shopId}'::text[]) = shop_id) AND ((resolution #>> '{currentScope,shopifyShopId}'::text[]) = (resolution #>> '{originalHold,before,scope,shopifyShopId}'::text[])) AND ((resolution #>> '{currentScope,appClientId}'::text[]) = (resolution #>> '{originalHold,before,scope,appClientId}'::text[])) AND public.m5_v3_keys((resolution -> 'observed'::text), ARRAY['version'::text, 'scope'::text, 'productId'::text, 'observedAt'::text]) AND ((resolution #>> '{observed,version}'::text[]) = 'm5-product-absence-v1'::text) AND ((resolution #> '{observed,scope}'::text[]) = (resolution -> 'currentScope'::text)) AND ((resolution #>> '{observed,productId}'::text[]) = (resolution #>> '{originalHold,before,productId}'::text[])) AND (((resolution -> 'reviewedObservation'::text) - 'observedAt'::text) = ((resolution -> 'observed'::text) - 'observedAt'::text)) AND ((resolution #>> '{decision,version}'::text[]) = 'm5-availability-recovery-decision-v3'::text) AND ((resolution #>> '{decision,outstandingWrites}'::text[]) = 'SETTLED_BY_TRUSTED_OPERATOR'::text) AND ((resolution #>> '{decision,shopId}'::text[]) = shop_id) AND ((resolution #>> '{decision,configId}'::text[]) = config_id) AND ((resolution #>> '{decision,operationId}'::text[]) = operation_id) AND ((resolution #>> '{decision,commandKey}'::text[]) = command_key)), false)
    ELSE (((jsonb_typeof(resolution) = 'object'::text) AND (NOT ((resolution ->> 'version'::text) IS DISTINCT FROM 'm5-availability-resolution-v1'::text)) AND (NOT ((resolution #>> '{originalHold,version}'::text[]) IS DISTINCT FROM 'm5-availability-hold-v1'::text)) AND (NOT ((resolution ->> 'outcome'::text) IS DISTINCT FROM 'ORIGINAL_STATE_OBSERVED'::text)) AND (NOT ((resolution ->> 'shopId'::text) IS DISTINCT FROM shop_id)) AND (NOT ((resolution ->> 'configId'::text) IS DISTINCT FROM config_id)) AND (NOT ((resolution ->> 'operationId'::text) IS DISTINCT FROM operation_id)) AND (NOT ((resolution ->> 'commandKey'::text) IS DISTINCT FROM command_key)) AND (NOT ((resolution #>> '{currentScope,shopId}'::text[]) IS DISTINCT FROM shop_id)) AND (NOT ((resolution #>> '{originalHold,operationId}'::text[]) IS DISTINCT FROM operation_id)) AND (NOT ((resolution #>> '{originalHold,before,scope,shopId}'::text[]) IS DISTINCT FROM shop_id)) AND (NOT ((resolution #>> '{observed,productId}'::text[]) IS DISTINCT FROM (resolution #>> '{originalHold,before,productId}'::text[]))) AND (NOT ((resolution #>> '{observed,state}'::text[]) IS DISTINCT FROM (resolution #>> '{originalHold,before,state}'::text[]))) AND (NOT ((resolution #>> '{observed,visibilityDigest}'::text[]) IS DISTINCT FROM (resolution #>> '{originalHold,before,visibilityDigest}'::text[]))) AND (NOT ((resolution #> '{observed,scope}'::text[]) IS DISTINCT FROM (resolution -> 'currentScope'::text))) AND (NOT ((resolution #>> '{decision,version}'::text[]) IS DISTINCT FROM 'm5-availability-recovery-decision-v1'::text)) AND (NOT ((resolution #>> '{decision,outstandingWrites}'::text[]) IS DISTINCT FROM 'SETTLED_BY_TRUSTED_OPERATOR'::text)) AND (NOT ((resolution #>> '{decision,shopId}'::text[]) IS DISTINCT FROM shop_id)) AND (NOT ((resolution #>> '{decision,configId}'::text[]) IS DISTINCT FROM config_id)) AND (NOT ((resolution #>> '{decision,operationId}'::text[]) IS DISTINCT FROM operation_id)) AND (NOT ((resolution #>> '{decision,commandKey}'::text[]) IS DISTINCT FROM command_key))) OR COALESCE(((jsonb_typeof(resolution) = 'object'::text) AND (NOT ((resolution ->> 'version'::text) IS DISTINCT FROM 'm5-availability-resolution-v2'::text)) AND (NOT ((resolution ->> 'outcome'::text) IS DISTINCT FROM 'ORIGINAL_STATE_OBSERVED'::text)) AND (NOT ((resolution ->> 'shopId'::text) IS DISTINCT FROM shop_id)) AND (NOT ((resolution ->> 'configId'::text) IS DISTINCT FROM config_id)) AND (NOT ((resolution ->> 'operationId'::text) IS DISTINCT FROM operation_id)) AND (NOT ((resolution ->> 'commandKey'::text) IS DISTINCT FROM command_key)) AND (NOT ((resolution #>> '{currentScope,shopId}'::text[]) IS DISTINCT FROM shop_id)) AND (NOT ((resolution #>> '{originalHold,operationId}'::text[]) IS DISTINCT FROM operation_id)) AND (NOT ((resolution #>> '{originalHold,before,scope,shopId}'::text[]) IS DISTINCT FROM shop_id)) AND (NOT ((resolution #>> '{observed,productId}'::text[]) IS DISTINCT FROM (resolution #>> '{originalHold,before,productId}'::text[]))) AND (NOT ((resolution #>> '{observed,state}'::text[]) IS DISTINCT FROM (resolution #>> '{originalHold,before,state}'::text[]))) AND (NOT ((resolution #> '{observed,configuredIntent}'::text[]) IS DISTINCT FROM (resolution #> '{originalHold,before,configuredIntent}'::text[]))) AND (NOT ((resolution #>> '{observed,intentDigest}'::text[]) IS DISTINCT FROM (resolution #>> '{originalHold,before,intentDigest}'::text[]))) AND (NOT ((resolution #>> '{observed,effectiveDigest}'::text[]) IS DISTINCT FROM (resolution #>> '{originalHold,before,effectiveDigest}'::text[]))) AND (NOT ((resolution #> '{observed,effectiveVisibility,publishedPublicationIds}'::text[]) IS DISTINCT FROM (resolution #> '{originalHold,before,effectiveVisibility,publishedPublicationIds}'::text[]))) AND (NOT ((resolution #> '{observed,effectiveVisibility,onlineStore}'::text[]) IS DISTINCT FROM (resolution #> '{originalHold,before,effectiveVisibility,onlineStore}'::text[]))) AND (NOT ((resolution #> '{observed,scope}'::text[]) IS DISTINCT FROM (resolution -> 'currentScope'::text))) AND (NOT ((resolution #>> '{decision,version}'::text[]) IS DISTINCT FROM 'm5-availability-recovery-decision-v2'::text)) AND (NOT ((resolution #>> '{decision,outstandingWrites}'::text[]) IS DISTINCT FROM 'SETTLED_BY_TRUSTED_OPERATOR'::text)) AND (NOT ((resolution #>> '{decision,shopId}'::text[]) IS DISTINCT FROM shop_id)) AND (NOT ((resolution #>> '{decision,configId}'::text[]) IS DISTINCT FROM config_id)) AND (NOT ((resolution #>> '{decision,operationId}'::text[]) IS DISTINCT FROM operation_id)) AND (NOT ((resolution #>> '{decision,commandKey}'::text[]) IS DISTINCT FROM command_key)) AND (NOT ((resolution #>> '{originalHold,version}'::text[]) IS DISTINCT FROM 'm5-availability-hold-v2'::text)) AND (NOT ((resolution #>> '{originalHold,before,version}'::text[]) IS DISTINCT FROM 'm5-product-availability-snapshot-v2'::text)) AND (NOT ((resolution #>> '{observed,version}'::text[]) IS DISTINCT FROM 'm5-product-availability-snapshot-v2'::text)) AND (NOT ((resolution #>> '{reviewedObservation,version}'::text[]) IS DISTINCT FROM 'm5-product-availability-snapshot-v2'::text)) AND (NOT ((resolution #> '{reviewedObservation,scope}'::text[]) IS DISTINCT FROM (resolution -> 'currentScope'::text))) AND (NOT ((resolution #>> '{reviewedObservation,productId}'::text[]) IS DISTINCT FROM (resolution #>> '{observed,productId}'::text[]))) AND (NOT ((resolution #>> '{reviewedObservation,state}'::text[]) IS DISTINCT FROM (resolution #>> '{observed,state}'::text[]))) AND (NOT ((resolution #> '{reviewedObservation,configuredIntent}'::text[]) IS DISTINCT FROM (resolution #> '{observed,configuredIntent}'::text[]))) AND (NOT ((resolution #>> '{reviewedObservation,effectiveDigest}'::text[]) IS DISTINCT FROM (resolution #>> '{observed,effectiveDigest}'::text[])))), false) OR COALESCE((((resolution ->> 'version'::text) = 'm5-availability-resolution-v3'::text) AND ((resolution ->> 'outcome'::text) = 'ORIGINAL_STATE_OBSERVED'::text) AND ((resolution ->> 'shopId'::text) = shop_id) AND ((resolution ->> 'configId'::text) = config_id) AND ((resolution ->> 'operationId'::text) = operation_id) AND ((resolution ->> 'commandKey'::text) = command_key) AND ((resolution #>> '{currentScope,shopId}'::text[]) = shop_id) AND public.m5_v3_hold((resolution -> 'originalHold'::text)) AND ((resolution #>> '{originalHold,operationId}'::text[]) = operation_id) AND ((resolution #>> '{originalHold,before,scope,shopId}'::text[]) = shop_id) AND ((resolution #>> '{currentScope,shopifyShopId}'::text[]) = (resolution #>> '{originalHold,before,scope,shopifyShopId}'::text[])) AND ((resolution #>> '{currentScope,appClientId}'::text[]) = (resolution #>> '{originalHold,before,scope,appClientId}'::text[])) AND public.m5_v3_same((resolution -> 'observed'::text), (resolution #> '{originalHold,before}'::text[]), (resolution -> 'currentScope'::text)) AND public.m5_v3_same((resolution -> 'reviewedObservation'::text), (resolution -> 'observed'::text), (resolution -> 'currentScope'::text)) AND ((resolution #>> '{decision,version}'::text[]) = 'm5-availability-recovery-decision-v3'::text) AND ((resolution #>> '{decision,outstandingWrites}'::text[]) = 'SETTLED_BY_TRUSTED_OPERATOR'::text) AND ((resolution #>> '{decision,shopId}'::text[]) = shop_id) AND ((resolution #>> '{decision,configId}'::text[]) = config_id) AND ((resolution #>> '{decision,operationId}'::text[]) = operation_id) AND ((resolution #>> '{decision,commandKey}'::text[]) = command_key)), false))
END),
    CONSTRAINT m5_availability_resolutions_command_key_check CHECK ((command_key ~ '^[A-Za-z0-9_-]{1,128}$'::text)),
    CONSTRAINT m5_availability_resolutions_resolution_digest_check CHECK ((resolution_digest ~ '^[a-f0-9]{64}$'::text))
);

CREATE TABLE public.m5_publication_abandonment_audit (
    shop_id text NOT NULL,
    config_id text NOT NULL,
    operation_id text NOT NULL,
    activation_version bigint NOT NULL,
    event text NOT NULL,
    from_kind text NOT NULL,
    to_kind text NOT NULL,
    hold jsonb,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT m5_publication_abandonment_audit_activation_version_check CHECK ((activation_version > 0)),
    CONSTRAINT m5_publication_abandonment_audit_detail_check CHECK (((jsonb_typeof(detail) = 'object'::text) AND (length((detail)::text) <= 1024))),
    CONSTRAINT m5_publication_abandonment_audit_event_check CHECK ((event = ANY (ARRAY['CLAIMED'::text, 'RECEIPT'::text, 'RESTORED'::text, 'FLAGGED'::text])))
);

CREATE TABLE public.m5_restoration_no_dispatch_consumptions (
    shop_id text NOT NULL,
    config_id text NOT NULL,
    operation_id text NOT NULL,
    receipt_digest text NOT NULL,
    original_claim jsonb NOT NULL,
    original_receipt jsonb CONSTRAINT m5_restoration_no_dispatch_consumptio_original_receipt_not_null NOT NULL,
    consumed_claim jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT m5_restoration_no_dispatch_consumptions_check CHECK ((receipt_digest = public.m5_v3_digest(original_receipt))),
    CONSTRAINT m5_restoration_no_dispatch_consumptions_check1 CHECK (((consumed_claim - 'settledNoDispatchReceiptDigest'::text) = (original_claim - 'settledNoDispatchReceiptDigest'::text))),
    CONSTRAINT m5_restoration_no_dispatch_consumptions_check2 CHECK (((consumed_claim ->> 'settledNoDispatchReceiptDigest'::text) = receipt_digest)),
    CONSTRAINT m5_restoration_no_dispatch_consumptions_original_receipt_check CHECK ((((original_receipt ->> 'kind'::text) = 'NOT_DISPATCHED'::text) AND ((original_receipt -> 'acknowledgement'::text) = 'null'::jsonb) AND (NOT (original_receipt ? 'compensation'::text)))),
    CONSTRAINT m5_restoration_no_dispatch_consumptions_receipt_digest_check CHECK ((receipt_digest ~ '^[a-f0-9]{64}$'::text))
);

ALTER TABLE ONLY public.m5_activation_state
    ADD CONSTRAINT m5_activation_state_pkey PRIMARY KEY (shop_id, config_id, operation_id);

ALTER TABLE ONLY public.m5_availability_resolutions
    ADD CONSTRAINT m5_availability_resolutions_pkey PRIMARY KEY (shop_id, config_id, operation_id);

ALTER TABLE ONLY public.m5_availability_resolutions
    ADD CONSTRAINT m5_availability_resolutions_shop_id_command_key_key UNIQUE (shop_id, command_key);

ALTER TABLE ONLY public.m5_availability_resolutions
    ADD CONSTRAINT m5_availability_resolutions_shop_id_config_id_operation_id__key UNIQUE (shop_id, config_id, operation_id, resolution_digest);

ALTER TABLE ONLY public.m5_publication_abandonment_audit
    ADD CONSTRAINT m5_publication_abandonment_audit_pkey PRIMARY KEY (shop_id, config_id, operation_id, activation_version);

ALTER TABLE ONLY public.m5_restoration_no_dispatch_consumptions
    ADD CONSTRAINT m5_restoration_no_dispatch_consumptions_pkey PRIMARY KEY (shop_id, config_id, operation_id, receipt_digest);

CREATE UNIQUE INDEX m5_activation_operator_command_key ON public.m5_activation_state USING btree (shop_id, ((hold #>> '{abandonmentClaim,commandKey}'::text[]))) WHERE ((hold #>> '{abandonmentClaim,commandKey}'::text[]) IS NOT NULL);
CREATE INDEX m5_activation_unresolved_hold ON public.m5_activation_state USING btree (shop_id, config_id) WHERE ((hold IS NOT NULL) AND (kind <> ALL (ARRAY['RESTORED'::text, 'RESOLVED'::text, 'ABANDON_RESTORED'::text])));

INSERT INTO public.m5_activation_state (shop_id, config_id, operation_id, kind, evidence_digest)
SELECT shop_id, config_id, operation_id, 'RESTORED', evidence_digest FROM public.m5_activation_evidence;

ALTER TABLE public.publication_operations ADD COLUMN availability_resolved_at timestamp with time zone;
CREATE INDEX m5_current_publication_visible_idx ON public.publication_operations USING btree (shop_id, config_id, installation_generation, operation_sequence DESC) WHERE ((availability_resolved_at IS NULL) OR (status = 'activated'::text));
DROP TRIGGER publication_operations_transition_guard ON public.publication_operations;
CREATE TRIGGER publication_operations_transition_guard BEFORE UPDATE ON public.publication_operations FOR EACH ROW WHEN (((to_jsonb(old.*) - 'availability_resolved_at'::text) IS DISTINCT FROM (to_jsonb(new.*) - 'availability_resolved_at'::text))) EXECUTE FUNCTION public.enforce_publication_transition();

ALTER TABLE public.m4_publication_progress
  ADD COLUMN prior_mode text CHECK (prior_mode = ANY (ARRAY['required'::text, 'optional'::text])),
  ADD COLUMN retry_count integer DEFAULT 0 NOT NULL CHECK (retry_count >= 0 AND retry_count <= 3),
  DROP CONSTRAINT m4_publication_progress_phase_check,
  ADD CONSTRAINT m4_publication_progress_phase_check CHECK ((phase = ANY (ARRAY['prepared'::text, 'shop-config-written'::text, 'pending-written'::text, 'policy-written'::text, 'ready-written'::text, 'activation-pending'::text, 'conflict'::text, 'operator-hold'::text, 'active'::text, 'abandoned'::text])));

CREATE OR REPLACE FUNCTION public.enforce_m4_publication_progress() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF (NEW.shop_id, NEW.config_id, NEW.operation_id, NEW.mode,
      NEW.prior_registration_digest, NEW.prior_policy_digest, NEW.prior_public_config_digest, NEW.prior_mode)
     IS DISTINCT FROM
     (OLD.shop_id, OLD.config_id, OLD.operation_id, OLD.mode,
      OLD.prior_registration_digest, OLD.prior_policy_digest, OLD.prior_public_config_digest, OLD.prior_mode) THEN
    RAISE EXCEPTION 'publication progress identity and prior state are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'publication progress version must advance by one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.phase = 'abandoned' THEN
    RAISE EXCEPTION 'abandoned publication progress is terminal' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.phase IN ('conflict', 'operator-hold', 'active') AND NEW.phase <> OLD.phase THEN
    RAISE EXCEPTION 'terminal publication progress cannot advance'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.phase <> OLD.phase AND NOT (
    (OLD.phase = 'prepared' AND NEW.phase IN ('shop-config-written', 'abandoned')) OR
    (OLD.phase = 'shop-config-written' AND NEW.phase = 'pending-written') OR
    (OLD.phase = 'pending-written' AND NEW.phase = 'policy-written') OR
    (OLD.phase = 'policy-written' AND NEW.phase = 'ready-written') OR
    (OLD.phase = 'ready-written' AND NEW.phase IN ('activation-pending', 'active')) OR
    (OLD.phase = 'activation-pending' AND NEW.phase = 'active') OR
    NEW.phase IN ('conflict', 'operator-hold')
  ) THEN
    RAISE EXCEPTION 'invalid publication progress transition' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_m5_activation_binding() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.phase = 'active' AND OLD.phase <> 'active' AND EXISTS (
    SELECT 1 FROM m5_activation_state WHERE shop_id=NEW.shop_id AND config_id=NEW.config_id AND operation_id=NEW.operation_id
  ) AND NOT EXISTS (
    SELECT 1 FROM m5_activation_evidence e JOIN publication_operations o USING (shop_id, config_id, operation_id)
    JOIN installation_generations i ON i.shop_id=o.shop_id AND i.generation=o.installation_generation
    JOIN product_configs c ON c.shop_id=o.shop_id AND c.config_id=o.config_id
    WHERE e.shop_id=NEW.shop_id AND e.config_id=NEW.config_id AND e.operation_id=NEW.operation_id
      AND e.evidence_digest=NEW.activation_evidence AND e.revision_id=o.revision_id
      AND e.operation_sequence=o.operation_sequence AND e.operation_sequence=c.publication_sequence
      AND e.installation_generation=o.installation_generation AND e.authorization_generation=i.authorization_generation
      AND e.authorization_epoch=i.authorization_epoch
  ) THEN RAISE EXCEPTION 'M5 activation evidence binding missing' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.publication_is_live(p_shop_id text, p_config_id text, p_effective bigint, p_latest bigint) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT p_effective = p_latest OR (p_effective < p_latest AND p_latest - p_effective = (
    SELECT count(*) FROM public.publication_operations o
    JOIN public.m5_activation_state a USING (shop_id, config_id, operation_id)
    WHERE o.shop_id = p_shop_id AND o.config_id = p_config_id
      AND o.operation_sequence > p_effective AND o.operation_sequence <= p_latest
      AND o.status = 'failed' AND o.availability_resolved_at IS NOT NULL AND a.kind = 'ABANDON_RESTORED'))
$$;

ALTER TABLE public.m5_activation_evidence
  DROP CONSTRAINT m5_activation_evidence_evidence_check1,
  ADD CONSTRAINT m5_014_evidence_v2_audit CHECK ((((evidence ->> 'version'::text) <> 'm5-activation-evidence-v2'::text) OR ((evidence -> 'hold'::text) = 'null'::jsonb) OR public.valid_availability_v2_audit((evidence -> 'hold'::text)))),
  ADD CONSTRAINT m5_014_evidence_v2_hold CHECK ((((evidence ->> 'version'::text) <> 'm5-activation-evidence-v2'::text) OR COALESCE(((((evidence ->> 'admissionClass'::text) = 'SAME_MODE'::text) AND ((evidence -> 'hold'::text) = 'null'::jsonb) AND ((evidence -> 'holdObservation'::text) = 'null'::jsonb)) OR (((evidence ->> 'admissionClass'::text) = ANY (ARRAY['FIRST_PUBLICATION'::text, 'MODE_CHANGE'::text])) AND ((evidence #>> '{hold,version}'::text[]) = 'm5-availability-hold-v2'::text) AND ((evidence #>> '{hold,operationId}'::text[]) = operation_id) AND ((evidence #>> '{hold,before,version}'::text[]) = 'm5-product-availability-snapshot-v2'::text) AND ((evidence #>> '{hold,held,version}'::text[]) = 'm5-product-availability-snapshot-v2'::text) AND ((evidence #>> '{holdObservation,version}'::text[]) = 'm5-product-availability-snapshot-v2'::text) AND ((evidence #>> '{hold,before,scope,shopId}'::text[]) = shop_id) AND ((evidence #>> '{hold,before,scope,installationGeneration}'::text[]) = (installation_generation)::text) AND ((evidence #>> '{hold,before,scope,appClientId}'::text[]) = (evidence #>> '{functionObservation,appClientId}'::text[])) AND ((evidence #> '{hold,held,scope}'::text[]) = (evidence #> '{hold,before,scope}'::text[])) AND ((evidence #> '{holdObservation,scope}'::text[]) = (evidence #> '{hold,before,scope}'::text[])) AND COALESCE(((evidence #>> '{hold,before,productId}'::text[]) ~ '^gid://shopify/Product/[1-9][0-9]{0,30}$'::text), false) AND ((evidence #>> '{hold,held,productId}'::text[]) = (evidence #>> '{hold,before,productId}'::text[])) AND ((evidence #>> '{holdObservation,productId}'::text[]) = (evidence #>> '{hold,before,productId}'::text[])) AND ((evidence #>> '{hold,held,state}'::text[]) = 'unavailable'::text) AND ((evidence #>> '{holdObservation,state}'::text[]) = 'unavailable'::text) AND (jsonb_typeof((evidence #> '{hold,before,providerUpdatedAt}'::text[])) = 'string'::text) AND (jsonb_typeof((evidence #> '{hold,held,providerUpdatedAt}'::text[])) = 'string'::text) AND (jsonb_typeof((evidence #> '{holdObservation,providerUpdatedAt}'::text[])) = 'string'::text) AND (jsonb_typeof((evidence #> '{hold,before,configuredIntent}'::text[])) = 'object'::text) AND ((evidence #> '{hold,before,configuredIntent,scheduled}'::text[]) = '[]'::jsonb) AND ((evidence #> '{hold,held,configuredIntent}'::text[]) = (evidence #> '{hold,before,configuredIntent}'::text[])) AND ((evidence #> '{holdObservation,configuredIntent}'::text[]) = (evidence #> '{hold,before,configuredIntent}'::text[])) AND COALESCE(((evidence #>> '{hold,before,intentDigest}'::text[]) ~ '^[a-f0-9]{64}$'::text), false) AND ((evidence #>> '{hold,held,intentDigest}'::text[]) = (evidence #>> '{hold,before,intentDigest}'::text[])) AND ((evidence #>> '{holdObservation,intentDigest}'::text[]) = (evidence #>> '{hold,before,intentDigest}'::text[])) AND COALESCE(((evidence #>> '{hold,held,effectiveDigest}'::text[]) ~ '^[a-f0-9]{64}$'::text), false) AND ((evidence #>> '{holdObservation,effectiveDigest}'::text[]) = (evidence #>> '{hold,held,effectiveDigest}'::text[])) AND ((evidence #> '{hold,held,effectiveVisibility,publishedPublicationIds}'::text[]) = '[]'::jsonb) AND ((evidence #> '{holdObservation,effectiveVisibility,publishedPublicationIds}'::text[]) = '[]'::jsonb) AND ((evidence #> '{hold,held,effectiveVisibility,onlineStore}'::text[]) = '{"urlPresent": false, "publishedAtPresent": false}'::jsonb) AND ((evidence #> '{holdObservation,effectiveVisibility,onlineStore}'::text[]) = '{"urlPresent": false, "publishedAtPresent": false}'::jsonb))), false))),
  ADD CONSTRAINT m5_017_evidence_v3_hold CHECK ((((evidence ->> 'version'::text) <> 'm5-activation-evidence-v3'::text) OR COALESCE(((((evidence ->> 'admissionClass'::text) = 'SAME_MODE'::text) AND ((evidence -> 'hold'::text) = 'null'::jsonb) AND ((evidence -> 'holdObservation'::text) = 'null'::jsonb)) OR (((evidence ->> 'admissionClass'::text) = ANY (ARRAY['FIRST_PUBLICATION'::text, 'MODE_CHANGE'::text])) AND public.m5_v3_hold((evidence -> 'hold'::text)) AND ((evidence #>> '{hold,operationId}'::text[]) = operation_id) AND ((evidence #>> '{hold,before,scope,shopId}'::text[]) = shop_id) AND ((evidence #>> '{hold,before,scope,installationGeneration}'::text[]) = (installation_generation)::text) AND ((evidence #>> '{hold,before,scope,appClientId}'::text[]) = (evidence #>> '{functionObservation,appClientId}'::text[])) AND ((evidence #> '{hold,before,visibleScheduledOrStaged}'::text[]) = '[]'::jsonb) AND public.m5_v3_held((evidence #> '{hold,held}'::text[]), (evidence #> '{hold,before}'::text[])) AND public.m5_v3_held((evidence -> 'holdObservation'::text), (evidence #> '{hold,before}'::text[])) AND public.m5_v3_same((evidence -> 'holdObservation'::text), (evidence #> '{hold,held}'::text[]), (evidence #> '{hold,before,scope}'::text[])))), false))) NOT VALID,
  ADD CONSTRAINT m5_activation_evidence_evidence_check1 CHECK ((COALESCE(((evidence ->> 'admissionClass'::text) = ANY (ARRAY['FIRST_PUBLICATION'::text, 'MODE_CHANGE'::text, 'SAME_MODE'::text])), false) AND COALESCE(((evidence ->> 'revisionHash'::text) ~ '^[a-f0-9]{64}$'::text), false) AND COALESCE(((evidence ->> 'desiredProjectionDigest'::text) ~ '^[a-f0-9]{64}$'::text), false) AND (NOT ((evidence ->> 'observedProjectionDigest'::text) IS DISTINCT FROM (evidence ->> 'desiredProjectionDigest'::text))) AND COALESCE(((evidence ->> 'artifactEvidenceDigest'::text) ~ '^[a-f0-9]{64}$'::text), false) AND COALESCE(((evidence ->> 'functionObservationDigest'::text) ~ '^[a-f0-9]{64}$'::text), false) AND COALESCE((length((evidence ->> 'artifactEvidenceRef'::text)) > 0), false) AND COALESCE((jsonb_typeof((evidence -> 'functionObservation'::text)) = 'object'::text), false) AND COALESCE(((length((evidence ->> 'createdAt'::text)) > 0) AND (length((evidence ->> 'projectionObservedAt'::text)) > 0)), false) AND ((((evidence ->> 'admissionClass'::text) = 'SAME_MODE'::text) AND ((evidence -> 'hold'::text) = 'null'::jsonb) AND ((evidence -> 'holdObservation'::text) = 'null'::jsonb)) OR (((evidence ->> 'admissionClass'::text) <> 'SAME_MODE'::text) AND (jsonb_typeof((evidence -> 'hold'::text)) = 'object'::text) AND (jsonb_typeof((evidence -> 'holdObservation'::text)) = 'object'::text))))) NOT VALID;

ALTER TABLE ONLY public.m5_activation_state
    ADD CONSTRAINT m5_activation_state_shop_id_config_id_operation_id_evidenc_fkey FOREIGN KEY (shop_id, config_id, operation_id, evidence_digest) REFERENCES public.m5_activation_evidence(shop_id, config_id, operation_id, evidence_digest);
ALTER TABLE ONLY public.m5_activation_state
    ADD CONSTRAINT m5_activation_state_shop_id_config_id_operation_id_fkey FOREIGN KEY (shop_id, config_id, operation_id) REFERENCES public.publication_operations(shop_id, config_id, operation_id);
ALTER TABLE ONLY public.m5_activation_state
    ADD CONSTRAINT m5_activation_state_shop_id_config_id_operation_id_resolut_fkey FOREIGN KEY (shop_id, config_id, operation_id, resolution_digest) REFERENCES public.m5_availability_resolutions(shop_id, config_id, operation_id, resolution_digest);
ALTER TABLE ONLY public.m5_availability_resolutions
    ADD CONSTRAINT m5_availability_resolutions_shop_id_config_id_operation_id_fkey FOREIGN KEY (shop_id, config_id, operation_id) REFERENCES public.publication_operations(shop_id, config_id, operation_id);
ALTER TABLE ONLY public.m5_publication_abandonment_audit
    ADD CONSTRAINT m5_publication_abandonment_au_shop_id_config_id_operation__fkey FOREIGN KEY (shop_id, config_id, operation_id) REFERENCES public.publication_operations(shop_id, config_id, operation_id);
ALTER TABLE ONLY public.m5_restoration_no_dispatch_consumptions
    ADD CONSTRAINT m5_restoration_no_dispatch_co_shop_id_config_id_operation__fkey FOREIGN KEY (shop_id, config_id, operation_id) REFERENCES public.publication_operations(shop_id, config_id, operation_id) ON DELETE CASCADE;

CREATE TRIGGER m5_activation_abandonment_guard BEFORE UPDATE ON public.m5_activation_state FOR EACH ROW WHEN (((old.kind IS DISTINCT FROM new.kind) AND (new.kind = ANY (ARRAY['ABANDON_CLAIMED'::text, 'ABANDON_RESTORED'::text])))) EXECUTE FUNCTION public.enforce_activation_abandonment();
CREATE TRIGGER m5_activation_operator_claim_guard BEFORE UPDATE ON public.m5_activation_state FOR EACH ROW WHEN (((old.kind = 'OPERATOR_HOLD'::text) AND (new.kind = 'ABANDON_CLAIMED'::text))) EXECUTE FUNCTION public.enforce_operator_abandonment_claim();
CREATE TRIGGER m5_activation_state_guard BEFORE UPDATE ON public.m5_activation_state FOR EACH ROW EXECUTE FUNCTION public.enforce_activation_state();
CREATE TRIGGER m5_activation_v2_audit_guard BEFORE UPDATE ON public.m5_activation_state FOR EACH ROW EXECUTE FUNCTION public.enforce_activation_v2_audit();
CREATE TRIGGER m5_activation_v3_audit_guard BEFORE INSERT OR UPDATE ON public.m5_activation_state FOR EACH ROW EXECUTE FUNCTION public.enforce_activation_v3_audit();
CREATE TRIGGER m5_availability_resolution_immutable BEFORE DELETE OR UPDATE ON public.m5_availability_resolutions FOR EACH ROW EXECUTE FUNCTION public.reject_activation_evidence_mutation();
CREATE TRIGGER m5_resolution_v3_product_guard BEFORE INSERT ON public.m5_availability_resolutions FOR EACH ROW EXECUTE FUNCTION public.enforce_v3_product_binding();
CREATE TRIGGER m5_publication_abandonment_audit_immutable BEFORE DELETE OR UPDATE ON public.m5_publication_abandonment_audit FOR EACH ROW EXECUTE FUNCTION public.guard_publication_abandonment_audit();
CREATE TRIGGER m5_restoration_no_dispatch_immutable BEFORE UPDATE ON public.m5_restoration_no_dispatch_consumptions FOR EACH ROW EXECUTE FUNCTION public.guard_restoration_no_dispatch_audit();
CREATE TRIGGER m4_publication_progress_abandonment_guard BEFORE UPDATE ON public.m4_publication_progress FOR EACH ROW EXECUTE FUNCTION public.enforce_publication_abandonment_freeze();
CREATE TRIGGER m5_evidence_v3_product_guard BEFORE INSERT ON public.m5_activation_evidence FOR EACH ROW EXECUTE FUNCTION public.enforce_v3_product_binding();
CREATE TRIGGER publication_availability_marker_guard BEFORE INSERT OR UPDATE ON public.publication_operations FOR EACH ROW EXECUTE FUNCTION public.enforce_availability_resolution_marker();
CREATE TRIGGER publication_operations_abandonment_guard BEFORE UPDATE ON public.publication_operations FOR EACH ROW EXECUTE FUNCTION public.enforce_publication_abandonment_freeze();

ALTER TABLE public.m5_publication_abandonment_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.m5_restoration_no_dispatch_consumptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION public.enforce_activation_abandonment() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enforce_activation_state_before_abandonment() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enforce_activation_v3_audit_before_abandonment() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enforce_availability_resolution_marker_before_abandonment() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enforce_m4_publication_progress_before_abandonment() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enforce_operator_abandonment_claim() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enforce_publication_abandonment_freeze() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_publication_abandonment_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.m5_operator_claim_abandoned_hold(p_shop_id text, p_config_id text, p_operation_id text, p_expected_version bigint, p_command_key text, p_inspect_digest text) FROM PUBLIC;

DO $do$
DECLARE definition text := pg_get_functiondef('public.finalize_shop_privacy_generation(text,bigint,integer)'::regprocedure);
  before text := $x$   ('m5_activation_evidence', 'exact', 'true'),
$x$;
BEGIN
  IF position(before IN definition) = 0 THEN RAISE EXCEPTION 'Unexpected shop erasure function'; END IF;
  EXECUTE replace(definition, before, $x$   ('m5_activation_state', 'operation', 'true'),
   ('m5_activation_evidence', 'exact', 'true'),
   ('m5_availability_resolutions', 'operation', 'true'),
   ('m5_publication_abandonment_audit', 'operation', 'true'),
$x$);
END $do$;

CREATE VIEW public.m5_operator_holds WITH (security_barrier='true') AS
 SELECT shop_id,
    config_id,
    operation_id,
    kind,
    updated_at
   FROM public.m5_activation_state
  WHERE ((kind = 'OPERATOR_HOLD'::text) AND (hold IS NOT NULL));
REVOKE ALL ON public.m5_operator_holds FROM PUBLIC;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    GRANT SELECT (kind) ON public.m5_operator_holds TO insignia_monitor;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_publication_operator') THEN
    GRANT EXECUTE ON FUNCTION public.m5_operator_claim_abandoned_hold(text,text,text,bigint,text,text)
      TO insignia_publication_operator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT ON public.m5_activation_state, public.m5_availability_resolutions TO insignia_queue_consume;
    GRANT UPDATE(kind, version, hold) ON public.m5_activation_state TO insignia_queue_consume;
    GRANT INSERT(prior_mode), UPDATE(phase, version) ON public.m4_publication_progress TO insignia_queue_consume;
    GRANT UPDATE(status, failed_at, failure_class, availability_resolved_at) ON public.publication_operations
      TO insignia_queue_consume;
    GRANT DELETE ON public.m5_current_publication_pointer TO insignia_queue_consume;
  END IF;
END $$;
