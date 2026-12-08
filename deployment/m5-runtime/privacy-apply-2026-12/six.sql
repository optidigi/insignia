\set ON_ERROR_STOP 1
SET default_transaction_read_only=on;
SELECT left(s.shop_id,8) shop,
  s.shop_domain=s.shop_id||'.erased.invalid' AND s.shopify_shop_id IS NULL identity_erased,
  (SELECT count(*) FROM shop_credentials c WHERE c.shop_id=s.shop_id) creds,
  (SELECT count(*) FROM product_configs c WHERE c.shop_id=s.shop_id) configs,
  (SELECT count(*) FROM idempotency_records c WHERE c.shop_id=s.shop_id) idem,
  (SELECT count(*) FROM shop_privacy_successor_decisions d WHERE d.shop_id=s.shop_id) successor,
  (SELECT count(*) FILTER (WHERE drained_at IS NULL) FROM shop_privacy_finalization f WHERE f.shop_id=s.shop_id) undrained
FROM shops s WHERE left(s.shop_id,8) IN ('9931aca5','4c1737f1','8b1dbb84','6252cc38','1a5e8f58','0cb4bd8b') ORDER BY 1;
