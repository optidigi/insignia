-- Runs the worker's erasure passes in an isolated copy, where no worker runs (README.md in this directory, step 4).
-- NEVER for staging or production: it erases. It runs only on a server started as a practice copy (step 4 sets
-- insignia.practice_copy) that no runtime login is connected to.
\set ON_ERROR_STOP 1
DO $$ BEGIN
 IF current_setting('insignia.practice_copy',true) IS DISTINCT FROM 'on'
 THEN RAISE EXCEPTION 'this server was not started as a practice copy'; END IF;
 IF EXISTS(SELECT 1 FROM pg_stat_activity a JOIN pg_roles r ON r.oid=a.usesysid
   WHERE a.datname=current_database() AND a.backend_type='client backend' AND NOT r.rolsuper)
 THEN RAISE EXCEPTION 'this is a live database, not an isolated copy'; END IF;
END $$;
DO $$ DECLARE decided integer; summary jsonb; cleaned integer; idle integer:=0; BEGIN
 FOR pass IN 1..1000 LOOP
  SET LOCAL ROLE insignia_worker;
  decided:=public.recover_pending_uninstall_privacy(100);
  summary:=public.finalize_pending_shop_privacy(3);
  RESET ROLE;
  -- A copy has no queue, so confirm the queue cleanup the last slice waits for.
  UPDATE public.shopify_webhook_deliveries d SET queue_cleanup_pending=false FROM public.inbox_messages i
   WHERE i.id=d.inbox_id AND d.queue_cleanup_pending AND i.erasure_state='erased';
  GET DIAGNOSTICS cleaned=ROW_COUNT;
  COMMIT;
  IF summary ? 'failed' THEN RAISE EXCEPTION 'a finalizer slice failed in pass %',pass; END IF;
  -- Each pass takes three targets in turn, and held shops keep theirs, so stop only after many passes without work.
  IF decided=0 AND cleaned=0 AND NOT summary ?| ARRAY['progress','drained'] THEN idle:=idle+1; ELSE idle:=0; END IF;
  IF idle=20 THEN RAISE NOTICE 'settled after % passes',pass; RETURN; END IF;
 END LOOP;
 RAISE EXCEPTION 'the erasure did not settle in 1000 passes';
END $$;
