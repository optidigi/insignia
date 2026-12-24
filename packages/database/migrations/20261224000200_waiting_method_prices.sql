-- migrate:up
-- A method price saved while a product is being published, taken off or put back on sale waits here, and goes live when
-- that ends (docs/architecture/publication-flow.md). It holds the price of that save, as
-- {"<method id>": {"amount","currency","by"}}: a later save that changes only a name must not move an older price.
-- Additive: images before this migration never read or write the column.
ALTER TABLE public.product_configs
  ADD COLUMN waiting_prices jsonb
    CHECK (waiting_prices IS NULL OR (jsonb_typeof(waiting_prices) = 'object' AND waiting_prices <> '{}'::jsonb));
CREATE INDEX product_configs_waiting_prices ON public.product_configs (shop_id, config_id)
  WHERE waiting_prices IS NOT NULL;
-- The worker puts a waiting price live when nobody's request did (the same grants are in scripts/worker/queue-roles.sql).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT ON public.config_revisions, public.config_revision_geometry, public.config_revision_presentation,
      public.config_revision_preview_assets, public.merchant_preview_assets TO insignia_queue_consume;
    GRANT INSERT(shop_id, config_id, revision_id, schema_version, published_value, content_hash, created_by_ref, created_at)
      ON public.config_revisions TO insignia_queue_consume;
    GRANT INSERT(shop_id, config_id, revision_id, schema_version, mode, geometry_value, content_hash)
      ON public.config_revision_geometry TO insignia_queue_consume;
    GRANT INSERT(shop_id, config_id, revision_id, schema_version, presentation_value, content_hash,
      source_draft_version, source_installation_generation) ON public.config_revision_presentation TO insignia_queue_consume;
    GRANT INSERT(shop_id, config_id, revision_id, installation_generation, product_id, image_revision_id, asset_id)
      ON public.config_revision_preview_assets TO insignia_queue_consume;
    GRANT INSERT(shop_id, config_id, operation_id, revision_id, installation_generation, operation_sequence,
      expected_projection, expected_projection_digest, status, acknowledged_at, observed_at, observed_projection,
      observed_projection_digest, activated_at) ON public.publication_operations TO insignia_queue_consume;
    GRANT INSERT(shop_id, config_id, operation_id, phase, mode, prior_mode, last_observed, last_observed_at,
      activation_evidence) ON public.m4_publication_progress TO insignia_queue_consume;
    GRANT UPDATE(publication_sequence, waiting_prices) ON public.product_configs TO insignia_queue_consume;
    GRANT UPDATE(revision_id, source_draft_version, updated_at) ON public.m5_current_publication_pointer
      TO insignia_queue_consume;
    -- The trigger that checks a version's photos locks them.
    GRANT UPDATE(updated_at) ON public.merchant_preview_assets TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
-- Run only after images that use it are gone. A price that still waits goes live with the product's next publish.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    REVOKE SELECT ON public.config_revisions, public.config_revision_geometry, public.config_revision_presentation,
      public.config_revision_preview_assets, public.merchant_preview_assets FROM insignia_queue_consume;
    REVOKE INSERT(shop_id, config_id, revision_id, schema_version, published_value, content_hash, created_by_ref, created_at)
      ON public.config_revisions FROM insignia_queue_consume;
    REVOKE INSERT(shop_id, config_id, revision_id, schema_version, mode, geometry_value, content_hash)
      ON public.config_revision_geometry FROM insignia_queue_consume;
    REVOKE INSERT(shop_id, config_id, revision_id, schema_version, presentation_value, content_hash,
      source_draft_version, source_installation_generation) ON public.config_revision_presentation FROM insignia_queue_consume;
    REVOKE INSERT(shop_id, config_id, revision_id, installation_generation, product_id, image_revision_id, asset_id)
      ON public.config_revision_preview_assets FROM insignia_queue_consume;
    REVOKE INSERT(shop_id, config_id, operation_id, revision_id, installation_generation, operation_sequence,
      expected_projection, expected_projection_digest, status, acknowledged_at, observed_at, observed_projection,
      observed_projection_digest, activated_at) ON public.publication_operations FROM insignia_queue_consume;
    REVOKE INSERT(shop_id, config_id, operation_id, phase, mode, prior_mode, last_observed, last_observed_at,
      activation_evidence) ON public.m4_publication_progress FROM insignia_queue_consume;
    REVOKE UPDATE(publication_sequence) ON public.product_configs FROM insignia_queue_consume;
    REVOKE UPDATE(revision_id, source_draft_version, updated_at) ON public.m5_current_publication_pointer
      FROM insignia_queue_consume;
    REVOKE UPDATE(updated_at) ON public.merchant_preview_assets FROM insignia_queue_consume;
  END IF;
END $$;
DROP INDEX public.product_configs_waiting_prices;
ALTER TABLE public.product_configs DROP COLUMN waiting_prices;
