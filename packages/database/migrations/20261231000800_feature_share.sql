-- migrate:up
-- A feature can also go to a share of the stores whose plan doesn't have it (specification §6.6): a whole percentage.
-- Apply it before the new images, which read the column. Images from before it keep working: they never read or write the
-- column, and without a share nothing is different. The roles have their grants on the whole table.
ALTER TABLE public.feature_settings
  ADD COLUMN share smallint CHECK (share BETWEEN 1 AND 99),
  DROP CONSTRAINT feature_settings_audience_check,
  ADD CONSTRAINT feature_settings_audience_check CHECK (audience IN ('plan', 'test_stores', 'share', 'everyone')),
  ADD CONSTRAINT feature_settings_share_with_audience CHECK ((audience = 'share') = (share IS NOT NULL));

-- migrate:down
-- Fails while a feature goes to a share of stores: choose something else for it first.
ALTER TABLE public.feature_settings
  DROP CONSTRAINT feature_settings_audience_check,
  ADD CONSTRAINT feature_settings_audience_check CHECK (audience IN ('plan', 'test_stores', 'everyone')),
  DROP COLUMN share;
