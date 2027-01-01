-- migrate:up
-- Visitors of insigniacustomizer.com who said yes to cookies (specification §13.3). The row proves the yes, and says
-- when PostHog has to delete the visitor. It holds no name, address or other trace of who it is.
--   * delete_at: a day after the withdrawal, so that no late event follows the deletion.
--   * deleted_at: PostHog took the request. The proof stays for a year after it.
-- Additive: images before this migration never read or write it.
CREATE TABLE public.site_visitors (
  visitor_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_version smallint NOT NULL CHECK (question_version > 0),
  language text NOT NULL CHECK (language IN ('en', 'nl')),
  recordings boolean NOT NULL,
  agreed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  withdrawn_at timestamptz,
  delete_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '13 months',
  deleted_at timestamptz
);
CREATE INDEX site_visitors_waiting_idx ON public.site_visitors (delete_at) WHERE deleted_at IS NULL;
CREATE INDEX site_visitors_deleted_idx ON public.site_visitors (deleted_at) WHERE deleted_at IS NOT NULL;
REVOKE ALL ON public.site_visitors FROM PUBLIC;
DO $$ BEGIN
  -- Same grants as deployment/m8-journey/web-runtime-grants.sql and scripts/worker/queue-roles.sql.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT, INSERT(question_version, language, recordings), UPDATE(withdrawn_at, delete_at)
      ON public.site_visitors TO insignia_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT, UPDATE(delete_at, deleted_at), DELETE ON public.site_visitors TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.site_visitors) THEN
    RAISE EXCEPTION 'these rows prove the consent and are the only way to find a visitor in PostHog';
  END IF;
END $$;
DROP TABLE public.site_visitors;
