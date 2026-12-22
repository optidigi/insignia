# Shopify shop erasure and accounting retention

The owner decision on 23 November 2026 is to keep minimal proof that Insignia
completed a verified shop deletion request and any records Optidigi is legally
required to keep for its own accounting.

## Records Optidigi keeps

The accounting system keeps Optidigi's Insignia subscription invoices, credit
notes and refunds, Shopify Partner payout and fee statements, payment records,
and the ledger and tax entries they support. Standard Dutch retention for these
core records is seven years from when the record ceases to have current value.
The ten-year rule applies to supplies and services declared through the relevant
VAT One Stop Shop scheme, if Optidigi uses it for those transactions.
[Netherlands Tax Administration retention guidance](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/administratie_bijhouden/administratie_bewaren/administratie_bewaren)

These records belong in Optidigi's accounting system. Insignia has no documented
accounting reason to keep merchants' retail orders, order IDs, customer or staff
identifiers, artwork, production files, signed quotes, stored credentials or
product configuration after a verified shop deletion request. Discovery and
reconciliation data follow the same erasure rule. If a particular record later
needs a legal hold, document the record, rule, expiry, custodian and access
restriction before adding an exception.

## Proof and restore

Keep the smallest receipt needed to assert completion and prevent replay or
backup restores from resurrecting erased shop data. It may include a keyed
identifier, exact generation, result and completion time. Keep raw webhook
bodies, shop domains, merchant customer and order details, tokens and signing
keys out of the proof. Match the lifetime of replay guards to the actual
delivery retry and backup retention windows.

Qualify with a genuine Shopify callback, verified deletion of database data and
private objects, and an isolated restore of a pre-erasure backup. Preserve any
new installation's data and show a repeated cleanup is safe. The disposable shop uninstalled on 17 November was
[erased on 23 November](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records),
before the 17 December deadline. The recorded post-erasure restore preserved
the proof and absence of erased records. The record does not demonstrate
case-specific replay of committed exclusions into a pre-erasure backup.
[Shopify API terms](https://www.shopify.com/legal/api-terms) ·
[Shopify compliance webhooks](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance)

Restore exclusions cover privacy erasures only: customer and shop redact,
data request exports, uninstall recovery and shop finalization. Webhook bytes
that expired under the ordinary seven-day deadline keep their minimal
obligation facts for 180 days. Those receipts are left to the restored copy's
own retention, which the restore procedure runs before readiness
([exclusions tool](../../scripts/privacy/restore-exclusions.md)).

Those facts keep a customer ID or email only for a customer privacy body (one
with `orders_requested` or `orders_to_redact`), which still needs it to be
fulfilled. Order and refund facts keep the order ID, shop and financial claims
but no customer, because `customers/redact` erases receipts by their retained
bytes and cannot reach facts (migration
`20261208000300_order_facts_without_customer.sql`, #813). Facts captured before
that migration are unchanged; production held no order facts with a customer
when it was written.

## Between the uninstall and the erasure

The designs and artwork of orders are kept after an uninstall, unreadable to
everyone, until Shopify's `shop/redact` arrives, for at most 72 hours from the
earliest known time of the uninstall, and never past their own expiry. If the merchant reinstalls before that, they are available
again. The worker deletes them at the limit without an operator, also when no
request ever comes.
[Rules](../architecture/shop-erasure-reinstalled-shops.md#order-data-between-uninstall-and-erasure-migration-96)

## Implementation and remaining decisions

After the queue confirms cleanup, the finalizer replaces verified Shopify
delivery routing with keyed digests. An exact retry receives the original
processed receipt without creating a job. A conflicting retry is rejected.
The digests expire at the original seven-day receipt deadline and are pruned by
reconciliation. Erasure does not extend that deadline. Keep fresh restore
exclusions for every still-restorable backup, which currently expires within
seven days of capture. [Encrypted backup retention](../../deployment/backup/README.md#prerequisites-and-exact-snapshot-contract)

When the exact inactive current installation and its predecessors have drained,
the tenant row keeps its internal ID and generation counter and drops its
provider name and ID. The historical installation ID is replaced by a keyed
digest. A confirmed reinstall can recover the tenant and advance the counter.
A previously seen installation ID is rejected. A signed shop-redact body
identifies the shop only. After a reinstall, a request erases a successor
installation only when that installation's own generation-private uninstall
callback was collected at or before the request and the installation has been
inactive for 48 hours. From migration 88, that callback may also follow the
request by up to 5 minutes, if every installation up to that one has its own
verified generic uninstall collected before the request. Any other request
collected before such a callback stays on hold, even if the successor has since
deactivated. Existing exact recovery
decisions for the first installation remain valid. Historical successor fences
grant nothing by themselves; the successor must qualify under the rule above.
Shared generationless rows, deliveries that can still be read, customer order
fences that are still needed, and unsettled storage keep the deletion open. Design:
`docs/architecture/shop-erasure-reinstalled-shops.md`.

The seven-day window bounds transport replay and backup recovery. Insignia keeps
the keyed tenant and installation fingerprints and minimal deletion proof after
that window while they are needed to verify reinstalls and reject old
installation IDs. Treat the fingerprints as restricted pseudonymous data. Use
them only for those checks and remove them once a replacement can reject stale
events without the retained fingerprints. The raw shop and installation
identifiers are erased.

A Shopify customer data request that is not processed yet holds shop erasure
before deletion while its body can still be read, at most seven days: without
reading it, nobody knows which shop and orders it names. A staged data request
does not hold it, whatever its age (migration
`20261221000200_data_request_erasure_hold.sql`). The merchant can export a
request only while the installation that received it is active. The export
contains that installation's orders and those of earlier installations whose
data is still kept (migration `20261222000400_keep_orders_after_uninstall.sql`). Erasure needs an installation that is
no longer active, and a reinstall never reactivates one, so a hold would not
make an export possible, and could pass Shopify's 30-day deadline. One accepted
cost: after a reinstall, a request can name an order of the earlier
installation. The merchant can open that order in Insignia only until it is
erased; the request does not postpone that. Shop erasure also
deletes the order IDs of a request that can no longer be exported. Its receipt
stays as minimal proof, with Shopify's request ID and counts.

Some deliveries are never processed: a body that Insignia refuses, or an order
update that arrives after the uninstall. After seven days only their minimal
facts are left, and waiting longer resolves nothing. Once every installation of
the shop is being erased, the worker marks them processed and erases those
facts (migration `20261221000300_shop_erasure_late_deliveries.sql`). A receipt
that was never bound to an installation, and whose signed facts name another
known shop, is left alone.

A `customers/redact` that names orders keeps their IDs, so that an order that
arrives later is erased too. Shop erasure deletes these IDs only when
every installation of the shop is being erased and none of its orders is
stored. From then on the permanent installation fences do the same work:
reconciliation stores no order from before, during or between the erased
installations, also after a reinstall.

A generic `app/uninstalled` receipt is not a data request: it
stops counting as unresolved once each generation it may name is fenced or
proven uninstalled by its own private callback
([lifecycle runbook](../../deployment/lifecycle/README.md)). The restore procedure checks the same condition before
importing shop fences. Independently staged customer fences also need
disposition where their installation scope cannot be proved. Successor erasure
needs the exact uninstall callback described above, which binds the privacy
request to that installation. Shopify does not explicitly approve fingerprint retention
in its public erasure guidance.

Automatic erasure and compaction run on staging and production. The digest
key was generated inside the schema-owner boundary by the finalizer migration
(`shop_privacy_proof_key` in
`20261123000100_shop_privacy_finalizer.sql`). It travels in database backups
and is never returned by a runtime function or exclusion export. Keep it for
as long as any fence relies on it; a restore of a backup taken after that migration brings back the same key
([restore procedure](../../deployment/m5-runtime/database-restore/README.md)).
No runtime environment secret holds it.
