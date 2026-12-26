-- migrate:up
-- An order that the store check refused is recorded without a match and retried like an unreadable one.
ALTER TABLE public.purchase_discovery_skips
  DROP CONSTRAINT purchase_discovery_skips_failure_kind_check,
  ADD CONSTRAINT purchase_discovery_skips_failure_kind_check CHECK (failure_kind IN
    ('invalid_provider_shape','incomplete_order','order_unavailable','provider_order_error','store_mismatch'));
-- migrate:down
DELETE FROM public.purchase_discovery_skips WHERE failure_kind='store_mismatch';
ALTER TABLE public.purchase_discovery_skips
  DROP CONSTRAINT purchase_discovery_skips_failure_kind_check,
  ADD CONSTRAINT purchase_discovery_skips_failure_kind_check CHECK (failure_kind IN
    ('invalid_provider_shape','incomplete_order','order_unavailable','provider_order_error'));
