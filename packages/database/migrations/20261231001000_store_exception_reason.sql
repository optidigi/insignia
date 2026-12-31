-- migrate:up
-- Giving a feature to chosen stores, or taking it back, asks no reason: the stores or their group say enough
-- (specification §6.6). The dashboard still asks one for a change at a single store.
-- Additive for web and the worker, which never read the table.
ALTER TABLE public.operator_changes
  DROP CONSTRAINT operator_changes_check,
  ADD CONSTRAINT operator_changes_check CHECK (reason IS NOT NULL
    OR action IN ('failed_work_retry', 'order_problem_handled', 'store_asked', 'store_exception'));

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.operator_changes WHERE action = 'store_exception' AND reason IS NULL) THEN
    RAISE EXCEPTION 'without this rule the log can''t keep what was given to many stores';
  END IF;
END $$;
ALTER TABLE public.operator_changes
  DROP CONSTRAINT operator_changes_check,
  ADD CONSTRAINT operator_changes_check CHECK (reason IS NOT NULL
    OR action IN ('failed_work_retry', 'order_problem_handled', 'store_asked'));
