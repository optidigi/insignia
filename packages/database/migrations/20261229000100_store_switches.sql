-- migrate:up
-- What a store may use on top of its plan (specification §6.6). The dashboard writes the first four tables; web and
-- worker only read them. Without rows the plan decides, as before.
-- Additive: images before this migration never read or write any of them.

-- Who gets a feature. No row: by plan. The names are the application's (`SWITCHABLE_FEATURES`).
CREATE TABLE public.feature_settings (
  feature text PRIMARY KEY CHECK (feature ~ '^[a-z0-9.-]{1,64}$'),
  audience text NOT NULL CHECK (audience IN ('plan', 'test_stores', 'everyone'))
);
-- One store's own answer, which wins until it ends. For `included-products`, places without a value means no limit.
CREATE TABLE public.store_exceptions (
  shop_id text NOT NULL REFERENCES public.shops(shop_id),
  name text NOT NULL CHECK (name ~ '^[a-z0-9.-]{1,64}$'),
  allowed boolean NOT NULL,
  places integer CHECK (places BETWEEN 1 AND 1000),
  ends_at timestamptz CHECK (isfinite(ends_at)),
  PRIMARY KEY (shop_id, name),
  CHECK (CASE WHEN name = 'included-products' THEN allowed ELSE places IS NULL END)
);
CREATE TABLE public.test_stores (
  shop_id text PRIMARY KEY REFERENCES public.shops(shop_id)
);
-- Everything that is changed from the dashboard, by whom and why. Rows are only added. Only a second try or a problem
-- marked as handled needs no reason.
--   * subject: what the change is about, such as the name of a feature.
CREATE TABLE public.operator_changes (
  change_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  operator text NOT NULL CHECK (operator ~ '^\S+@\S+$' AND char_length(operator) <= 254),
  shop_id text REFERENCES public.shops(shop_id),
  action text NOT NULL CHECK (action IN ('feature_setting', 'store_exception', 'test_store', 'statistics_off',
    'failed_work_retry', 'order_problem_handled')),
  subject text CHECK (char_length(subject) BETWEEN 1 AND 200),
  old_value jsonb,
  new_value jsonb,
  reason text CHECK (reason ~ '\S' AND char_length(reason) <= 500),
  CHECK (reason IS NOT NULL OR action IN ('failed_work_retry', 'order_problem_handled'))
);
CREATE INDEX operator_changes_shop ON public.operator_changes (shop_id, change_id);
-- The last plan Shopify told about each store, and when. Web keeps it up to date; it grants nothing.
CREATE TABLE public.store_plans (
  shop_id text PRIMARY KEY REFERENCES public.shops(shop_id),
  plan text NOT NULL CHECK (plan IN ('none', 'free', 'standard', 'pro')),
  seen_at timestamptz NOT NULL
);
REVOKE ALL ON public.feature_settings, public.store_exceptions, public.test_stores, public.operator_changes,
  public.store_plans FROM PUBLIC;

-- The other fence triggers refuse an erasure that isn't allowed. A store that came back keeps its rows.
CREATE FUNCTION public.erase_store_switches_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_generation bigint;
BEGIN
  SELECT s.current_generation INTO current_generation FROM public.shops s WHERE s.shop_id = NEW.shop_id FOR UPDATE;
  IF NEW.installation_generation <> current_generation THEN RETURN NEW; END IF;
  DELETE FROM public.store_exceptions WHERE shop_id = NEW.shop_id;
  DELETE FROM public.test_stores WHERE shop_id = NEW.shop_id;
  DELETE FROM public.operator_changes WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_plans WHERE shop_id = NEW.shop_id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.erase_store_switches_for_shop_privacy() FROM PUBLIC;
CREATE TRIGGER erase_store_switches_shop_privacy AFTER INSERT ON public.shop_privacy_fences
  FOR EACH ROW EXECUTE FUNCTION public.erase_store_switches_for_shop_privacy();

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT ON public.feature_settings, public.store_exceptions, public.test_stores TO insignia_runtime;
    GRANT SELECT, INSERT, UPDATE(plan, seen_at) ON public.store_plans TO insignia_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT ON public.test_stores, public.store_plans TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.store_exceptions) OR EXISTS (SELECT 1 FROM public.operator_changes) THEN
    RAISE EXCEPTION 'without these rows every store falls back to its plan, and nobody knows who changed what';
  END IF;
END $$;
DROP TRIGGER erase_store_switches_shop_privacy ON public.shop_privacy_fences;
DROP FUNCTION public.erase_store_switches_for_shop_privacy();
DROP TABLE public.store_plans, public.operator_changes, public.test_stores, public.store_exceptions, public.feature_settings;
