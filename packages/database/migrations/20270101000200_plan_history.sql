-- migrate:up
-- Every change of a store's plan, until when a store that stops still pays, and the reason a store chose when it left
-- (specification §6.6). Apply it before the new images, which write `stops_at` and `uninstall_reason`. Images from before
-- it keep working, and their plan changes are kept too, because the database itself adds the rows.
-- The dashboard's grants are also in scripts/database/dashboard-role.sql, web's in
-- deployment/m8-journey/web-runtime-grants.sql.

-- One row per change, with both sides, so that sums stay right when the store is gone.
--   * from_plan, from_paid: null in the row that a store with a plan got from this migration, where counting starts.
--   * shop_id: emptied by the store's erasure. Then test_store says what the store itself can't anymore, and changed_at
--     is only the day: the exact moment would match the installation that ended then.
CREATE TABLE public.plan_changes (
  change_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  changed_at timestamptz NOT NULL,
  shop_id text REFERENCES public.shops(shop_id),
  from_plan text CHECK (from_plan IN ('none', 'free', 'standard', 'pro')),
  from_paid boolean,
  to_plan text NOT NULL CHECK (to_plan IN ('none', 'free', 'standard', 'pro')),
  to_paid boolean NOT NULL,
  test_store boolean,
  CHECK ((from_plan IS NULL) = (from_paid IS NULL)),
  CHECK ((from_plan, from_paid) IS DISTINCT FROM (to_plan, to_paid)),
  CHECK ((shop_id IS NULL) = (test_store IS NOT NULL))
);
CREATE INDEX plan_changes_shop ON public.plan_changes (shop_id, changed_at);
REVOKE ALL ON public.plan_changes FROM PUBLIC;

-- Until when a store pays whose plan ends by itself. Null while it goes on.
ALTER TABLE public.store_plans ADD COLUMN stops_at timestamptz;
-- One of the application's codes (`UNINSTALL_REASONS`), never the merchant's own words. It outlives the erasure, as the
-- dates beside it do.
ALTER TABLE public.installation_generations ADD COLUMN uninstall_reason text
  CHECK (uninstall_reason IN ('features', 'too_expensive', 'not_using', 'closing_or_pausing', 'testing_apps',
    'not_working', 'support', 'other'));

INSERT INTO public.plan_changes (changed_at, shop_id, to_plan, to_paid)
SELECT now(), p.shop_id, p.plan, p.paid
FROM public.store_plans p JOIN public.shops s ON s.shop_id = p.shop_id
JOIN public.installation_generations i ON i.shop_id = s.shop_id AND i.generation = s.current_generation
WHERE p.plan <> 'none' AND p.paid IS NOT NULL AND i.deactivated_at IS NULL;

-- Compares with the last row, not with the plan before: after an uninstall that is 'none', while `store_plans` still has
-- the plan. An answer about an installation that ended adds nothing.
CREATE FUNCTION public.record_plan_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE last_plan text; last_paid boolean; last_at timestamptz;
BEGIN
  SELECT c.to_plan, c.to_paid, c.changed_at INTO last_plan, last_paid, last_at FROM (
    SELECT to_plan, to_paid, changed_at FROM public.plan_changes WHERE shop_id = NEW.shop_id
    UNION ALL SELECT 'none', false, '-infinity' ORDER BY changed_at DESC LIMIT 1) c;
  IF (last_plan, last_paid) IS DISTINCT FROM (NEW.plan, NEW.paid) AND NEW.paid IS NOT NULL AND last_at < NEW.seen_at
    AND EXISTS (SELECT 1 FROM public.shops s JOIN public.installation_generations i
      ON i.shop_id = s.shop_id AND i.generation = s.current_generation
      WHERE s.shop_id = NEW.shop_id AND i.deactivated_at IS NULL) THEN
    INSERT INTO public.plan_changes (changed_at, shop_id, from_plan, from_paid, to_plan, to_paid)
      VALUES (NEW.seen_at, NEW.shop_id, last_plan, last_paid, NEW.plan, NEW.paid);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.record_plan_change() FROM PUBLIC;
CREATE TRIGGER record_plan_change AFTER INSERT OR UPDATE ON public.store_plans
  FOR EACH ROW EXECUTE FUNCTION public.record_plan_change();

CREATE FUNCTION public.record_uninstalled_plan() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO public.plan_changes (changed_at, shop_id, from_plan, from_paid, to_plan, to_paid)
    SELECT NEW.deactivated_at, NEW.shop_id, c.to_plan, true, 'none', false
    FROM (SELECT to_plan, to_paid FROM public.plan_changes WHERE shop_id = NEW.shop_id
      ORDER BY changed_at DESC LIMIT 1) c WHERE c.to_paid;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.record_uninstalled_plan() FROM PUBLIC;
CREATE TRIGGER record_uninstalled_plan AFTER UPDATE OF deactivated_at ON public.installation_generations
  FOR EACH ROW WHEN (OLD.deactivated_at IS NULL AND NEW.deactivated_at IS NOT NULL)
  EXECUTE FUNCTION public.record_uninstalled_plan();

CREATE OR REPLACE FUNCTION public.erase_store_switches_for_shop_privacy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_generation bigint;
BEGIN
  SELECT s.current_generation INTO current_generation FROM public.shops s WHERE s.shop_id = NEW.shop_id FOR UPDATE;
  IF NEW.installation_generation <> current_generation THEN RETURN NEW; END IF;
  UPDATE public.installation_generations i SET development_store = true WHERE i.shop_id = NEW.shop_id
    AND EXISTS (SELECT 1 FROM public.test_stores t WHERE t.shop_id = NEW.shop_id);
  UPDATE public.plan_changes SET shop_id = NULL, changed_at = date_trunc('day', changed_at, 'UTC'),
    test_store = coalesce((SELECT i.development_store FROM public.installation_generations i
      WHERE i.shop_id = NEW.shop_id AND i.development_store IS NOT NULL ORDER BY i.generation DESC LIMIT 1), false)
    WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_exceptions WHERE shop_id = NEW.shop_id;
  DELETE FROM public.test_stores WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_group_members WHERE shop_id = NEW.shop_id;
  DELETE FROM public.operator_changes WHERE shop_id = NEW.shop_id;
  DELETE FROM public.store_plans WHERE shop_id = NEW.shop_id;
  RETURN NEW;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT UPDATE(stops_at) ON public.store_plans TO insignia_runtime;
    GRANT UPDATE(uninstall_reason) ON public.installation_generations TO insignia_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_dashboard') THEN
    GRANT SELECT ON public.plan_changes TO insignia_dashboard;
    GRANT SELECT (uninstall_reason) ON public.installation_generations TO insignia_dashboard;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.plan_changes WHERE from_plan IS NOT NULL OR shop_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.installation_generations WHERE uninstall_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'without these rows nobody knows the income of the past, nor why stores left';
  END IF;
END $$;
DROP TRIGGER record_uninstalled_plan ON public.installation_generations;
DROP FUNCTION public.record_uninstalled_plan();
DROP TRIGGER record_plan_change ON public.store_plans;
DROP FUNCTION public.record_plan_change();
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
ALTER TABLE public.installation_generations DROP COLUMN uninstall_reason;
ALTER TABLE public.store_plans DROP COLUMN stops_at;
DROP TABLE public.plan_changes;
