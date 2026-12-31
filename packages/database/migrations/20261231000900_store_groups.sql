-- migrate:up
-- Groups of stores, giving a feature to many stores at once, and pausing a feature (specification §6.6).
-- Apply it before the new images, which read `paused` for every shopper. Images from before it keep working, but don't
-- know a pause. The grants are also in scripts/database/dashboard-role.sql.

-- A name on hand-picked stores, for the dashboard only. A group gives nothing by itself.
CREATE TABLE public.store_groups (
  group_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (name ~ '^\S(.*\S)?$' AND name !~ '[[:cntrl:]]' AND char_length(name) <= 60)
);
CREATE UNIQUE INDEX store_groups_name ON public.store_groups (lower(name));
CREATE TABLE public.store_group_members (
  group_id uuid NOT NULL REFERENCES public.store_groups(group_id) ON DELETE CASCADE,
  shop_id text NOT NULL REFERENCES public.shops(shop_id),
  PRIMARY KEY (group_id, shop_id)
);
CREATE INDEX store_group_members_shop ON public.store_group_members (shop_id);
REVOKE ALL ON public.store_groups, public.store_group_members FROM PUBLIC;

-- Paused: only a plan gives the feature. The audience and the exceptions stay as they are, for when it is resumed.
ALTER TABLE public.feature_settings ADD COLUMN paused boolean NOT NULL DEFAULT false;

-- changed_at: of the transaction, so that the lines of stores that were changed at once have the same.
-- reason: chosen stores or their group say enough. The dashboard still asks one for turning a feature off at one store.
-- group_id: when stores were given a feature by group. The log holds no name, so none outlives its group here.
ALTER TABLE public.operator_changes
  ALTER COLUMN changed_at SET DEFAULT now(),
  ADD COLUMN group_id uuid REFERENCES public.store_groups(group_id) ON DELETE SET NULL,
  DROP CONSTRAINT operator_changes_action_check,
  ADD CONSTRAINT operator_changes_action_check CHECK (action IN ('feature_setting', 'feature_pause', 'store_exception',
    'test_store', 'statistics_off', 'failed_work_retry', 'order_problem_handled', 'store_asked')),
  DROP CONSTRAINT operator_changes_check,
  ADD CONSTRAINT operator_changes_check CHECK (reason IS NOT NULL
    OR action IN ('failed_work_retry', 'order_problem_handled', 'store_asked', 'store_exception'));

CREATE OR REPLACE FUNCTION public.erase_store_switches_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_generation bigint;
BEGIN
  SELECT s.current_generation INTO current_generation FROM public.shops s WHERE s.shop_id = NEW.shop_id FOR UPDATE;
  IF NEW.installation_generation <> current_generation THEN RETURN NEW; END IF;
  UPDATE public.installation_generations i SET development_store = true WHERE i.shop_id = NEW.shop_id
    AND EXISTS (SELECT 1 FROM public.test_stores t WHERE t.shop_id = NEW.shop_id);
  DELETE FROM public.store_exceptions WHERE shop_id = NEW.shop_id;
  DELETE FROM public.test_stores WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_group_members WHERE shop_id = NEW.shop_id;
  DELETE FROM public.operator_changes WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_plans WHERE shop_id = NEW.shop_id;
  RETURN NEW;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_dashboard') THEN
    GRANT SELECT, INSERT (name), UPDATE (name), DELETE ON public.store_groups TO insignia_dashboard;
    GRANT SELECT, INSERT, DELETE ON public.store_group_members TO insignia_dashboard;
    GRANT INSERT (group_id) ON public.operator_changes TO insignia_dashboard;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.feature_settings WHERE paused) THEN
    RAISE EXCEPTION 'without this column every store that had a paused feature gets it back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.store_groups)
    OR EXISTS (SELECT 1 FROM public.operator_changes WHERE action = 'feature_pause') THEN
    RAISE EXCEPTION 'without these rows nobody knows the groups, nor when a feature was paused';
  END IF;
  IF EXISTS (SELECT 1 FROM public.operator_changes WHERE action = 'store_exception' AND reason IS NULL) THEN
    RAISE EXCEPTION 'the rule from before asks a reason, and lines about chosen stores have none';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.erase_store_switches_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_generation bigint;
BEGIN
  SELECT s.current_generation INTO current_generation FROM public.shops s WHERE s.shop_id = NEW.shop_id FOR UPDATE;
  IF NEW.installation_generation <> current_generation THEN RETURN NEW; END IF;
  UPDATE public.installation_generations i SET development_store = true WHERE i.shop_id = NEW.shop_id
    AND EXISTS (SELECT 1 FROM public.test_stores t WHERE t.shop_id = NEW.shop_id);
  DELETE FROM public.store_exceptions WHERE shop_id = NEW.shop_id;
  DELETE FROM public.test_stores WHERE shop_id = NEW.shop_id;
  DELETE FROM public.operator_changes WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_plans WHERE shop_id = NEW.shop_id;
  RETURN NEW;
END $$;
ALTER TABLE public.operator_changes
  ALTER COLUMN changed_at SET DEFAULT clock_timestamp(),
  DROP COLUMN group_id,
  DROP CONSTRAINT operator_changes_action_check,
  ADD CONSTRAINT operator_changes_action_check CHECK (action IN ('feature_setting', 'store_exception', 'test_store',
    'statistics_off', 'failed_work_retry', 'order_problem_handled', 'store_asked')),
  DROP CONSTRAINT operator_changes_check,
  ADD CONSTRAINT operator_changes_check CHECK (reason IS NOT NULL
    OR action IN ('failed_work_retry', 'order_problem_handled', 'store_asked'));
ALTER TABLE public.feature_settings DROP COLUMN paused;
DROP TABLE public.store_group_members, public.store_groups;
