-- migrate:up
-- How often shoppers used the Designer: per store and UTC day, how often each code was reported (specification §13.3).
-- No row says anything about one shopper. The worker takes a finished day out and sends it. The row goes with the
-- store's analytics ID, so the erasure of a shop removes it too, and no count can follow that erasure.
-- Additive: images before this migration never read or write it.
CREATE TABLE public.designer_days (
  shop_id text NOT NULL REFERENCES public.store_analytics(shop_id) ON DELETE CASCADE,
  day date NOT NULL,
  counts jsonb NOT NULL CHECK (jsonb_typeof(counts) = 'object'),
  PRIMARY KEY (shop_id, day)
);
REVOKE ALL ON public.designer_days FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT, INSERT, UPDATE(counts), DELETE ON public.designer_days TO insignia_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
    GRANT SELECT, DELETE ON public.designer_days TO insignia_queue_consume;
  END IF;
END $$;

-- migrate:down
DROP TABLE public.designer_days;
