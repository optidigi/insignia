-- Pauses the worker's shop erasure recovery and finalizer (README.md in this directory, step 3). Schema owner; a
-- production write: see the operating model for permission. It does not stop the direct staging of a new shop/redact for a shop uninstalled in its
-- first installation.
-- Recovery is granted twice: to insignia_worker and to insignia_queue_consume, whose member the worker is.
-- All three grants must go: the first recovery pass already deletes rows when it writes a fence, before any finalizer runs.
\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL lock_timeout='5s';
REVOKE EXECUTE ON FUNCTION public.recover_pending_uninstall_privacy(integer) FROM insignia_worker,insignia_queue_consume;
REVOKE EXECUTE ON FUNCTION public.finalize_pending_shop_privacy(integer) FROM insignia_queue_consume;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles r CROSS JOIN pg_proc p WHERE NOT r.rolsuper AND r.oid<>p.proowner
   AND p.oid IN ('public.recover_pending_uninstall_privacy(integer)'::regprocedure,'public.finalize_pending_shop_privacy(integer)'::regprocedure)
   AND has_function_privilege(r.oid,p.oid,'EXECUTE'))
 THEN RAISE EXCEPTION 'shop erasure recovery or the finalizer is still reachable through another grant'; END IF;
END $$;
COMMIT;
-- A pass that started before the revoke may still be running. Expect 0 before relying on the pause.
SELECT 'running_erasure|'||count(*) FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state<>'idle'
 AND query ~ '(recover_pending_uninstall_privacy|finalize_pending_shop_privacy)';
