-- migrate:up
-- Artwork files of up to 20 MiB, and 10 minutes to send one. Run it before the images: the new web's upload links last
-- longer than the old check allows. Images before it keep working. Merchant photos (merchant_preview_assets) stay at 5 MiB.
ALTER TABLE public.artwork_assets
  DROP CONSTRAINT artwork_assets_declared_bytes_check,
  DROP CONSTRAINT artwork_assets_check3,
  ADD CONSTRAINT artwork_assets_declared_bytes_check CHECK (declared_bytes BETWEEN 1 AND 20971520),
  ADD CONSTRAINT artwork_assets_upload_until_check
    CHECK (upload_until > collected_at AND upload_until <= collected_at + interval '10 minutes');

-- migrate:down
-- Run only after images that use it are gone. Refuses while a larger file or a longer upload link is on record.
ALTER TABLE public.artwork_assets
  DROP CONSTRAINT artwork_assets_upload_until_check,
  DROP CONSTRAINT artwork_assets_declared_bytes_check,
  ADD CONSTRAINT artwork_assets_declared_bytes_check CHECK (declared_bytes BETWEEN 1 AND 5242880),
  ADD CONSTRAINT artwork_assets_check3
    CHECK (upload_until > collected_at AND upload_until <= collected_at + interval '5 minutes');
