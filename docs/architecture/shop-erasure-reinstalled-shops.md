# Shop erasure for reinstalled shops

How `shop/redact` erases a shop, also when it installed Insignia more than once, and what happens to order data and photos before that. What Insignia and Optidigi keep afterwards is in [shop erasure and accounting retention](../delivery/shopify-erasure-retention.md).

## The problem

Every install gets a new **installation generation** (1, 2, 3 …). Most rows carry it. Product setups, the method catalog, merchant preferences and idempotency records belong to the shop and have none: a reinstall keeps using them.

Shopify's `shop/redact` names a shop, not an installation: its signed body holds only `shop_id` and `shop_domain`. Shopify normally sends it 48 hours after an uninstall and can deliver it late, so after a reinstall it can be about the earlier installation. Headers such as `X-Shopify-Triggered-At` are outside the HMAC and are not used as proof. Shopify does not document that a reinstall cancels a pending request.

Shopify requires erasure [within 30 days of the uninstall](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance). So the request must be tied to one exact installation, and an active installation must never be erased.

## Who proves what

| Record | Proves |
| --- | --- |
| Private `app/uninstalled` callback, on an address that only one generation has (`uninstall_delivery_authority`) | That this exact generation ended |
| Generic `app/uninstalled` (`generic_uninstall_scopes`) | That the shop uninstalled, and which generation was current when it arrived |
| `shop/redact` receipt (`customer_privacy_receipts`) | That Shopify asked. It is `SHOP_ERASURE_STAGED` when the shop is in its first installation, that had ended before the request and no data request holds it; otherwise `SHOP_ERASURE_BLOCKED`. It is never rewritten |
| Decision (`uninstall_privacy_recoveries` for generation 1, `shop_privacy_successor_decisions` for later ones) | That a receipt may erase one generation |

## Which generation a request erases

The worker runs `recover_pending_uninstall_privacy` in every pass (30 seconds).

**Generation 1** needs its private proof and must be inactive. Nothing came before it, so any request since it started can only be about it.

**Generation *N* ≥ 2** needs all of this:

1. It has its private proof, for the same Shopify installation ID.
2. It has been inactive for at least 48 hours. A merchant who reinstalls sooner keeps the shop-wide data.
3. A private callback of *N* was collected at or before the request, or within the [uninstall window](#uninstall-window) after it. Shopify sometimes sends the request within a second of the uninstall.
4. *N* is not above the generation that was current when the request was first processed (`uninstall_privacy_scopes`).
5. No [customer data request](../delivery/shopify-erasure-retention.md#what-holds-an-erasure) holds the shop.
6. An erasure fence that *N* already has names the same request.

The decision is written before the fence, because the triggers on the fence refuse one without it. The fence deletes designs at once; the finalizer drains the rest in small slices and checks before each that the generation is still inactive.

**Shop-wide rows** are deleted only while the shop's current generation is erased. Earlier generations wait for that (`dependency_pending`), so they stay unfinished while a later installation is active. A reinstall during the erasure stops the deletion of shop-wide rows.

**When a condition never holds** the receipt stays held. `uninstall_privacy_status()` counts it in `unrecoveredBlockedReceiptCount`, which drives the `ShopPrivacyAuthorityRequired` alert. A fence that is not a finalization target does not hide it.

Accepted consequences:

- A late request about *N−1* that arrives after *N* was installed and uninstalled erases *N*. *N* is uninstalled, so Shopify's 30 days already ask for it.
- A request for *N−1* that qualifies while *N* is active erases the order history of *N−1* for a merchant who is installed again.
- An ended installation of a reinstalled shop that never gets a request keeps its data, apart from the order data below. Erasing on the age of an uninstall alone would make orders disappear for merchants who come back.

<a id="uninstall-window-migration-88"></a>

### Uninstall window

Shopify sends one uninstall to two addresses, and `shop/redact` can arrive between them ([#1032](https://github.com/optidigi/insignia/issues/1032)). Condition 3 is therefore also met when both of these hold (`shop_redact_follows_uninstall`):

- The private proof of *N* was collected at most 5 minutes after the request.
- Every generation from 1 to *N* has its own generic uninstall, collected after its activation and at or before the request.

**Why every earlier generation counts.** A generic delivery only says which generation was current when it arrived. A late retry about *N−1* would look like *N*'s. Shopify sends one generic delivery per uninstall and a retry reuses its ID, so once each earlier generation has its own, the one counted for *N* is *N*'s. If one is missing, the request stays held.

**What is not proven.** The database does not check the HMAC; only the webhook intake writes these rows, after its check. The web role could technically make one for an invented receipt, the worker cannot. The private proof stays mandatory.

<a id="order-data-between-uninstall-and-erasure-migration-96"></a>

### Order data between uninstall and erasure

The designs and artwork of orders outlive an uninstall, unreadable, so that a merchant who reinstalls in time has them back. Two views decide, and no other code may test an installation's end for order data:

| View | Meaning | Used by |
| --- | --- | --- |
| `order_data_ended` | The installation's order data must be deleted | `cleanup_purchase_payloads`, the heartbeat snapshot, the database restore check |
| `order_data_readable` | Not ended, and the shop has an active installation | Order list and detail, artwork download, product photos of an order, the binding of a late order, the export for a customer data request |

Order data has ended when one of these is true:

- The installation has a shop erasure fence.
- It is uninstalled and a `shop/redact` was collected since, staged or blocked. A request from up to 5 minutes before counts under the generic uninstall rule of the window. For a first installation any request since it started counts. Order data never waits for an operator or for the 48 hours.
- The shop then stayed uninstalled for **72 hours**, now or before a later reinstall. That covers a request that never comes; the third day covers Shopify's retries. The view holds the only copy of the number.

These are recorded facts, so a restored backup gives the same answer. A reinstall after the limit gives nothing back.

The time of the uninstall is the earliest one known (`installation_uninstalls`): the private callback or the deactivation. A generic callback does not count, because it could be about an earlier installation and delete data too soon.

The worker does two separate things in every pass:

1. `cleanup_purchase_payloads` clears the stored designs and attachments of ended installations. It never waits for step 2.
2. `release_ended_installation_files` marks files of uninstalled installations that no stored design or attachment uses, at most 1,000 per call; the artwork inspector deletes them. Uploads that were never bought therefore go at the uninstall. It locks the shop before it looks, so an attachment being added is either seen or refused. It also takes a replacement that a later installation attached to an erased order.

Accepted consequences:

- An accepted price and an order that is not recorded yet look the same, so designs of accepted prices stay too, until their own expiry or the limit.
- An order of the earlier installation that is first read after the reinstall stays unbound, in "Needs review", without its design.

#### Uploaded photos of a setup

A product's setup belongs to the shop, and the photos uploaded for it follow the setup, not the 72 hours: without them the kept setup is useless.

- `merchant_preview_draft_references` names every upload a stored setup uses, whichever installation received it. Nothing deletes a photo while it is named. That ends at the erasure fence of the current installation, or when the shop stayed uninstalled for 30 days, for a request that never arrives. The setup itself stays.
- Only the shop's active installation reads such a photo. Publishing makes a copy that belongs to the publishing installation, so orders never depend on an earlier installation's file.
- A photo taken out of the setup, or never saved in one, goes 7 days after its upload, or at once when it belongs to an ended installation.
- A setup whose photo is gone still opens. The editor names what needs another photo, and publishing is refused until it has one.
