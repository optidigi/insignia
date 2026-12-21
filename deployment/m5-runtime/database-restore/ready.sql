-- Step 8 of README.md, read-only, counts and digests only. Run it on the saved database and on the copy:
-- `same|` lines must be equal, `zero|` lines must be 0 in the copy, `info|` lines are for the reader.
--   psql -X -At -v ON_ERROR_STOP=1 -U insignia -d <database> -f ready.sql
\set QUIET on
SET default_transaction_read_only = on;
SET search_path = public;
WITH live AS (SELECT s.shop_id, s.current_generation FROM shops s WHERE s.shop_domain <> s.shop_id || '.erased.invalid'
    AND NOT EXISTS (SELECT 1 FROM shop_privacy_fences f WHERE f.shop_id = s.shop_id AND f.installation_generation = s.current_generation)),
lines (name, line) AS (
  SELECT 'shops and installations', concat_ws('|', s.shop_id, s.shop_domain, s.shopify_shop_id, i.generation, i.authorization_generation,
      i.authorization_epoch, i.deactivated_at) FROM live JOIN shops s USING (shop_id) JOIN installation_generations i USING (shop_id)
    WHERE i.generation = s.current_generation
  UNION ALL SELECT 'access tokens', concat_ws('|', c.shop_id, c.installation_generation, c.credential_version, c.state, md5(c.access_envelope::text), md5(c.refresh_envelope::text))
    FROM live l JOIN shop_credentials c ON c.shop_id = l.shop_id AND c.installation_generation = l.current_generation
  UNION ALL SELECT 'signing keys', concat_ws('|', k.shop_id, k.installation_generation, k.key_id, k.public_key_fingerprint, k.state, md5(k.private_envelope::text))
    FROM live l JOIN signing_keys k ON k.shop_id = l.shop_id AND k.installation_generation = l.current_generation
  UNION ALL SELECT 'uninstall addresses', concat_ws('|', u.capability_digest, u.state)
    FROM live l JOIN uninstall_destinations u ON u.shop_id = l.shop_id AND u.installation_generation = l.current_generation
  UNION ALL SELECT 'publications', concat_ws('|', p.shop_id, p.config_id, p.revision_id, p.installation_generation)
    FROM live JOIN m5_current_publication_pointer p USING (shop_id)
  UNION ALL SELECT 'erased shops', concat_ws('|', f.shop_id, f.installation_generation) FROM shop_privacy_fences f
  UNION ALL SELECT 'erased orders', concat_ws('|', f.shop_id, f.order_id) FROM live JOIN customer_order_erasure_fences f USING (shop_id)
    JOIN customer_privacy_receipts r ON r.inbox_id = f.source_inbox_id WHERE r.operation = 'ERASURE_STAGED' -- a shop's own erasure removes its fences
  UNION ALL SELECT 'privacy requests', concat_ws('|', r.inbox_id, r.operation) FROM customer_privacy_receipts r
), names (name) AS (VALUES ('shops and installations'), ('access tokens'), ('signing keys'), ('uninstall addresses'),
  ('publications'), ('erased shops'), ('erased orders'), ('privacy requests'))
SELECT 'same|' || n.name || '|' || count(l.line) || '|' || coalesce(md5(string_agg(l.line, ',' ORDER BY l.line COLLATE "C")), '-')
FROM names n LEFT JOIN lines l USING (name) GROUP BY n.name ORDER BY n.name;
SELECT 'zero|expired drafts and prices|' || (SELECT count(*) FROM design_drafts WHERE expires_at <= clock_timestamp())
  + (SELECT count(*) FROM quote_proposals WHERE retain_private_until <= clock_timestamp());
SELECT 'zero|expired order payloads|' || (SELECT count(*) FROM purchase_design_payloads WHERE erased_at IS NULL AND expires_at <= clock_timestamp())
  + (SELECT count(*) FROM purchase_offer_payloads WHERE erased_at IS NULL AND expires_at <= clock_timestamp())
  + (SELECT count(*) FROM purchase_artwork_events WHERE kind = 'ATTACH' AND erased_at IS NULL AND expires_at <= clock_timestamp());
SELECT 'zero|expired webhooks|' || count(*) FROM inbox_messages WHERE erasure_state <> 'erased' AND purge_after <= clock_timestamp();
SELECT 'zero|expired artwork still usable|' || count(*) FROM artwork_assets WHERE state NOT IN ('DELETING', 'DELETED') AND expires_at <= clock_timestamp();
SELECT 'zero|artwork of inactive installations|' || count(*) FROM artwork_assets a WHERE a.state NOT IN ('DELETING', 'DELETED')
  AND NOT EXISTS (SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id = s.shop_id AND i.generation = s.current_generation
    WHERE s.shop_id = a.shop_id AND i.generation = a.installation_generation AND i.deactivated_at IS NULL);
SELECT 'zero|customer links from before|' || (SELECT count(*) FROM customer_artwork_grants) + (SELECT count(*) FROM customer_artwork_notifications);
SELECT 'zero|foreign keys or checks not validated|' || count(*) FROM pg_constraint WHERE NOT convalidated AND connamespace = 'public'::regnamespace;
SELECT 'zero|leftover foreign tables|' || (SELECT count(*) FROM pg_foreign_server) + (SELECT count(*) FROM pg_namespace WHERE nspname = 'carry');
SELECT 'info|accepted quotes|' || count(*) FROM accepted_quotes;
SELECT 'info|orders|' || count(*) FROM purchase_orders;
SELECT 'info|webhooks to process|' || count(*) FROM inbox_messages WHERE state IN ('pending', 'leased');
SELECT 'info|shop erasures to finish|' || count(*) FROM shop_privacy_finalization WHERE drained_at IS NULL;
