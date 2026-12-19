-- Restarts the erasure recovery and finalizer that pause.sql stopped (README.md in this directory). Schema owner; see the operating model for permission:
-- every shop the preflight selects is erased from the worker's next pass, which runs every 30 seconds.
-- Grants exactly what pause.sql revoked.
\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL lock_timeout='5s';
GRANT EXECUTE ON FUNCTION public.recover_pending_uninstall_privacy(integer) TO insignia_worker,insignia_queue_consume;
GRANT EXECUTE ON FUNCTION public.finalize_pending_shop_privacy(integer) TO insignia_queue_consume;
COMMIT;
