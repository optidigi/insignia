-- migrate:up
-- Outbox payload expiry on the live database (#963, spec §10.3). Each maintenance pass of the worker
-- erases the payload of outbox rows whose purge_after has passed, as the restore-time expiry replay
-- already does in an offline copy. It clears the payload and marks the row erased, nothing else: the
-- row, its state, lease and audit fields stay, so the inactive-installation guard (which fires only on
-- a state change) never refuses it and uninstalled shops are erased too.
-- SECURITY DEFINER with a bounded batch, like expire_shopify_webhook_facts: the worker role gets
-- EXECUTE on this function only, never SELECT or UPDATE on outbox_events.
-- The partial index keeps each pass's selection of due, unerased rows cheap as erased rows accumulate.
-- The table is tiny, so a plain CREATE INDEX (a brief write lock) is fine inside the transaction.
CREATE INDEX outbox_events_erasure_due ON public.outbox_events (purge_after, id) WHERE erasure_state <> 'erased';
CREATE FUNCTION public.expire_outbox_payloads(maximum_rows integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
DECLARE affected integer;
BEGIN
  IF maximum_rows IS NULL OR maximum_rows<1 OR maximum_rows>100 THEN RAISE EXCEPTION 'invalid outbox expiry limit'; END IF;
  WITH candidates AS (
    SELECT id FROM public.outbox_events
    WHERE erasure_state<>'erased' AND purge_after<=clock_timestamp()
    ORDER BY purge_after,id LIMIT maximum_rows FOR UPDATE SKIP LOCKED
  ) UPDATE public.outbox_events SET payload='{}'::jsonb,erasure_state='erased'
    WHERE id IN (SELECT id FROM candidates);
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected;
END $$;
REVOKE ALL ON FUNCTION public.expire_outbox_payloads(integer) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT EXECUTE ON FUNCTION public.expire_outbox_payloads(integer) TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
-- Erased payloads stay erased; down removes only the function (and, with it, its grant) and the index.
DROP FUNCTION public.expire_outbox_payloads(integer);
DROP INDEX public.outbox_events_erasure_due;
