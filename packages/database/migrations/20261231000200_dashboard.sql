-- migrate:up
-- What the owners' dashboard may not read or do through grants on the tables themselves. Its role and other grants are
-- in scripts/database/dashboard-role.sql.
-- Additive: images before this migration never use either of them.

-- A product's title sits in its setup, next to the design. Removed setups are left out. `live` is the definition of
-- packages/database/src/repositories/config-summary.ts.
CREATE VIEW public.dashboard_products WITH (security_barrier) AS
SELECT c.shop_id, c.config_id,
  left(c.draft_value#>>'{selectedSetup,product,title}', 300) AS title,
  CASE
    WHEN c.shopify_deleted_at IS NOT NULL THEN 'deleted'
    WHEN p.live THEN CASE WHEN p.in_effect THEN 'live' ELSE 'off' END
    WHEN u.updated_at < clock_timestamp() - interval '10 minutes' THEN 'stopped'
    WHEN u.updated_at IS NOT NULL THEN 'publishing'
    ELSE 'draft'
  END AS state,
  greatest(c.updated_at, c.shopify_deleted_at) AS changed_at
FROM public.product_configs c
JOIN public.shops s ON s.shop_id = c.shop_id
LEFT JOIN public.unfinished_publications u ON u.shop_id = c.shop_id AND u.config_id = c.config_id
CROSS JOIN LATERAL (
  SELECT coalesce(bool_or(o.expected_projection->>'mode' IS DISTINCT FROM 'optional'), false) AS in_effect,
    coalesce(bool_or(o.status = 'activated' AND o.revision_id = c.effective_revision_id
      AND public.publication_is_live(c.shop_id, c.config_id, o.operation_sequence, c.publication_sequence)
      AND o.observed_projection = o.expected_projection
      AND o.observed_projection_digest = o.expected_projection_digest), false) AS live
  FROM public.publication_operations o
  WHERE o.shop_id = c.shop_id AND o.config_id = c.config_id AND o.operation_id = c.effective_operation_id
    AND o.installation_generation = s.current_generation
) p
WHERE p.in_effect OR c.draft_value ? 'selectedSetup'
  OR c.draft_value->'methods' IS DISTINCT FROM '[]'::jsonb OR c.draft_value->'placements' IS DISTINCT FROM '[]'::jsonb;

-- A staff member or a store objects by email. The dashboard may not read or write the preferences and the IDs in
-- PostHog themselves. False when nothing changed, also when there is no such store or its data is erased.
--   * erase: PostHog also deletes what it already has.
CREATE FUNCTION public.turn_statistics_off(store text, erase boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE changed boolean;
BEGIN
  PERFORM 1 FROM public.shops s WHERE s.shop_id = store FOR KEY SHARE;
  -- Only a new statement sees an erasure that the first one waited for.
  PERFORM 1 FROM public.shops s WHERE s.shop_id = store AND NOT EXISTS (
    SELECT 1 FROM public.shop_privacy_fences f
    WHERE f.shop_id = s.shop_id AND f.installation_generation = s.current_generation);
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.merchant_preferences AS p (shop_id, usage_statistics, usage_statistics_version)
    VALUES (store, false, 1)
    ON CONFLICT (shop_id) DO UPDATE SET usage_statistics = false,
      usage_statistics_version = p.usage_statistics_version + 1, updated_at = clock_timestamp()
      WHERE p.usage_statistics;
  changed := FOUND;
  -- The same lock as a count that is being written (store-analytics.ts), so none can follow the removal.
  PERFORM pg_advisory_xact_lock(hashtextextended('designer-days:' || store, 0));
  DELETE FROM public.designer_days WHERE shop_id = store;
  IF erase THEN
    WITH erased AS (DELETE FROM public.store_analytics WHERE shop_id = store RETURNING analytics_id)
      INSERT INTO public.analytics_deletions (analytics_id) SELECT analytics_id FROM erased;
    changed := changed OR FOUND;
  END IF;
  RETURN changed;
END $$;
REVOKE ALL ON public.dashboard_products FROM PUBLIC;
REVOKE ALL ON FUNCTION public.turn_statistics_off(text, boolean) FROM PUBLIC;

-- migrate:down
DROP FUNCTION public.turn_statistics_off(text, boolean);
DROP VIEW public.dashboard_products;
