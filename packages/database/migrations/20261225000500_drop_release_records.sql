-- migrate:up
-- Web and worker check the store themselves, so nothing writes or reads release records and activation evidence.
-- Apply after the images: those from before the store check still need both (runbook, rollback limits).
ALTER TABLE public.m4_publication_progress DROP COLUMN activation_evidence;
DROP TABLE public.m5_activation_evidence, public.trusted_release_records;
DROP FUNCTION public.reject_activation_evidence_mutation(), public.forbid_trusted_release_rewrite();

DO $do$
DECLARE definition text := pg_get_functiondef('public.finalize_shop_privacy_generation(text,bigint,integer)'::regprocedure);
  entry text;
BEGIN
  FOREACH entry IN ARRAY ARRAY[$x$   ('trusted_release_records', 'exact', 'true'),
$x$, $x$   ('m5_activation_evidence', 'exact', 'true'),
$x$] LOOP
    IF position(entry IN definition) = 0 THEN RAISE EXCEPTION 'Unexpected shop erasure function'; END IF;
    definition := replace(definition, entry, '');
  END LOOP;
  EXECUTE definition;
END $do$;

-- migrate:down
-- The tables come back empty and without the grants of the release verifier's own roles.
ALTER TABLE public.m4_publication_progress ADD COLUMN activation_evidence text;
SET LOCAL search_path = public;

CREATE TABLE m5_activation_evidence (
  shop_id text NOT NULL,
  config_id text NOT NULL,
  operation_id text NOT NULL,
  revision_id text NOT NULL,
  installation_generation bigint NOT NULL,
  operation_sequence bigint NOT NULL CHECK (operation_sequence > 0),
  authorization_generation uuid NOT NULL,
  authorization_epoch bigint NOT NULL CHECK (authorization_epoch BETWEEN 0 AND 4294967295),
  selected_key_id integer NOT NULL CHECK (selected_key_id BETWEEN 1 AND 65535),
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (shop_id, config_id, operation_id),
  UNIQUE (shop_id, config_id, operation_id, evidence_digest),
  FOREIGN KEY (shop_id, config_id, operation_id) REFERENCES publication_operations(shop_id, config_id, operation_id),
  FOREIGN KEY (shop_id, config_id, revision_id) REFERENCES config_revisions(shop_id, config_id, revision_id),
  FOREIGN KEY (shop_id, installation_generation, selected_key_id) REFERENCES signing_keys(shop_id, installation_generation, key_id),
  CONSTRAINT m5_014_evidence_version CHECK (COALESCE(jsonb_typeof(evidence) = 'object'
    AND evidence->>'version' IN ('m5-activation-evidence-v1', 'm5-activation-evidence-v2', 'm5-activation-evidence-v3'), false)),
  CONSTRAINT m5_014_evidence_identity CHECK (COALESCE(evidence->>'shopId' = shop_id
    AND evidence->>'configId' = config_id
    AND evidence->>'operationId' = operation_id
    AND evidence->>'revisionId' = revision_id
    AND evidence->>'installationGeneration' = installation_generation::text
    AND evidence->>'operationSequence' = operation_sequence::text
    AND evidence->>'authorizationGeneration' = authorization_generation::text
    AND evidence->'authorizationEpoch' = to_jsonb(authorization_epoch)
    AND evidence->'selectedKeyId' = to_jsonb(selected_key_id)
    AND evidence->>'decisionVersion' = right(evidence->>'version', 1), false)),
  CONSTRAINT m5_activation_evidence_evidence_check1 CHECK (
    COALESCE(evidence->>'revisionHash' ~ '^[a-f0-9]{64}$', false)
    AND COALESCE(evidence->>'desiredProjectionDigest' ~ '^[a-f0-9]{64}$', false)
    AND evidence->>'observedProjectionDigest' IS NOT DISTINCT FROM evidence->>'desiredProjectionDigest'
    AND COALESCE(evidence->>'artifactEvidenceDigest' ~ '^[a-f0-9]{64}$', false)
    AND COALESCE(evidence->>'functionObservationDigest' ~ '^[a-f0-9]{64}$', false)
    AND COALESCE(length(evidence->>'artifactEvidenceRef') > 0, false)
    AND COALESCE(jsonb_typeof(evidence->'functionObservation') = 'object', false)
    AND COALESCE(length(evidence->>'createdAt') > 0 AND length(evidence->>'projectionObservedAt') > 0, false)
  )
);
CREATE FUNCTION reject_activation_evidence_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF public.shop_privacy_delete_scope(OLD.shop_id) THEN RETURN OLD; END IF;
 END IF;
  RAISE EXCEPTION 'activation evidence is immutable' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
CREATE TRIGGER m5_activation_evidence_immutable BEFORE UPDATE OR DELETE ON m5_activation_evidence
  FOR EACH ROW EXECUTE FUNCTION reject_activation_evidence_mutation();

CREATE TABLE trusted_release_records (
  record_seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  record_id text PRIMARY KEY CHECK (record_id ~ '^[A-Za-z0-9][A-Za-z0-9:/._-]{0,255}$'),
  shop_id text NOT NULL,
  installation_generation bigint NOT NULL CHECK (installation_generation > 0),
  app_client_id text NOT NULL CHECK (app_client_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  active_app_version_ref text NOT NULL CHECK (active_app_version_ref ~ '^[A-Za-z0-9][A-Za-z0-9:/._-]{0,255}$'),
  expected_build jsonb NOT NULL CHECK (jsonb_typeof(expected_build) = 'object'),
  trusted_record jsonb NOT NULL CHECK (jsonb_typeof(trusted_record) = 'object'),
  active_version_observed_at timestamptz NOT NULL CHECK (isfinite(active_version_observed_at)),
  active_version_evidence_sha256 text NOT NULL CHECK (active_version_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (shop_id, installation_generation) REFERENCES installation_generations(shop_id, generation),
  CHECK (active_version_observed_at <= created_at),
  CHECK (coalesce(trusted_record->>'version', '') = 'm5-trusted-release-v1'),
  CHECK (coalesce(trusted_record->>'recordId', '') = record_id),
  CHECK (coalesce(trusted_record->>'activeAppVersionRef', '') = active_app_version_ref),
  CHECK (coalesce(trusted_record->'attestation'->>'evidenceKind', '') = 'RELEASE_BOUND'),
  CHECK (coalesce(trusted_record->'attestation'->>'appVersionRef', '') = active_app_version_ref),
  CHECK (coalesce(trusted_record->'attestation'->>'shopId', '') = shop_id),
  CHECK (coalesce(trusted_record->'attestation'->>'installationGeneration', '') = installation_generation::text),
  CHECK (coalesce(trusted_record->'attestation'->>'appClientId', '') = app_client_id),
  CHECK ((trusted_record->'attestation'->>'observedAt')::timestamptz IS NOT DISTINCT FROM active_version_observed_at),
  CHECK (coalesce(expected_build->>'appVersionRef', '') = active_app_version_ref),
  CHECK (coalesce(expected_build->>'shopId', '') = shop_id),
  CHECK (coalesce(expected_build->>'installationGeneration', '') = installation_generation::text),
  CHECK (coalesce(expected_build->>'appClientId', '') = app_client_id)
);
CREATE INDEX trusted_release_scope_order ON trusted_release_records(shop_id, installation_generation, app_client_id, record_seq DESC);
CREATE INDEX trusted_release_active_observation ON trusted_release_records(app_client_id, active_version_observed_at DESC);
CREATE FUNCTION forbid_trusted_release_rewrite() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF TG_OP='DELETE' AND TG_RELID='public.trusted_release_records'::regclass
   AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class
                                   WHERE oid='public.shop_privacy_finalization'::regclass)) THEN
   IF public.shop_privacy_delete_scope(OLD.shop_id,OLD.installation_generation::text) THEN RETURN OLD; END IF;
 END IF;
 RAISE EXCEPTION 'trusted release evidence is append-only' USING ERRCODE='check_violation';
END $$;
CREATE TRIGGER trusted_release_no_rewrite BEFORE UPDATE OR DELETE ON trusted_release_records
  FOR EACH ROW EXECUTE FUNCTION forbid_trusted_release_rewrite();
CREATE TRIGGER trusted_release_no_truncate BEFORE TRUNCATE ON trusted_release_records
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_trusted_release_rewrite();

DO $do$
DECLARE definition text := pg_get_functiondef('public.finalize_shop_privacy_generation(text,bigint,integer)'::regprocedure);
  entry text := $x$   ('m5_current_publication_pointer', 'exact', 'true'),
$x$;
BEGIN
  IF position(entry IN definition) = 0 THEN RAISE EXCEPTION 'Unexpected shop erasure function'; END IF;
  EXECUTE replace(definition, entry, $x$   ('trusted_release_records', 'exact', 'true'),
$x$ || entry || $x$   ('m5_activation_evidence', 'exact', 'true'),
$x$);
END $do$;
