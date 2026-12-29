-- migrate:up
-- "I've sent it" on the dashboard: an owner wrote to a store about a problem (specification §13.4). `subject` is the
-- problem, and `new_value` says which occurrence of it: {"to": "sent" or "again", "kind", "since"}. It needs no reason.
-- Additive for web and the worker, which never read the table.
ALTER TABLE public.operator_changes
  DROP CONSTRAINT operator_changes_action_check,
  DROP CONSTRAINT operator_changes_check,
  ADD CONSTRAINT operator_changes_action_check CHECK (action IN ('feature_setting', 'store_exception', 'test_store',
    'statistics_off', 'failed_work_retry', 'order_problem_handled', 'store_asked')),
  ADD CONSTRAINT operator_changes_check CHECK (reason IS NOT NULL
    OR action IN ('failed_work_retry', 'order_problem_handled', 'store_asked'));

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.operator_changes WHERE action = 'store_asked') THEN
    RAISE EXCEPTION 'without these rows nobody knows which stores we wrote to';
  END IF;
END $$;
ALTER TABLE public.operator_changes
  DROP CONSTRAINT operator_changes_action_check,
  DROP CONSTRAINT operator_changes_check,
  ADD CONSTRAINT operator_changes_action_check CHECK (action IN ('feature_setting', 'store_exception', 'test_store',
    'statistics_off', 'failed_work_retry', 'order_problem_handled')),
  ADD CONSTRAINT operator_changes_check CHECK (reason IS NOT NULL
    OR action IN ('failed_work_retry', 'order_problem_handled'));
