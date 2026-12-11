-- migrate:up
-- Discovery skips an order that fails to read the same way on repeated attempts (#865), so one
-- order cannot hold a shop's window. Each skip stays here as a reviewable exception until a later
-- read succeeds. Rows belong to the shop's discovery cursor: shop erasure deletes the cursor and,
-- with it, these order references.
CREATE TABLE public.purchase_discovery_skips (
  shop_id text NOT NULL,
  installation_generation bigint NOT NULL,
  order_id text NOT NULL CHECK (order_id ~ '^gid://shopify/Order/[1-9][0-9]{0,19}$'),
  order_updated_at timestamptz NOT NULL CHECK (isfinite(order_updated_at)),
  failure_kind text NOT NULL CHECK (failure_kind IN ('invalid_provider_shape','incomplete_order','order_unavailable','provider_order_error')),
  skipped_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  PRIMARY KEY (shop_id, installation_generation, order_id, order_updated_at),
  FOREIGN KEY (shop_id, installation_generation)
    REFERENCES public.purchase_reconciliation_cursors(shop_id, installation_generation) ON DELETE CASCADE,
  CHECK (last_attempt_at >= skipped_at),
  CHECK (resolved_at IS NULL OR resolved_at >= skipped_at)
);
CREATE INDEX purchase_discovery_skips_unresolved
  ON public.purchase_discovery_skips(last_attempt_at) WHERE resolved_at IS NULL;
-- migrate:down
DROP TABLE public.purchase_discovery_skips;
