-- migrate:up
-- Audit 3.4 and 3.5 (14 December 2026). The orders list sorts and pages by order_created_at, and the
-- Home statistics read a 60-day window of it; without this index each read sorts all of a shop's orders.
-- Upload admission sums the shop's retained bytes under the exclusive shop lock. DELETED tombstones are
-- never purged, so without the partial index that sum reads every upload the shop ever made.
-- Built without CONCURRENTLY, because the guarded migrator runs each file in one transaction: a short
-- write lock on two small tables.
CREATE INDEX purchase_orders_order_list ON purchase_orders(shop_id,order_created_at,purchase_id);
CREATE INDEX artwork_tenant_retained ON artwork_assets(shop_id) INCLUDE (declared_bytes) WHERE state<>'DELETED';
-- migrate:down
DROP INDEX artwork_tenant_retained, purchase_orders_order_list;
