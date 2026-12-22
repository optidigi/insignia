-- migrate:up
-- A product's setup survives an uninstall and works again after a reinstall, but the photos the merchant uploaded for
-- it were deleted at the uninstall and tied to the installation that received them, so the product could not be opened
-- any more (docs/architecture/shop-erasure-reinstalled-shops.md, "Uploaded photos of a setup").

-- The uploads a stored setup of the shop uses, whichever installation received them. Nothing may delete them until the
-- store is being erased, which is when its current installation is, or stayed uninstalled for 30 days. Shopify's request
-- normally comes after 48 hours; the limit is for a request that never arrives, so that no photo is kept for ever. This
-- is the only place that sets it. A photo that is already marked for deletion goes, also when the shop comes back just
-- then. Reading one also needs an active installation, which getUploads checks.
CREATE OR REPLACE VIEW public.merchant_preview_draft_references WITH (security_barrier=true) AS
 SELECT a.asset_id FROM public.merchant_preview_assets a
 WHERE a.image_revision_id='upload_' || a.asset_id::text AND a.state NOT IN ('RETIRED','DELETING','DELETED')
 AND NOT EXISTS (SELECT 1 FROM public.shops s JOIN public.shop_privacy_fences f
   ON f.shop_id=s.shop_id AND f.installation_generation=s.current_generation WHERE s.shop_id=a.shop_id)
 AND NOT EXISTS (SELECT 1 FROM public.shops s JOIN public.installation_uninstalls u
   ON u.shop_id=s.shop_id AND u.generation=s.current_generation
   WHERE s.shop_id=a.shop_id AND u.uninstalled_at + interval '30 days' <= clock_timestamp())
 AND EXISTS (SELECT 1 FROM public.product_configs c WHERE c.shop_id=a.shop_id AND c.external_product_id=a.product_id
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.draft_value->'selectedSetup'->'product'->'images')='array' THEN c.draft_value->'selectedSetup'->'product'->'images' ELSE '[]'::jsonb END) image WHERE image->>'id'=a.image_revision_id));

-- Three functions change in a few expressions each:
--  * a photo of a stored setup may not be deleted, also while the shop is uninstalled;
--  * a setup may use an upload of an earlier installation, and an image it already had is not checked again: a photo
--    that is gone must not block other changes, such as a renamed Method;
--  * the files step after an uninstall leaves the photos of setups alone, and looks again once one of them
--    is no longer used: the view ended it, or the shop's next installation took it out of the setup. It would
--    otherwise stay for the rest of its 7 days, and a file of an ended installation that is due holds every backup.
--    OFFSET 0 looks each photo up by its ID; as a join, PostgreSQL reads the view of all shops for every installation.
DO $$
DECLARE change text[]; definition text;
BEGIN
 FOREACH change SLICE 1 IN ARRAY ARRAY[
  ['public.guard_merchant_preview_asset()',
   '    EXISTS (SELECT 1 FROM config_revision_preview_assets r WHERE r.asset_id=OLD.asset_id) OR
    EXISTS (SELECT 1 FROM merchant_preview_draft_references d WHERE d.asset_id=OLD.asset_id)) AND EXISTS
    (SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      WHERE s.shop_id=OLD.shop_id AND s.current_generation=OLD.installation_generation AND i.deactivated_at IS NULL) THEN',
   '    EXISTS (SELECT 1 FROM merchant_preview_draft_references d WHERE d.asset_id=OLD.asset_id) OR
    EXISTS (SELECT 1 FROM config_revision_preview_assets r WHERE r.asset_id=OLD.asset_id) AND EXISTS
    (SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      WHERE s.shop_id=OLD.shop_id AND s.current_generation=OLD.installation_generation AND i.deactivated_at IS NULL)) THEN'],
  ['public.guard_selected_merchant_upload_refs()',
   'IF image->>''id'' NOT LIKE ''upload_%'' THEN CONTINUE; END IF;',
   'IF image->>''id'' NOT LIKE ''upload_%'' OR (TG_OP=''UPDATE'' AND COALESCE(OLD.draft_value->''selectedSetup''->''product''->''images'' @> jsonb_build_array(image),false)) THEN CONTINUE; END IF;'],
  ['public.guard_selected_merchant_upload_refs()',
   'a.shop_id=NEW.shop_id AND a.installation_generation=current_installation AND',
   'a.shop_id=NEW.shop_id AND'],
  ['public.release_ended_installation_files(integer)',
   'OR i.files_checked_through IS NOT NULL
',
   'OR i.files_checked_through IS NOT NULL
    OR EXISTS (SELECT 1 FROM public.merchant_preview_assets a WHERE a.shop_id = i.shop_id
      AND a.installation_generation = i.generation AND a.state IN (''PREPARING'', ''USABLE'')
      AND a.image_revision_id = ''upload_'' || a.asset_id::text
      AND NOT EXISTS (SELECT 1 FROM public.merchant_preview_draft_references d WHERE d.asset_id = a.asset_id OFFSET 0))
'],
  ['public.release_ended_installation_files(integer)',
   'WHERE a.asset_id = ANY (files) AND a.state IN (''PREPARING'', ''USABLE'')',
   'WHERE a.asset_id = ANY (files) AND a.state IN (''PREPARING'', ''USABLE'')
    AND NOT EXISTS (SELECT 1 FROM public.merchant_preview_draft_references d WHERE d.asset_id = a.asset_id OFFSET 0)']
 ] LOOP
  definition := pg_get_functiondef(change[1]::regprocedure);
  IF strpos(definition, change[2]) = 0 THEN RAISE EXCEPTION 'unexpected definition of %', change[1]; END IF;
  EXECUTE replace(definition, change[2], change[3]);
 END LOOP;
END $$;

-- migrate:down
-- The next files step then marks no photo again, because it looked at them already; the view no longer protects those of
-- earlier installations, so the inspector deletes them once they are 7 days old.
DO $$
DECLARE change text[]; definition text;
BEGIN
 FOREACH change SLICE 1 IN ARRAY ARRAY[
  ['public.guard_merchant_preview_asset()',
   '    EXISTS (SELECT 1 FROM merchant_preview_draft_references d WHERE d.asset_id=OLD.asset_id) OR
    EXISTS (SELECT 1 FROM config_revision_preview_assets r WHERE r.asset_id=OLD.asset_id) AND EXISTS
    (SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      WHERE s.shop_id=OLD.shop_id AND s.current_generation=OLD.installation_generation AND i.deactivated_at IS NULL)) THEN',
   '    EXISTS (SELECT 1 FROM config_revision_preview_assets r WHERE r.asset_id=OLD.asset_id) OR
    EXISTS (SELECT 1 FROM merchant_preview_draft_references d WHERE d.asset_id=OLD.asset_id)) AND EXISTS
    (SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      WHERE s.shop_id=OLD.shop_id AND s.current_generation=OLD.installation_generation AND i.deactivated_at IS NULL) THEN'],
  ['public.guard_selected_merchant_upload_refs()',
   'IF image->>''id'' NOT LIKE ''upload_%'' OR (TG_OP=''UPDATE'' AND COALESCE(OLD.draft_value->''selectedSetup''->''product''->''images'' @> jsonb_build_array(image),false)) THEN CONTINUE; END IF;',
   'IF image->>''id'' NOT LIKE ''upload_%'' THEN CONTINUE; END IF;'],
  ['public.guard_selected_merchant_upload_refs()',
   'a.shop_id=NEW.shop_id AND',
   'a.shop_id=NEW.shop_id AND a.installation_generation=current_installation AND'],
  ['public.release_ended_installation_files(integer)',
   'OR i.files_checked_through IS NOT NULL
    OR EXISTS (SELECT 1 FROM public.merchant_preview_assets a WHERE a.shop_id = i.shop_id
      AND a.installation_generation = i.generation AND a.state IN (''PREPARING'', ''USABLE'')
      AND a.image_revision_id = ''upload_'' || a.asset_id::text
      AND NOT EXISTS (SELECT 1 FROM public.merchant_preview_draft_references d WHERE d.asset_id = a.asset_id OFFSET 0))
',
   'OR i.files_checked_through IS NOT NULL
'],
  ['public.release_ended_installation_files(integer)',
   'WHERE a.asset_id = ANY (files) AND a.state IN (''PREPARING'', ''USABLE'')
    AND NOT EXISTS (SELECT 1 FROM public.merchant_preview_draft_references d WHERE d.asset_id = a.asset_id OFFSET 0)',
   'WHERE a.asset_id = ANY (files) AND a.state IN (''PREPARING'', ''USABLE'')']
 ] LOOP
  definition := pg_get_functiondef(change[1]::regprocedure);
  IF strpos(definition, change[2]) = 0 THEN RAISE EXCEPTION 'unexpected definition of %', change[1]; END IF;
  EXECUTE replace(definition, change[2], change[3]);
 END LOOP;
END $$;
CREATE OR REPLACE VIEW public.merchant_preview_draft_references WITH (security_barrier=true) AS
 SELECT a.asset_id FROM public.merchant_preview_assets a
 WHERE a.image_revision_id='upload_' || a.asset_id::text
 AND EXISTS (SELECT 1 FROM public.shops s JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation WHERE s.shop_id=a.shop_id AND s.current_generation=a.installation_generation AND i.deactivated_at IS NULL)
 AND EXISTS (SELECT 1 FROM public.product_configs c WHERE c.shop_id=a.shop_id AND c.external_product_id=a.product_id
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.draft_value->'selectedSetup'->'product'->'images')='array' THEN c.draft_value->'selectedSetup'->'product'->'images' ELSE '[]'::jsonb END) image WHERE image->>'id'=a.image_revision_id));
