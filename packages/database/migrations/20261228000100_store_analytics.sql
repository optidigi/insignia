-- migrate:up
-- Usage tracking (specification §13.3). PostHog knows a store only by a random ID that exists nowhere else, so deleting
-- this row cuts the link for good.
--   * secret: turns a staff member into a random-looking person ID.
--   * plan: the last plan seen, so that a change is reported once.
-- Additive: images before this migration never read or write either table.
CREATE TABLE public.store_analytics (
  shop_id text PRIMARY KEY REFERENCES public.shops(shop_id),
  analytics_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  secret bytea NOT NULL CHECK (octet_length(secret) = 32),
  plan text CHECK (plan IN ('none', 'free', 'standard', 'pro'))
);
-- What PostHog still has to delete. It names no store.
--   * next_attempt_at: the first is a day later, because PostHog deletes only events that arrived before the request.
--   * requested_at: the monitor reports a deletion that takes too long.
CREATE TABLE public.analytics_deletions (
  analytics_id uuid PRIMARY KEY,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '1 day',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);
REVOKE ALL ON public.store_analytics, public.analytics_deletions FROM PUBLIC;

-- The other fence triggers refuse an erasure that isn't allowed. A store that came back keeps its row.
CREATE FUNCTION public.erase_store_analytics_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_generation bigint;
BEGIN
  SELECT s.current_generation INTO current_generation FROM public.shops s WHERE s.shop_id = NEW.shop_id FOR UPDATE;
  IF NEW.installation_generation <> current_generation THEN RETURN NEW; END IF;
  WITH erased AS (DELETE FROM public.store_analytics WHERE shop_id = NEW.shop_id RETURNING analytics_id)
  INSERT INTO public.analytics_deletions (analytics_id) SELECT analytics_id FROM erased ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.erase_store_analytics_for_shop_privacy() FROM PUBLIC;
CREATE TRIGGER erase_store_analytics_shop_privacy AFTER INSERT ON public.shop_privacy_fences
  FOR EACH ROW EXECUTE FUNCTION public.erase_store_analytics_for_shop_privacy();

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT, INSERT(shop_id, secret), UPDATE(plan) ON public.store_analytics TO insignia_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT, INSERT(shop_id, secret) ON public.store_analytics TO insignia_queue_consume;
    GRANT SELECT, UPDATE(next_attempt_at, attempts), DELETE ON public.analytics_deletions TO insignia_queue_consume;
    GRANT SELECT(shop_id, installation_generation) ON public.shop_privacy_fences TO insignia_queue_consume;
  END IF;
  -- Same grant as deployment/alerts/monitor-grants.sql.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_monitor') THEN
    GRANT SELECT (requested_at) ON public.analytics_deletions TO insignia_monitor;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.analytics_deletions) OR EXISTS (SELECT 1 FROM public.store_analytics) THEN
    RAISE EXCEPTION 'these rows are the only way to find a store in PostHog';
  END IF;
END $$;
DROP TRIGGER erase_store_analytics_shop_privacy ON public.shop_privacy_fences;
DROP FUNCTION public.erase_store_analytics_for_shop_privacy();
DROP TABLE public.analytics_deletions, public.store_analytics;
