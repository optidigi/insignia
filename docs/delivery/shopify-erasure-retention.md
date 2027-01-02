# Shopify shop erasure and accounting retention

After a verified shop deletion request Insignia keeps only minimal proof that the deletion was done. Optidigi keeps the records it needs for its own accounting. Which installation a request erases, and when, is in [shop erasure for reinstalled shops](../architecture/shop-erasure-reinstalled-shops.md).

## Records Optidigi keeps

The accounting system, not Insignia, keeps Optidigi's subscription invoices, credit notes and refunds, Shopify Partner payout and fee statements, payment records, and the ledger and tax entries they support. The Dutch term is seven years, and ten for supplies declared through the VAT One Stop Shop ([Netherlands Tax Administration](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/administratie_bijhouden/administratie_bewaren/administratie_bewaren)).

Insignia has no accounting reason to keep merchants' orders, order IDs, customer or staff identifiers, artwork, production files, signed quotes, credentials, product setups, or discovery and reconciliation data. Before adding an exception for a legal hold, document the record, rule, expiry, custodian and access restriction.

## What stays after an erasure

- **The shop row** keeps its internal ID and generation counter and loses its domain and Shopify ID. A confirmed reinstall can recover it and advance the counter.
- **Its installations** keep their dates and one yes/no: whether the store was a [test store](../specification.md#features-given-or-taken-per-store). The dashboard's counts need them. So does the [reason](../specification.md#features-given-or-taken-per-store) that the merchant chose in Shopify's list when it left, if Shopify told us before the erasure.
- **Its plan changes**, without the store: the UTC day, the plan before and after, whether each cost money, and whether it was a test store. They hold no ID of the store, and no column says which rows were of one store. Only the day is kept because the exact time of the uninstall also stands with the installation. With few stores a day can still fit only one installation, whose row names no store unless it installs again.
- **Keyed digests** replace the shop and installation IDs. They recognise a reinstall and reject an installation ID seen before. Treat them as restricted pseudonymous data, use them for nothing else, and remove them once something else can reject stale events. Shopify's public guidance does not explicitly approve keeping them.
- **Proof:** the receipt, fences, scopes and decisions, without webhook bodies, domains, customer or order details, tokens or signing keys.
- **Delivery receipts** as keyed digests, until their original seven-day deadline. An exact retry gets the original answer without a new job; a conflicting one is refused.

The digest key (`shop_privacy_proof_key`) is made by the finalizer migration, inside the schema owner's boundary. No runtime function, export or environment secret holds it. It travels in database backups; keep it as long as any fence relies on it ([restore procedure](../../deployment/m5-runtime/database-restore/README.md)).

## Backups

A backup from before an erasure still holds the data. Keep fresh [restore exclusions](../../scripts/privacy/restore-exclusions.md) for every backup that can still be restored; backups are deleted after at most [seven days](../../deployment/m5-runtime/README.md#the-nightly-backup). The exclusions cover privacy erasures only. Webhook bodies that expired in the ordinary way are left to the restored copy's own retention, which the restore procedure runs before readiness.

## Webhook bodies

A Shopify webhook body is kept for seven days, and its minimal facts for 180 days. Order and refund facts hold the order ID, shop and financial claims but no customer, because `customers/redact` cannot reach facts. Only the facts of a customer privacy request keep a customer ID or email, which it needs to be fulfilled.

## Between the uninstall and the erasure

The designs and artwork of orders are kept, unreadable, until `shop/redact` arrives, for at most 72 hours from the earliest known time of the uninstall, and never past their own expiry. If the merchant reinstalls before that, they are available again ([rules](../architecture/shop-erasure-reinstalled-shops.md#order-data-between-uninstall-and-erasure-migration-96)).

## What holds an erasure

- **A customer data request that is not processed yet** holds it while its body can still be read, at most seven days: until then nobody knows which shop and orders it names. A processed one does not. The merchant can export a request only while the installation that received it is active, so holding longer would not make an export possible and could pass Shopify's 30 days. One accepted cost: after a reinstall, a request can name an order of the earlier installation, and the merchant can open that order only until it is erased. Erasure also deletes the order IDs of a request that can no longer be exported.
- **A generic `app/uninstalled`** stops counting as unresolved once each generation it may name is fenced or proven uninstalled ([lifecycle runbook](../../deployment/lifecycle/README.md)).
- **Deliveries that are never processed**, such as an order update after the uninstall, hold it for at most seven days. Once every installation of the shop is being erased, the worker marks them processed and erases their facts. It leaves a receipt alone that names another known shop.
- **`customers/redact` with order IDs** keeps those IDs, so that an order that arrives later is erased too. Shop erasure deletes them only when every installation is being erased and no order is stored. From then on the permanent installation fences do the same work.
- **Rows without a generation and unfinished storage deletion** keep it open until they are done.
